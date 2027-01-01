import { Link, useLocation, useRouter } from "@tanstack/react-router";
import Archive from "lucide-react/icons/archive";
import BellOff from "lucide-react/icons/bell-off";
import Bookmark from "lucide-react/icons/bookmark";
import Check from "lucide-react/icons/check";
import Paperclip from "lucide-react/icons/paperclip";
import RotateCcw from "lucide-react/icons/rotate-ccw";
import ShieldAlert from "lucide-react/icons/shield-alert";
import type { ListStateChange, MailListRow, MailSearchRow } from "../src/web/web-context.ts";
import type { MailOutcome } from "../src/shared/mail-facts.ts";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { changeMailState, problemOf } from "./mail-state.tsx";
import { phase } from "./expiry.ts";
import { MailFiles } from "./files.tsx";
import { say } from "./notice.tsx";
import { TONES, reasonOf, resultOf } from "./mail-parts.tsx";
import { clockTime, dayOf, receivedTime } from "./time.ts";
import { setOpenings } from "./opening.ts";
import { setReadingOrder } from "./reading-order.ts";
import { firstRowInView, focusedRow, focusRow, useReturnToRow } from "./row-focus.ts";
import {
  offerSelection,
  pick,
  settleSelection,
  stopSelecting,
  togglePick,
  useSelection,
} from "./selection.ts";
import { SelectionBar } from "./selection-bar.tsx";
import { SenderLogo } from "./sender-logo.tsx";
import { setSeveral } from "./set-several.ts";
import { useShortcuts } from "./shortcuts.ts";

/** A row of the list, or of search results with what the search found in it. */
type Row = MailListRow & Partial<Pick<MailSearchRow, "excerpt" | "imported" | "fileNames">>;

type State = "new" | "kept" | "done";

/** Rows under one heading: the kept mail of To do, or a day of All mail. */
export interface Section {
  key: string;
  heading: string | null;
  /** How many rows it has, beside its heading. */
  count?: string;
  /** The heading names the day, so its rows show the time of day alone. */
  day?: boolean;
  /** The heading names this state, so its rows do not mark it. */
  state?: State;
  rows: Row[];
  /** After its rows, such as a link to the rest of them. */
  end?: ReactNode;
}

/**
 * `text` with each place that reads `words` marked, ignoring letter case, as the
 * search found them. Both are the sender's or the searcher's text: React writes them
 * as text only.
 */
export function Marked({ text, words }: { text: string; words: string | null }) {
  if (!words) return text;
  const lower = text.toLowerCase();
  const needle = words.toLowerCase();
  const parts: (string | { mark: string })[] = [];
  let from = 0;
  // Lowercasing keeps the length of the text searched for in almost every script; where
  // it does not, the places found are not marked.
  if (lower.length === text.length && needle.length === words.length)
    for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, from)) {
      parts.push(text.slice(from, at), { mark: text.slice(at, at + needle.length) });
      from = at + needle.length;
    }
  parts.push(text.slice(from));
  return parts.map((part, index) =>
    typeof part === "string" ? (
      part
    ) : (
      // The position is the key: the parts never move.
      // oxlint-disable-next-line react/no-array-index-key
      <mark key={index} className="rounded-sm bg-hover font-semibold text-text">
        {part.mark}
      </mark>
    ),
  );
}

/**
 * How fumi handled the mail, in one icon and the words a pointer or a screen reader gets.
 * A row answers only "was I told?" (ADR 0030): mail left alone and mail a rule ignored
 * look alike, and the mail's page says which it was and why.
 */
function handlingOf(outcome: MailOutcome) {
  const reason = reasonOf(outcome);
  const { word, icon } = outcome.spam
    ? { word: "Spam", icon: ShieldAlert }
    : outcome.result === "left" || outcome.result === "ignored"
      ? { word: "Not notified", icon: BellOff }
      : resultOf(outcome.result);
  return {
    icon,
    // The reason of spam says "Spam" itself.
    words: outcome.spam ? (reason ?? word) : reason ? `${word} · ${reason}` : word,
    tone: outcome.spam ? "text-warn" : (TONES[outcome.result] ?? "text-faint"),
  };
}

