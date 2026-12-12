import { useRouter } from "@tanstack/react-router";
import Bookmark from "lucide-react/icons/bookmark";
import CircleCheck from "lucide-react/icons/circle-check";
import ListTodo from "lucide-react/icons/list-todo";
import RotateCcw from "lucide-react/icons/rotate-ccw";
import { useId, useState } from "react";
import type { WebMailState } from "../src/web-context.ts";
import { setMailState } from "./mail.ts";
import { receivedTime } from "./time.ts";

/** At most this many characters of a note, as fumi takes it (src/mail-state.ts). */
const NOTE_LIMIT = 500;

const WORDS = { new: "To do", kept: "Kept", done: "Done" } as const;
const ICONS = { new: ListTodo, kept: Bookmark, done: CircleCheck } as const;

/**
 * Whether anything is still owed on a mail or SMS, and its Done, Keep and Reopen buttons
 * (docs/mail-state.md#the-web-client). Keep and Reopen ask for a note: what is still
 * owed. The actor and note are an agent's or the owner's words, shown as text.
 */
export function MailStatePanel(props: {
  id: string;
  state: WebMailState;
  now: number;
  timeZone: string;
}) {
  const { state } = props;
  const router = useRouter();
  const noteId = useId();
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const Icon = ICONS[state.value];
  const at = state.at === null ? null : receivedTime(state.at, props.now, props.timeZone);
  const change = async (to: "kept" | "done") => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await setMailState({
        data: {
          id: props.id,
          state: to,
          expected: state.value,
          note: to === "kept" ? note.trim() : null,
        },
      });
      if (result.status === "changed" || result.status === "mismatch") {
        if (result.status === "mismatch")
          setProblem("Someone changed it meanwhile; this is the latest.");
        setWriting(false);
        setNote("");
        await router.invalidate();
      } else
        setProblem(
          result.status === "not_allowed"
            ? "This sign-in cannot change it."
            : result.status === "invalid"
              ? "fumi refused this note."
              : "It could not be changed. Try again.",
        );
    } catch {
      setProblem("It could not be changed. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const button =
    "flex min-h-11 items-center gap-1.5 rounded-full border border-line px-3 text-[13px] font-medium hover:bg-hover disabled:opacity-50";
  return (
    <section
      aria-label="Status"
      className="mt-2 rounded-xl border border-line px-3 py-2 text-[14px]"
    >
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5">
        <Icon
          aria-hidden="true"
          size={15}
          strokeWidth={1.8}
          className={state.value === "kept" ? "text-accent" : "text-muted"}
        />
        <span className="font-medium">{WORDS[state.value]}</span>
        {state.actor ? <span className="text-muted">by {state.actor}</span> : null}
        {at && state.at ? (
          <time dateTime={state.at} title={at.full} className="text-muted tabular-nums">
            · {at.short}
          </time>
        ) : null}
      </p>
      {state.note ? <p className="mt-1 wrap-anywhere whitespace-pre-wrap">{state.note}</p> : null}
      {state.canChange && !writing ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {state.value === "done" ? null : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void change("done")}
              className={button}
            >
              <CircleCheck aria-hidden="true" size={15} strokeWidth={1.8} />
              Done
            </button>
          )}
          {state.value === "kept" ? null : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setWriting(true)}
              className={button}
            >
              {state.value === "done" ? (
                <RotateCcw aria-hidden="true" size={15} strokeWidth={1.8} />
              ) : (
                <Bookmark aria-hidden="true" size={15} strokeWidth={1.8} />
              )}
              {state.value === "done" ? "Reopen" : "Keep"}
            </button>
          )}
        </div>
      ) : null}
      {writing ? (
        <form
          className="mt-2 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (note.trim() !== "") void change("kept");
          }}
        >
          <label htmlFor={noteId} className="text-[13px] text-muted">
            What is still owed?
          </label>
          <textarea
            id={noteId}
            value={note}
            maxLength={NOTE_LIMIT}
            rows={2}
            required
            onChange={(event) => setNote(event.target.value)}
            className="w-full rounded-lg border border-line bg-page px-3 py-2 text-base outline-none focus:border-accent"
          />
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={busy || note.trim() === ""}
              className="min-h-11 rounded-full bg-accent px-4 text-[13px] font-semibold text-surface disabled:opacity-50"
            >
              {state.value === "done" ? "Reopen" : "Keep"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setWriting(false);
                setNote("");
              }}
              className={button}
            >
              Cancel
            </button>
          </div>
        </form>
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
                  <span className="font-medium">{item.to === "kept" ? "Kept" : "Done"}</span>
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
