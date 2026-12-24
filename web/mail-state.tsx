import { useRouter } from "@tanstack/react-router";
import Bookmark from "lucide-react/icons/bookmark";
import CircleCheck from "lucide-react/icons/circle-check";
import ListTodo from "lucide-react/icons/list-todo";
import RotateCcw from "lucide-react/icons/rotate-ccw";
import { useState } from "react";
import type { WebMailState } from "../src/web-context.ts";
import { setMailState } from "./mail.ts";
import { tellState } from "./state-news.ts";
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

/** Sets a state as the actor `web`; only an Undo gives a note, the one a kept mail had. */
export async function changeMailState(
  id: string,
  to: "new" | "kept" | "done",
  expected: "new" | "kept" | "done",
  note: string | null = null,
) {
  const result = await setMailState({ data: { id, state: to, expected, note } });
  if (result.status === "changed") tellState({ id, state: to, note });
  return result;
}

/**
 * Whether anything is still owed on a mail or SMS, and its buttons
 * (docs/mail-state.md#the-web-client): Done, Keep, and To do, which takes a decision
 * back. Each is one tap: Keep asks for no note (owner, 2026-12-12 17:30 UTC). The actor
 * and note are an agent's or the owner's words, shown as text.
 */
export function MailStatePanel(props: {
  id: string;
  state: WebMailState;
  now: number;
  timeZone: string;
}) {
  const { state } = props;
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const Icon = ICONS[state.value];
  const at = state.at === null ? null : receivedTime(state.at, props.now, props.timeZone);
  const change = async (to: "new" | "kept" | "done") => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await changeMailState(props.id, to, state.value);
      if (result.status === "changed" || result.status === "mismatch") {
        if (result.status === "mismatch")
          setProblem("Someone changed it meanwhile; this is the latest.");
        await router.invalidate();
      } else setProblem(problemOf(result.status));
    } catch {
      setProblem("It could not be changed. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const button =
    "flex min-h-11 items-center gap-1.5 rounded-xl px-4 text-sm font-semibold disabled:opacity-50";
  const choices = (["done", "kept", "new"] as const).filter(
    (to) => to !== state.value && (to !== "new" || state.canReopen),
  );
  return (
    <section
      aria-label="Status"
      className="mt-2 rounded-xl border border-line px-3 py-2 text-[14px]"
    >
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5">
        <Icon aria-hidden="true" size={15} strokeWidth={1.8} className="text-muted" />
        <span className="font-medium">{WORDS[state.value]}</span>
        {state.actor ? <span className="text-muted">by {state.actor}</span> : null}
        {at && state.at ? (
          <time dateTime={state.at} title={at.full} className="text-muted tabular-nums">
            · {at.short}
          </time>
        ) : null}
      </p>
      {state.note ? (
        <p className="mt-1 wrap-anywhere whitespace-pre-wrap text-owed">{state.note}</p>
      ) : null}
      {state.canChange ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {choices.map((to) => {
            const ChoiceIcon = to === "new" ? RotateCcw : ICONS[to];
            return (
              <button
                key={to}
                type="button"
                disabled={busy}
                onClick={() => void change(to)}
                // The one that settles the mail stands out.
                className={`${button} ${to === "done" ? "bg-text text-on hover:opacity-90" : "border border-line hover:bg-hover"}`}
              >
                <ChoiceIcon aria-hidden="true" size={15} strokeWidth={1.8} />
                {to === "new" ? "Back to To do" : to === "kept" ? "Keep" : "Done"}
              </button>
            );
          })}
        </div>
      ) : null}
      {problem ? <output className="mt-1.5 block text-[13px] text-muted">{problem}</output> : null}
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
