// Setting the state of the rows chosen on a list (docs/web-client.md, "Choosing several").
import type { MailStateAsk, SetMailStateResult } from "../src/web-context.ts";
import { setMailStates } from "./mail.ts";
import { say } from "./notice.tsx";
import { tellStates } from "./state-news.ts";

/** A row that is chosen, as it reads on screen. */
export interface Chosen {
  id: string;
  sms: boolean;
  /** Null: nothing is decided on such mail, imported or older than fumi's states. */
  state: MailStateAsk["state"] | null;
  note: string | null;
  imported: boolean;
}

/** The most that one request may set (`MAIL_STATE_LIMITS.ids`, src/mail-state.ts). */
const AT_ONCE = 50;
const WORDS = { done: "Done", kept: "Kept" } as const;

const what = (chosen: Chosen[]) => {
  const sms = chosen.filter((one) => one.sms).length;
  return sms === chosen.length ? "SMS" : sms > 0 ? "mails and SMS" : "mails";
};

/** The states asked for, in as many requests as they take; what fails is `unavailable`. */
async function ask(asks: MailStateAsk[]) {
  const answers: SetMailStateResult["status"][] = [];
  for (let from = 0; from < asks.length; from += AT_ONCE) {
    const some = asks.slice(from, from + AT_ONCE);
    try {
      // oxlint-disable-next-line no-await-in-loop -- One after another: they write the same tables.
      const results = await setMailStates({ data: { asks: some } });
      answers.push(...results.map((result) => result.status));
    } catch {
      // Offline or an ended sign-in: whether it was written is not known, so it is asked again.
      answers.push(...some.map(() => "unavailable" as const));
    }
  }
  const set = asks.filter((_, index) => answers[index] === "changed");
  tellStates(set.map(({ id, state, note }) => ({ id, state, note })));
  return {
    set,
    /** Decided by somebody else since the rows were read. */
    mismatched: answers.filter((answer) => answer === "mismatch").length,
    /** Worth another try. */
    failed: asks.filter((_, index) => answers[index] === "unavailable").map(({ id }) => id),
  };
}

/**
 * Sets all of them, says what became of it with an Undo for those that changed, and reads
 * the page again. Returns the IDs to keep chosen, for another try.
 */
export async function setSeveral(
  chosen: Chosen[],
  to: "done" | "kept",
  readAgain: () => Promise<void>,
): Promise<string[]> {
  say(null);
  const able = chosen.filter((one) => one.state !== null);
  if (able.length === 0) {
    say({
      text: chosen.every((one) => one.imported)
        ? "Imported mail has no state"
        : "Mail this old has no state",
      undo: null,
    });
    return [];
  }
  const asks = able.flatMap(({ id, state }): MailStateAsk[] =>
    state === null || state === to ? [] : [{ id, state: to, expected: state, note: null }],
  );
  const { set, mismatched, failed } = await ask(asks);
  // Those that read so already are as they were asked to be.
  const settled = able.length - asks.length + set.length;
  const why =
    failed.length > 0
      ? "Try the rest again."
      : mismatched > 0
        ? "Someone changed the rest meanwhile."
        : settled < able.length
          ? "fumi refused the rest."
          : chosen.every((one) => one.state !== null || one.imported)
            ? "Imported mail has no state."
            : "Older mail has no state.";
  const before = new Map(chosen.map((one) => [one.id, one]));
  const undo = async () => {
    say(null);
    const back = await ask(
      set.flatMap(({ id }): MailStateAsk[] => {
        const was = before.get(id);
        // With the note it had, such as what is owed on a kept mail.
        return was?.state ? [{ id, state: was.state, expected: to, note: was.note }] : [];
      }),
    );
    if (back.set.length < set.length)
      say({
        text: `${back.set.length} of ${set.length} taken back. ${back.failed.length > 0 ? "The rest could not be changed." : "Someone changed the rest meanwhile."}`,
        undo: null,
      });
    await readAgain();
  };
  say({
    text:
      settled === 0
        ? failed.length > 0
          ? "Nothing was changed. Try again."
          : mismatched > 0
            ? "Nothing was changed: someone else did meanwhile."
            : "fumi refused this change."
        : settled < chosen.length
          ? `${WORDS[to]}: ${settled} of ${chosen.length}. ${why}`
          : settled === 1
            ? WORDS[to]
            : `${WORDS[to]}: ${settled} ${what(chosen)}`,
    undo: set.length > 0 ? () => void undo() : null,
  });
  await readAgain();
  return failed;
}
