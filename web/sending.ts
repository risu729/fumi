import type { SendOutcome } from "../src/web/web-context.ts";
import { say } from "./notice.tsx";
import { outboxChanged } from "./outbox-news.ts";
import { timeWords } from "./send-times.ts";
import { getSendOutcome, takeSendBack } from "./writing.ts";

/** Said when the answer to a send was lost; `at`: the time it was to go. */
export const unsureWords = (at: string | null) =>
  at === null
    ? "It is not known whether it was sent. Sent shows it."
    : "It is not known whether it was scheduled. Scheduled shows it if it was.";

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
  unknown: unsureWords(null),
};

interface Sending {
  operation: string;
  /** Its draft, whose earlier notice this one replaces. */
  draft: string;
  /** Its draft again, to go on with. */
  reopen: () => void;
}

async function takeBack({ operation, draft, reopen }: Sending, scheduled = false) {
  const tell = (text: string) => say({ text, undo: null }, draft);
  tell("Taking it back");
  const answer = await takeSendBack({ data: { operation } }).catch(() => "unavailable" as const);
  if (answer === "taken") {
    tell("Not sent");
    outboxChanged();
    reopen();
  } else
    tell(
      answer === "gone"
        ? "It was already on its way."
        : scheduled
          ? "It is not known whether it was taken back. Scheduled shows it if it still waits."
          : "It is not known whether it was taken back. Sent shows whether it went.",
    );
}

/** Says when a mail goes, with Undo. Scheduled has it from then on. */
export function saySchedule(sending: Sending & { at: Date }) {
  const undo = () => void takeBack(sending, true);
  say({ text: `Goes ${timeWords(sending.at)}`, undo, ms: 10_000 }, sending.draft);
}

/**
 * Says that a mail is on its way, with Undo while it can still be taken back, and then what
 * became of it. This goes on wherever the owner is by then, so it belongs to no screen.
 */
export function followSend(
  options: Sending & {
    /** How long it can still be taken back. */
    ms: number;
    /** It was sent, so the lists and the conversation have one more. */
    onSent: () => void;
  },
) {
  const { operation, draft } = options;
  let over = false;
  const undo = () => {
    over = true;
    void takeBack(options);
  };
  say({ text: "Sending", undo, ms: options.ms }, draft);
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
    say({ text: WORDS[outcome], undo: null }, draft);
    if (outcome === "waiting" || outcome === "unavailable") return;
    outboxChanged();
    if (outcome === "sent") options.onSent();
  };
  void follow();
}