const STATE_WORDS = { new: "to do", kept: "kept", done: "done" } as const;
const count = (files: number) => (files === 1 ? "1 attachment" : `${files} attachments`);

/**
 * One mail in two lines (ADR 0030): who and when, then the subject running into the
 * preview. A third line only for what is still owed on a kept mail, or for where a search
 * found its words. The whole row is one link to the mail; every text here is the sender's
 * or an agent's, and React writes it as text only.
 */
function Row(props: {
  mail: Row;
  /** The row's state, or the state a swipe just set while the list has not read it. */
  state: Row["state"];
  words: string | null;
  now: number;
  timeZone: string;
  /** Its heading names the day. */
  day: boolean;
  /** Its heading names this state. */
  named: State | null;
  /** Names its files on a line of their own. */
  fileNames: boolean;
  /** Whether it is chosen; null while nothing is being chosen and it leads to the mail. */
  picked: boolean | null;
}) {
  const { mail, state } = props;
  const received = receivedTime(mail.receivedAt, props.now, props.timeZone);
  const handling = mail.outcome ? handlingOf(mail.outcome) : null;
  // Three levels, so that the eye finds who wrote and what is owed (owner, 2026-12-24 13:49
  // UTC): the sender stands out while something is owed, the subject only while nobody has
  // decided on the mail (its note says more on a kept one), and the preview never. Done mail is a level lower.
  const owed = state === "new" || state === "kept";
  const from = mail.from ?? "Unknown sender";
  // An SMS has no subject: its text takes the subject's place.
  const title = mail.sms ? mail.preview || "(no text)" : mail.subject || "(no subject)";
  const note = state === "kept" ? mail.note : null;
  const more = mail.sms || mail.excerpt || note ? null : mail.preview;
  return (
    <Link
      to={mail.sms ? "/sms/$id" : "/m/$id"}
      params={{ id: mail.id }}
      // The same element while rows are chosen, so that the focus stays on it.
      {...(props.picked === null
        ? {}
        : { role: "checkbox", "aria-checked": props.picked, draggable: false })}
      className="block min-w-0 flex-1 px-4 py-[7px] hover:bg-hover aria-[current]:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text"
    >
      {/* Said in one go for a screen reader, in place of the first line and the icons. */}
      <span className="sr-only">
        {`${[
          mail.sms ? `SMS from ${mail.from ?? "an unknown sender"}` : from,
          state === null ? null : STATE_WORDS[state],
          mail.imported ? "imported" : null,
          mail.files === 0 ? null : count(mail.files),
          received ? received.full : null,
          handling ? handling.words : null,
        ]
          .filter(Boolean)
          .join(", ")}: `}
      </span>
      <span aria-hidden="true" className="flex h-5 min-w-0 items-center gap-1.5">
        <SenderLogo logo={mail.logo} />
        <span
          className={`min-w-0 flex-1 truncate text-[15px] leading-5 ${owed ? "font-semibold" : state === "done" ? "text-muted" : ""}`}
        >
          {from}
        </span>
        {mail.sms ? (
          <span className="shrink-0 rounded bg-hover px-1.5 text-[11px] leading-4 font-semibold text-muted">
            SMS
          </span>
        ) : null}
        {state === props.named ? null : state === "kept" ? (
          <span title="Kept" className="shrink-0 text-owed">
            <Bookmark aria-hidden="true" size={14} strokeWidth={1.8} />
          </span>
        ) : state === "done" ? (
          <span title="Done" className="shrink-0 text-faint">
            <Check aria-hidden="true" size={14} strokeWidth={1.8} />
          </span>
        ) : null}
        {received && mail.receivedAt ? (
          <time
            dateTime={mail.receivedAt}
            title={received.full}
            className="shrink-0 text-xs text-faint tabular-nums"
          >
            {props.day ? clockTime(Date.parse(mail.receivedAt), props.timeZone) : received.short}
          </time>
        ) : null}
      </span>
      <span className="flex h-5 min-w-0 items-center gap-1.5 text-sm leading-5 text-faint">
        <span className="min-w-0 flex-1 truncate">
          <span
            className={
              state === "new" ? "text-text" : state === "done" ? "text-faint" : "text-muted"
            }
          >
            {title}
          </span>
          {more ? <span>{`\u2002${more}`}</span> : null}
        </span>
        {mail.files > 0 ? (
          <span
            aria-hidden="true"
            title={count(mail.files)}
            className="flex shrink-0 items-center gap-0.5 text-xs font-semibold text-muted"
          >
            <Paperclip aria-hidden="true" size={14} strokeWidth={1.8} />
            {mail.files}
          </span>
        ) : null}
        {handling ? (
          <span aria-hidden="true" title={handling.words} className={`shrink-0 ${handling.tone}`}>
            <handling.icon aria-hidden="true" size={14} strokeWidth={1.8} />
          </span>
        ) : mail.imported ? (
          <span aria-hidden="true" title="Imported" className="shrink-0">
            <Archive aria-hidden="true" size={14} strokeWidth={1.8} />
          </span>
        ) : null}
      </span>
      {mail.excerpt ? (
        // Where the words were found, in place of the first characters of the body.
        <span className="line-clamp-2 text-[13px] leading-[19px] text-muted">
          <Marked text={mail.excerpt.replace(/\s+/g, " ")} words={props.words} />
        </span>
      ) : null}
      {props.fileNames && mail.fileNames?.length ? (
        <span className="block truncate text-[13px] leading-[19px] text-muted">
          {mail.fileNames.join(", ")}
        </span>
      ) : null}
      {note ? <span className="block truncate text-sm leading-5 text-owed">{note}</span> : null}
    </Link>
  );
}

