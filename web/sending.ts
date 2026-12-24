import type { SendOutcome } from "../src/web-context.ts";
import { say } from "./notice.tsx";
import { getSendOutcome, takeSendBack } from "./writing.ts";

/** How long after its seconds a send is asked about: by then it has been handed over. */
const SETTLED_MS = 5000;

const WORDS: Record<Exclude<SendOutcome, "waiting">, string> = {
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
  /** How long it can still be taken back. */
  ms: number;
  /** Its draft again, to go on with. */
  reopen: () => void;
  /** It was sent, so the lists and the conversation have one more. */
  onSent: () => void;
}) {
  const { operation } = options;
  let over = false;
  const undo = async () => {
    over = true;
    say({ text: "Taking it back", undo: null });
    const answer = await takeSendBack({ data: { operation } }).catch(() => "unavailable" as const);
    if (answer === "taken") {
      say({ text: "Not sent", undo: null });
      options.reopen();
    } else
      say({
        text:
          answer === "gone"
            ? "It was already on its way."
            : "It could not be taken back. Sent shows whether it went.",
        undo: null,
      });
  };
  say({ text: "Sending", undo: () => void undo(), ms: options.ms });
  const ask = async () => {
    if (over) return;
    const outcome = await getSendOutcome({ data: { operation } }).catch(() => "unavailable");
    // One that still waits goes with the next pass, which sends a push should it fail.
    if (over || outcome === "waiting" || outcome === "unavailable") return;
    say({ text: WORDS[outcome as keyof typeof WORDS], undo: null });
    if (outcome === "sent") options.onSent();
  };
  setTimeout(() => void ask(), options.ms + SETTLED_MS);
}
