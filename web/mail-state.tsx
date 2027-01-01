import Bookmark from "lucide-react/icons/bookmark";
import CircleCheck from "lucide-react/icons/circle-check";
import ListTodo from "lucide-react/icons/list-todo";
import type { WebMailState } from "../src/web/web-context.ts";
import { setMailState } from "./mail.ts";
import { tellStates } from "./state-news.ts";
import { receivedTime } from "./time.ts";

const WORDS = { new: "To do", kept: "Kept", done: "Done" } as const;
const ICONS = { new: ListTodo, kept: Bookmark, done: CircleCheck } as const;

/** Why a change was refused, as the page says it. */
export function problemOf(status: "invalid" | "not_allowed" | "not_found" | "unavailable") {
  return status === "not_allowed"
    ? "This sign-in cannot change it."
    : status === "invalid"
      ? "fumi refused this change."
      : "It could not be changed. Try again.";
}

/** What is still being written of each mail: only what the owner does adds to it. */
const writing = new Map<string, Promise<unknown>>();

/** Sets a state as the actor `web`, after what was asked for the same mail before; only an Undo gives a note, the one the mail had. */
export async function changeMailState(
  id: string,
  to: "new" | "kept" | "done",
  expected: "new" | "kept" | "done",
  note: string | null = null,
) {
  const before = writing.get(id);
  const change = (async () => {
    await before?.catch(() => {});
    return setMailState({ data: { id, state: to, expected, note } });
  })();
  writing.set(id, change);
  try {
    const result = await change;
    if (result.status === "changed") tellStates([{ id, state: to, note }]);
    return result;
  } finally {
    if (writing.get(id) === change) writing.delete(id);
  }
}

/**
 * What is recorded of a mail or SMS besides its buttons (docs/mail-state.md#the-web-client):
 * the note of what is still owed, who decided and when, and the earlier decisions. The
 * actor and note are an agent's or the owner's words, shown as text. Nothing shows while
 * nobody has decided on it.
 */
export function StateBox(props: { state: WebMailState; now: number; timeZone: string }) {
  const { state } = props;
  if (state.value === "new" && state.changes.length === 0) return null;
  const Icon = ICONS[state.value];
  const at = state.at === null ? null : receivedTime(state.at, props.now, props.timeZone);
  return (
    <section aria-label="Status" className="mt-2.5 rounded-xl bg-hover px-3 py-2.5 text-sm">
      {state.note ? (
        <p
          className={`mb-1 font-semibold wrap-anywhere whitespace-pre-wrap ${state.value === "kept" ? "text-owed" : ""}`}
        >
          {state.note}
        </p>
      ) : null}
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-muted">
        <Icon aria-hidden="true" size={15} strokeWidth={1.8} />
        <span className={state.note ? "" : "font-semibold text-text"}>{WORDS[state.value]}</span>
        {state.actor ? <span>by {state.actor}</span> : null}
        {at && state.at ? (
          <time dateTime={state.at} title={at.full} className="tabular-nums">
            · {at.short}
          </time>
        ) : null}
      </p>
      {state.changes.length > 1 ? (
        <details className="mt-1.5 text-[13px]">
          <summary className="cursor-pointer text-muted">History</summary>
          <ol className="mt-1 flex flex-col gap-1">
            {state.changes.map((item) => {
              const time = receivedTime(item.at, props.now, props.timeZone);
              return (
                <li key={`${item.at}-${item.to}-${item.actor}`} className="wrap-anywhere">
                  <span className="font-medium">{WORDS[item.to]}</span>
                  <span className="text-muted">
                    {" "}
                    by {item.actor}
                    {time ? ` · ${time.full}` : ""}
                  </span>
                  {item.note ? <> · {item.note}</> : null}
                </li>
              );
            })}
          </ol>
        </details>
      ) : null}
    </section>
  );
}