const opensFiles = ({ files, outcome }: Row) =>
  files > 0 && !outcome?.spam && outcome?.result !== "unknown" && outcome?.result !== "pending";

/**
 * The row's paperclip as a button over it, which opens the files without the mail. Mail
 * treated as spam or not decided on has none: its paperclip opens the mail like the rest of
 * the row, which says so first.
 */
function FilesButton({ mail, onOpen }: { mail: Row; onOpen: () => void }) {
  const { outcome } = mail;
  if (!opensFiles(mail)) return null;
  return (
    <button
      type="button"
      aria-label={`Show ${count(mail.files)} of ${mail.subject || "(no subject)"}`}
      title={count(mail.files)}
      onClick={onOpen}
      // Around the icon and the number in the second line; an icon after them, how the mail
      // was handled, stays the row's.
      className={`absolute top-[10px] h-11 w-12 rounded-xl hover:bg-text/10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text ${outcome || mail.imported ? "right-[30px]" : "right-2"}`}
    />
  );
}

/** What a swipe sets, and how its side reads under the row. */
const SWIPES = {
  done: { word: "Done", icon: Check, tone: "bg-text text-on" },
  kept: { word: "Keep", icon: Bookmark, tone: "bg-muted text-on" },
  new: { word: "To do", icon: RotateCcw, tone: "bg-text text-on" },
} as const;

/**
 * How long a finger rests on a row to choose it, where the browser does not say so itself:
 * Chrome on Android asks for its own menu after 400 ms, or as long as the phone is set to.
 */
const HOLD_MS = 450;
/** How long E and S rest once the focus went to another row by itself. */
const MOVED_MS = 800;

