import type { SendOutcome } from "../src/web-context.ts";
import { say } from "./notice.tsx";
import { getSendOutcome, takeSendBack } from "./writing.ts";

/** When a send is asked about, each time after the one before, the first after its seconds:
 * handing it over takes up to 15 s, during which it reads unknown. */
const ASK_MS = [5000, 10_000, 20_000];

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const WORDS: Record<SendOutcome | "unavailable", string> = {
  waiting: "It has not gone yet. A push tells you if it cannot.",
  unavailable: "fumi could not be reached. Sent shows whether it went.",
  sent: "Sent",
  failed: "Not sent. Its draft is kept.",
  unknown: "It is not known whether it was sent. Sent shows it.",
};

/**
 * Says that a mail is on its way, with Undo while it can still be taken back, and then what
 * became of it. This goes on wherever the owner is by then, so it belongs to no screen.
 */
export function followSend(options: {
  operation: string;
  /** Its draft, whose earlier notice this one replaces. */
  draft: string;
  /** How long it can still be taken back. */
  ms: number;
  /** Its draft again, to go on with. */
  reopen: () => void;
  /** It was sent, so the lists and the conversation have one more. */
  onSent: () => void;
}) {
  const { operation, draft } = options;
  const tell = (text: string) => say({ text, undo: null }, draft);
  let over = false;
  const undo = async () => {
    over = true;
    tell("Taking it back");
    const answer = await takeSendBack({ data: { operation } }).catch(() => "unavailable" as const);
    if (answer === "taken") {
      tell("Not sent");
      options.reopen();
    } else
      tell(
        answer === "gone"
          ? "It was already on its way."
          : "It is not known whether it was taken back. Sent shows whether it went.",
      );
  };
  say({ text: "Sending", undo: () => void undo(), ms: options.ms }, draft);
  const follow = async () => {
    await pause(options.ms);
    let outcome: SendOutcome | "unavailable" = "waiting";
    for (const ms of ASK_MS) {
      // oxlint-disable-next-line no-await-in-loop -- Asked again only while it is not settled.
      await pause(ms);
      if (over) return;
      // oxlint-disable-next-line no-await-in-loop -- See above.
      outcome = await getSendOutcome({ data: { operation } }).catch(() => "unavailable" as const);
      if (outcome === "sent" || outcome === "failed") break;
    }
    if (over) return;
    tell(WORDS[outcome]);
    if (outcome === "sent") options.onSent();
  };
  void follow();
}