/**
 * A row a finger can swipe (owner, 2026-12-12 17:30 UTC): to the left sets `left`, to
 * the right `right`; null leaves that side still. Touch only: a mouse, a pen and the
 * keyboard use the mail's page. Past 30% of the row's width (at most 120 px) on release
 * it sets the state; short of it the row slides back. A move that starts more up or down
 * than sideways is the page's scroll. A finger that rests on the row chooses it (`onPick`);
 * while rows are chosen (`picked` is not null) every tap does, and nothing swipes.
 */
function SwipeRow(props: {
  id: string;
  left: State | null;
  right: State | null;
  onSwipe: (to: State) => void;
  picked: boolean | null;
  /** Null where no state can be set, so that there is nothing to choose rows for. */
  onPick: (() => void) | null;
  children: ReactNode;
}) {
  const { picked, onPick } = props;
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef<{ x: number; y: number; pointer: number; sideways: boolean } | null>(null);
  const offset = useRef(0);
  const [width, setWidth] = useState(0);
  // A swipe ends on the row's link; the click that may follow must not open the mail.
  const swiped = useRef(false);
  const holding = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(
    null,
  );
  const touched = useRef(false);
  const letGo = () => {
    clearTimeout(holding.current?.timer);
    holding.current = null;
  };
  useEffect(() => () => clearTimeout(holding.current?.timer), []);
  const held = () => {
    letGo();
    gesture.current = null;
    // The click that may come as the finger lifts would take it back.
    swiped.current = true;
    onPick?.();
  };
  const reach = () => Math.min(120, width * 0.3);
  const target = (value: number) =>
    value <= -reach() ? props.left : value >= reach() ? props.right : null;
  const finish = (pointer: number, commit: boolean) => {
    letGo();
    const was = gesture.current;
    // A row held down has no gesture any more: only the click that may follow is left.
    if (swiped.current)
      setTimeout(() => {
        swiped.current = false;
      }, 100);
    if (!was || was.pointer !== pointer) return;
    gesture.current = null;
    if (!was.sideways) return;
    // The click that follows the release comes before this ends; a later one (a key, a
    // screen reader) is a real tap.
    swiped.current = true;
    setTimeout(() => {
      swiped.current = false;
    }, 100);
    const to = commit ? target(offset.current) : null;
    offset.current = 0;
    setDragging(false);
    setDx(0);
    if (to) props.onSwipe(to);
  };
  const shown = dx < 0 ? props.left : dx > 0 ? props.right : null;
  const side = shown ? SWIPES[shown] : null;
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- What a finger does on the row; its link has the keys.
    <li
      data-mail={props.id}
      // Sideways moves are the row's; scrolling and zooming stay the browser's. Clipped only
      // while it slides, so focus rings are not cut.
      className={[
        "relative border-b border-line",
        onPick ? "pointer-coarse:select-none [-webkit-touch-callout:none]" : null,
        props.left || props.right ? "touch-pan-y touch-pinch-zoom" : null,
        dx === 0 ? null : "overflow-hidden",
      ]
        .filter(Boolean)
        .join(" ")}
      onPointerDown={(event) => {
        // A second finger leaves the first one's swipe as it is.
        if (!event.isPrimary) return;
        swiped.current = false;
        // A swipe whose release never came (its element went away) starts over.
        offset.current = 0;
        setDragging(false);
        setDx(0);
        letGo();
        touched.current = event.pointerType === "touch";
        if (!touched.current) return;
        if (onPick)
          holding.current = {
            x: event.clientX,
            y: event.clientY,
            timer: setTimeout(held, HOLD_MS),
          };
        if (!props.left && !props.right) return;
        gesture.current = {
          x: event.clientX,
          y: event.clientY,
          pointer: event.pointerId,
          sideways: false,
        };
        setWidth(event.currentTarget.offsetWidth);
      }}
      onPointerMove={(event) => {
        const rest = holding.current;
        if (rest && Math.hypot(event.clientX - rest.x, event.clientY - rest.y) > 8) letGo();
        const now = gesture.current;
        if (!now || now.pointer !== event.pointerId) return;
        const moved = event.clientX - now.x;
        if (!now.sideways) {
          const up = Math.abs(event.clientY - now.y);
          if (Math.abs(moved) > 8 && Math.abs(moved) > up) {
            now.sideways = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            setDragging(true);
          } else {
            if (up > 8) gesture.current = null;
            return;
          }
        }
        const value = moved < 0 ? (props.left ? moved : 0) : props.right ? moved : 0;
        offset.current = value;
        setDx(value);
      }}
      onPointerUp={(event) => finish(event.pointerId, true)}
      onPointerCancel={(event) => finish(event.pointerId, false)}
      onClickCapture={(event) => {
        // A key or a screen reader (detail 0) is never the swipe's own click.
        if (swiped.current && event.detail !== 0) {
          swiped.current = false;
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        // One that opens a new tab or window stays the link's.
        if (picked === null || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        event.stopPropagation();
        onPick?.();
      }}
      onKeyDown={(event) => {
        // The row is a checkbox then, which Space changes.
        if (picked === null || event.key !== " ") return;
        event.preventDefault();
        if (!event.repeat) onPick?.();
      }}
      onContextMenu={(event) => {
        // A phone's menu for a link held down would come over the row that this chooses.
        if (!touched.current || !onPick) return;
        event.preventDefault();
        if (holding.current) held();
      }}
      onDragStart={(event) => {
        // A finger that rests would pick up the link instead, and end the touch.
        if (touched.current) event.preventDefault();
      }}
    >
      {side ? (
        <div
          aria-hidden="true"
          className={`absolute inset-0 flex items-center px-5 ${dx < 0 ? "justify-end" : "justify-start"} ${side.tone}`}
        >
          <span
            className={`flex items-center gap-1.5 text-sm font-semibold ${target(dx) ? "" : "opacity-70"}`}
          >
            <side.icon aria-hidden="true" size={18} strokeWidth={2} />
            {side.word}
          </span>
        </div>
      ) : null}
      <div
        style={dx === 0 ? undefined : { transform: `translateX(${dx}px)` }}
        className={`relative flex items-stretch ${picked ? "bg-hover" : "bg-surface"} ${dragging ? "" : "transition-transform duration-200 motion-reduce:transition-none"}`}
      >
        {picked === null ? null : (
          <span aria-hidden="true" className="flex shrink-0 items-center pl-4">
            <span
              className={`flex size-5 items-center justify-center rounded-md ${picked ? "bg-text text-on" : "border-[1.5px] border-muted"}`}
            >
              {picked ? <Check aria-hidden="true" size={15} strokeWidth={2.4} /> : null}
            </span>
          </span>
        )}
        {props.children}
      </div>
    </li>
  );
}

/**
 * `words`: what a search looked for, marked in the rows' excerpts. `stateChange`: rows
 * can be swiped to Done, Keep or back to To do (docs/mail-state.md#the-web-client).
 */
export function MailList(props: {
  sections: Section[];
  now: number;
  timeZone: string;
  words?: string | null;
  /** The rows name their files: what is looked for is a file. */
  fileNames?: boolean;
  empty: ReactNode;
  stateChange: ListStateChange;
}) {
  const router = useRouter();
  // States swipes set, shown while a row still reads as before its first swipe (`base`)
  // or as before its last (`from`, which a read made between two swipes returns): the
  // list reads again, and rows it does not read again (below its first page) keep
  // showing the change. A row read with any other state, or gone from the list, drops it.
  const [swiped, setSwiped] = useState<
    ReadonlyMap<string, { base: State; from: State; to: State }>
  >(() => new Map());
  const [filesOf, setFilesOf] = useState<Row | null>(null);
  const setProblem = (text: string) => say({ text, undo: null });
  const shows = (mail: Row, change: { base: State; from: State }) =>
    mail.state === change.base || mail.state === change.from;
  const all = props.sections.flatMap((section) => section.rows);
  const rows = new Map(all.map((mail) => [mail.id, mail]));
  const stale = [...swiped].filter(([id, change]) => {
    const mail = rows.get(id);
    return !mail || !shows(mail, change);
  });
  if (stale.length > 0)
    setSwiped((current) => {
      const next = new Map(current);
      for (const [id] of stale) next.delete(id);
      return next;
    });
  const stateOf = (mail: Row) => {
    const change = swiped.get(mail.id);
    return change && shows(mail, change) ? change.to : mail.state;
  };
  // A mail's page goes on to the rows around it (web/reading-order.ts), and has a row's words
  // until it is read (web/opening.ts).
  useEffect(() => {
    setReadingOrder(
      all.map((mail) => ({ id: mail.id, sms: mail.sms !== null, state: stateOf(mail) })),
    );
    setOpenings(
      all.map((mail) => ({
        id: mail.id,
        who: mail.from ?? "Unknown sender",
        subject: mail.sms ? null : mail.subject,
        logo: mail.logo,
        at: mail.receivedAt,
      })),
      props.timeZone,
    );
  });
  const change = props.stateChange ?? null;
  const { picked } = useSelection();
  const chosen = picked === null ? [] : all.filter((mail) => picked.has(mail.id));
  const offered = change !== null && all.some((mail) => mail.state !== null);
  useEffect(() => offerSelection(offered), [offered]);
  useEffect(
    () => () => {
      offerSelection(false);
      stopSelecting();
    },
    [],
  );
  // To do only for mail that reads new once its decision is taken back.
  const reopens = (mail: Row) =>
    change !== null &&
    change.start !== null &&
    mail.receivedAt !== null &&
    mail.receivedAt >= change.start;
  // Set from this list: when such a row leaves it, the owner knows.
  const own = useRef(new Set<string>());
  /** False when the row stays as it was, so that the same can be asked again. */
  const swipe = async (
    mail: Row,
    from: State,
    to: State,
    taking: { note: string | null } | null,
  ): Promise<boolean> => {
    say(null);
    own.current.add(mail.id);
    const before = swiped.get(mail.id);
    const base = before?.base ?? (mail.state as State);
    setSwiped((current) => new Map(current).set(mail.id, { base, from, to }));
    // Back to what the row showed before this swipe.
    const undo = () =>
      setSwiped((current) => {
        const next = new Map(current);
        if (before) next.set(mail.id, before);
        else next.delete(mail.id);
        return next;
      });
    try {
      const result = await changeMailState(mail.id, to, from, taking?.note ?? null);
      if (result.status === "mismatch") {
        // What the row showed is out of date: drop it and read the list again.
        setSwiped((current) => {
          const next = new Map(current);
          next.delete(mail.id);
          return next;
        });
        setProblem("Someone changed it meanwhile. Open the mail to see its state.");
      } else if (result.status !== "changed") {
        undo();
        setProblem(problemOf(result.status));
        return false;
      } else if (!taking)
        say({
          text: to === "done" ? "Done" : to === "kept" ? "Kept" : "Back in To do",
          // With the note it had, such as what is owed on a kept mail.
          undo: () => void swipe(mail, to, from, { note: mail.state === from ? mail.note : null }),
        });
      await router.invalidate();
      return true;
    } catch {
      undo();
      setProblem("It could not be changed. Try again.");
      return false;
    }
  };

  // Where the keyboard is in the list. A row that leaves it, or the bar that did, takes the
  // focus with it: the row after it has it then, so that the keys go on from there.
  const focused = useRef<string | null>(null);
  const order = useRef<{ id: string; section: string }[]>([]);
  const moved = useRef(-MOVED_MS);
  useLayoutEffect(() => {
    const before = order.current;
    const now = props.sections.flatMap((section) =>
      section.rows.map((mail) => ({ id: mail.id, section: section.key })),
    );
    order.current = now;
    const at = before.findIndex((row) => row.id === focused.current);
    if (at < 0) return;
    const stands = now.find((row) => row.id === before[at]!.id);
    const there = new Set(now.map((row) => row.id));
    const next =
      stands?.section === before[at]!.section
        ? stands
        : [...before.slice(at + 1), ...before.slice(0, at).toReversed()].find((row) =>
            there.has(row.id),
          );
    if (!next) return;
    if (next !== stands && !own.current.has(before[at]!.id)) moved.current = performance.now();
    // The bar may have the focus until it leaves.
    focused.current = next.id;
    if (document.activeElement === document.body) focusRow(next.id);
  });
  useReturnToRow(true);
  const openId = useLocation({ select: ({ pathname }) => pathname.split("/").at(-1) ?? "" });

  /** The chosen rows that are being set. */
  const [setting, setSetting] = useState<typeof picked>(null);
  const busy = setting !== null && setting === picked;
  /** The focus is about to go with the bar: to a chosen row, but none that is out of view. */
  const leaveBar = () => {
    const at = document.activeElement;
    if (at === document.body || at?.closest("[data-selection]"))
      focused.current = firstRowInView(picked ?? undefined) ?? firstRowInView();
  };
  const stop = () => {
    leaveBar();
    stopSelecting();
  };
  const settle = async (to: "done" | "kept") => {
    if (busy || chosen.length === 0) return;
    leaveBar();
    setSetting(picked);
    for (const { id } of chosen) own.current.add(id);
    try {
      const again = await setSeveral(
        chosen.map((mail) => {
          const state = stateOf(mail);
          return {
            id: mail.id,
            sms: mail.sms !== null,
            state,
            note: mail.state === state ? mail.note : null,
            imported: mail.imported === true,
          };
        }),
        to,
        () => router.invalidate(),
      );
      settleSelection(picked, again);
    } finally {
      setSetting((now) => (now === picked ? null : now));
    }
  };

  /** Not while the chosen ones are being set: they are what is said of them after. */
  const choose = (id: string) => {
    if (!busy) togglePick(id);
  };
  const here = () => rows.get(focusedRow() ?? "") ?? null;
  const step = (by: 1 | -1) => {
    const mail = here();
    if (!mail) return false;
    const next = all[all.indexOf(mail) + by];
    if (next) focusRow(next.id);
    return true;
  };
  const start = () => {
    const first = firstRowInView();
    return first !== null && focusRow(first);
  };
  const setHere = (to: "done" | "kept") => {
    if (picked !== null) {
      void settle(to);
      return true;
    }
    const mail = here();
    if (!mail) return false;
    // Meant for the row that has just left from under it.
    if (performance.now() - moved.current < MOVED_MS) return true;
    const state = stateOf(mail);
    if (change === null || state === null || state === to) return true;
    // It is about to leave a heading that names its state: the next key is for the row after it.
    const leaves = props.sections.some((section) => section.state && section.rows.includes(mail));
    const at = all.indexOf(mail);
    const next = leaves ? (all[at + 1] ?? all[at - 1]) : undefined;
    if (next) focusRow(next.id);
    void swipe(mail, state, to, null).then((set) => {
      // It stays, so that the key can be pressed again for it.
      if (!set && next && focusedRow() === next.id) focusRow(mail.id);
      return undefined;
    });
    return true;
  };
  useShortcuts("row", {
    j: () => step(1),
    k: () => step(-1),
    e: () => setHere("done"),
    s: () => setHere("kept"),
    f: () => {
      const mail = here();
      if (!mail) return false;
      if (opensFiles(mail)) setFilesOf(mail);
      return true;
    },
    x: () => {
      const mail = here() ?? rows.get(openId);
      if (!mail || change === null) return false;
      choose(mail.id);
      return true;
    },
    c: () => {
      const code = here()?.code;
      if (!code || phase(code, Date.now()) !== "live") return false;
      void navigator.clipboard.writeText(code.value).then(
        () => say({ text: `Copied ${code.value}`, undo: null }),
        // No clipboard (a page not served over HTTPS), or the browser refused.
        () => say({ text: "Not copied", undo: null }),
      );
      return true;
    },
    Escape: () => {
      if (picked === null) return false;
      stop();
      return true;
    },
  });
  useShortcuts("list", {
    j: start,
    k: start,
    x: () => {
      if (!offered) return false;
      if (picked === null) pick([]);
      return true;
    },
  });

  const item = (mail: Row, { day, state: named }: Section) => {
    const state = stateOf(mail);
    const isPicked = picked?.has(mail.id) ?? null;
    // Left: Done, or back to To do once done; right: Keep. Stateless mail (imported, or
    // before the start time and undecided) has no swipe, as its page has no buttons.
    const left =
      change === null || state === null || picked !== null
        ? null
        : state === "done"
          ? reopens(mail)
            ? "new"
            : null
          : "done";
    const right =
      change === null || state === null || state === "kept" || picked !== null ? null : "kept";
    return (
      <SwipeRow
        key={mail.id}
        id={mail.id}
        left={left}
        right={right}
        onSwipe={(to) => {
          if (state !== null) void swipe(mail, state, to, null);
        }}
        picked={isPicked}
        onPick={change === null ? null : () => choose(mail.id)}
      >
        <Row
          mail={mail}
          state={state}
          words={props.words ?? null}
          now={props.now}
          timeZone={props.timeZone}
          day={day === true}
          named={named ?? null}
          fileNames={props.fileNames === true}
          picked={isPicked}
        />
        {picked === null ? <FilesButton mail={mail} onOpen={() => setFilesOf(mail)} /> : null}
      </SwipeRow>
    );
  };
  return (
    <div
      onFocus={() => {
        const now = focusedRow();
        // The owner went to it, whatever moved the focus before.
        if (now !== focused.current) moved.current = -MOVED_MS;
        focused.current = now;
      }}
      onBlur={({ target, relatedTarget }) => {
        // A row taken off the page is gone by then; one that is still there was left.
        if (relatedTarget) focused.current = null;
        else
          queueMicrotask(() => {
            if (target.isConnected) focused.current = null;
          });
      }}
    >
      {all.length === 0 && props.empty ? (
        <div className="px-4 py-6 text-sm text-muted">{props.empty}</div>
      ) : null}
      {props.sections.map((section) =>
        section.rows.length === 0 ? null : (
          <section
            key={section.key}
            data-section={section.key}
            {...(section.heading ? { "aria-label": section.heading } : {})}
          >
            {section.heading ? (
              <h2 className="flex items-baseline gap-2 px-4 pt-2.5 pb-1 text-[13px] leading-4 font-semibold text-muted">
                {section.heading}
                {section.count ? (
                  <span className="font-medium tabular-nums">{section.count}</span>
                ) : null}
              </h2>
            ) : null}
            <ul>{section.rows.map((mail) => item(mail, section))}</ul>
            {section.end}
          </section>
        ),
      )}
      {filesOf ? (
        <MailFiles
          mail={{
            id: filesOf.id,
            from: filesOf.from ?? "Unknown sender",
            title: filesOf.subject || "(no subject)",
          }}
          onClosed={() => setFilesOf(null)}
        />
      ) : null}
      {picked === null ? null : (
        <SelectionBar
          count={chosen.length}
          busy={busy}
          onSet={(to) => void settle(to)}
          onStop={stop}
        />
      )}
    </div>
  );
}

/** The rows under a heading for each day, for a list in the order of time. */
export function byDay(rows: Row[], now: number, timeZone: string): Section[] {
  const sections: Section[] = [];
  for (const mail of rows) {
    const day = dayOf(mail.receivedAt, now, timeZone) ?? "No date";
    const last = sections.at(-1);
    if (last?.heading === day) last.rows.push(mail);
    else sections.push({ key: day, heading: day, day: true, rows: [mail] });
  }
  return sections;
}
