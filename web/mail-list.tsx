import { Link, useRouter } from "@tanstack/react-router";
import Archive from "lucide-react/icons/archive";
import Bookmark from "lucide-react/icons/bookmark";
import CircleCheck from "lucide-react/icons/circle-check";
import MessageSquareText from "lucide-react/icons/message-square-text";
import Paperclip from "lucide-react/icons/paperclip";
import RotateCcw from "lucide-react/icons/rotate-ccw";
import type { ListStateChange, MailListRow, MailSearchRow } from "../src/web-context.ts";
import { type ReactNode, useRef, useState } from "react";
import { changeMailState, problemOf } from "./mail-state.tsx";
import { type DetailsKind, MailDetails, useMailDetails } from "./mail-details.tsx";
import { Code, Glyph, TONES, reasonOf, resultOf } from "./mail-parts.tsx";
import { SignInLinkLine } from "./sign-in-link.tsx";
import { receivedTime } from "./time.ts";
import { SenderLogo } from "./sender-logo.tsx";

/** A row of the list, or of search results with what the search found in it. */
type Row = MailListRow & Partial<Pick<MailSearchRow, "excerpt" | "imported">>;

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
      <mark key={index} className="rounded-sm bg-accent/20 text-text">
        {part.mark}
      </mark>
    ),
  );
}

/**
 * One mail, as a line of the framed list the owner chose (design D, 2026-12-11 16:23
 * UTC): the icon of how fumi handled it on the left, then the sender, the time, the
 * subject with the code's copy chip, and a line that starts with why in the result's
 * colour and goes on with the preview. Every text here is the sender's: React writes it
 * as text only. The link covers the whole row (its `::after`), so a click on the row
 * opens the mail, except on the outcome icon and the sender, which open their sheets,
 * and on the copy chip.
 */
function Row(props: {
  mail: Row;
  /** The row's state, or the state a swipe just set while the list has not read it. */
  state: Row["state"];
  words: string | null;
  now: number;
  timeZone: string;
  /** Opens the sheet of how fumi handled the mail, or of its sender (design D). */
  onDetails: (kind: DetailsKind) => void;
}) {
  const { mail } = props;
  const received = receivedTime(mail.receivedAt, props.now, props.timeZone);
  const outcome = mail.outcome;
  const result = outcome ? resultOf(outcome.result) : null;
  const reason = outcome ? reasonOf(outcome) : null;
  const tone = outcome ? (TONES[outcome.result] ?? "text-muted") : "text-muted";
  const state = props.state;
  const marked = state === "kept" || state === "done";
  // New mail is bold, as an unread mail in a mail app (owner, 2026-12-12 17:30 UTC);
  // done mail is muted.
  const weight = state === "new" ? "font-semibold" : "font-normal";
  const ink = state === "done" ? "text-muted" : "";
  return (
    <div className="relative grid grid-cols-[2rem_minmax(0,1fr)] gap-x-2 py-2 pr-3 pl-2 hover:bg-hover">
      {result && mail.sms ? (
        // An SMS has no sheets yet: its icon is a tooltip, and a tap opens its page. The
        // link says the result for a screen reader, before the reason it shows.
        <span aria-hidden="true" className={`row-span-3 flex justify-center pt-0.5 ${tone}`}>
          <Glyph
            icon={result.icon}
            word={reason ? `${result.word} · ${reason}` : result.word}
            size={17}
            className="pointer-fine:z-[1]"
          />
        </span>
      ) : result ? (
        // The whole left edge of the row, above the link's cover: a tap opens how fumi
        // handled the mail (owner, 2026-12-11 16:05 UTC: details behind the icons).
        <button
          type="button"
          onClick={() => props.onDetails("handling")}
          aria-haspopup="dialog"
          aria-label={`How fumi handled it: ${reason ? `${result.word} · ${reason}` : result.word}`}
          title={reason && mail.excerpt ? `${result.word} · ${reason}` : result.word}
          // 48 px wide: out over the row's padding and into the gap beside it.
          className={`relative z-[1] row-span-3 -my-2 -mr-2 -ml-2 flex justify-center px-2 pt-2.5 hover:bg-black/5 dark:hover:bg-white/5 ${tone}`}
        >
          <result.icon aria-hidden="true" size={17} strokeWidth={1.8} />
        </button>
      ) : (
        <span className="row-span-3 flex justify-center pt-0.5 text-muted">
          {mail.imported ? (
            <Glyph icon={Archive} word="Imported" size={17} className="pointer-fine:z-[1]" />
          ) : null}
        </span>
      )}
      <span className="flex min-w-0 items-center gap-1.5">
        {mail.sms ? (
          // The sender as the phone reported it, which anyone can choose: no sheet. The
          // link says it, with "SMS", for a screen reader.
          <span
            aria-hidden="true"
            className={`flex min-w-0 items-center gap-1 py-px text-[15px] ${weight} ${ink}`}
          >
            <Glyph
              icon={MessageSquareText}
              word="SMS"
              size={15}
              className="shrink-0 text-muted pointer-fine:z-[1]"
            />
            <span className="truncate">{mail.from ?? "Unknown sender"}</span>
          </span>
        ) : (
          /* Above the link's cover: a tap opens who sent the mail and how it arrived. */
          <button
            type="button"
            onClick={() => props.onDetails("sender")}
            aria-haspopup="dialog"
            aria-label={`${mail.from ?? "Unknown sender"}, about the sender`}
            className={`relative z-[1] -my-1.5 -ml-1.5 flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-[15px] ${weight} ${ink} hover:bg-black/5 dark:hover:bg-white/5`}
          >
            <SenderLogo logo={mail.logo} />
            <span className="truncate">{mail.from ?? "Unknown sender"}</span>
          </button>
        )}
        {marked ? (
          // A small mark of the mail state (docs/mail-state.md); "new" has none.
          <span
            aria-hidden="true"
            title={state === "kept" ? "Kept" : "Done"}
            className={`ml-auto flex shrink-0 items-center ${state === "kept" ? "text-accent" : "text-muted"}`}
          >
            {state === "kept" ? (
              <Bookmark aria-hidden="true" size={14} strokeWidth={1.8} />
            ) : (
              <CircleCheck aria-hidden="true" size={14} strokeWidth={1.8} />
            )}
          </span>
        ) : null}
        {mail.files > 0 ? (
          // Beside the time, as mail apps show it; the link says it for a screen reader.
          <span
            aria-hidden="true"
            title={mail.files === 1 ? "1 attachment" : `${mail.files} attachments`}
            className={`${marked ? "" : "ml-auto "}flex shrink-0 items-center gap-px text-xs text-muted`}
          >
            <Paperclip aria-hidden="true" size={14} strokeWidth={1.8} />
            <span>{mail.files > 1 ? mail.files : ""}</span>
          </span>
        ) : null}
        {received && mail.receivedAt ? (
          <time
            aria-hidden="true"
            dateTime={mail.receivedAt}
            title={received.full}
            className={`${mail.files > 0 || marked ? "" : "ml-auto "}shrink-0 text-[13px] text-muted tabular-nums`}
          >
            {received.short}
          </time>
        ) : null}
      </span>
      <Link
        to={mail.sms ? "/sms/$id" : "/m/$id"}
        params={{ id: mail.id }}
        className="block min-w-0 after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
      >
        {/* The sender, the attachments and the time lie outside the link, beside the
            sender's button; the link still says them for a screen reader. */}
        <span className="sr-only">
          {`${[
            mail.sms
              ? `SMS from ${mail.from ?? "an unknown sender"}`
              : (mail.from ?? "Unknown sender"),
            state === "new"
              ? "to do"
              : state === "kept"
                ? "kept"
                : state === "done"
                  ? "done"
                  : null,
            mail.files === 0
              ? null
              : mail.files === 1
                ? "1 attachment"
                : `${mail.files} attachments`,
            received && mail.receivedAt ? received.full : null,
            // An SMS's icon is no button that says it.
            mail.sms && result ? result.word : null,
          ]
            .filter(Boolean)
            .join(", ")}: `}
        </span>
        {/* Room on the right for the code's chip, which lies over the row's link. */}
        {mail.sms ? (
          // An SMS has no subject: its text takes two lines, and why below it.
          <>
            <span className={`line-clamp-2 ${weight} ${ink} ${mail.code ? "pr-36" : ""}`}>
              {mail.preview || "(no text)"}
            </span>
            {reason ? (
              <span className={`block truncate text-sm font-medium ${tone}`}>{reason}</span>
            ) : null}
          </>
        ) : (
          <span className={`block truncate ${weight} ${ink} ${mail.code ? "pr-36" : ""}`}>
            {mail.subject || "(no subject)"}
          </span>
        )}
        {mail.sms ? null : mail.excerpt ? (
          // Where the words were found, in place of the first characters of the body.
          <span className="line-clamp-2 text-sm text-muted">
            <Marked text={mail.excerpt.replace(/\s+/g, " ")} words={props.words} />
          </span>
        ) : reason || mail.preview ? (
          <span className="block truncate text-sm text-muted">
            {reason ? <span className={`font-medium ${tone}`}>{reason}</span> : null}
            {reason && mail.preview ? " · " : null}
            {mail.preview}
          </span>
        ) : null}
      </Link>
      {mail.code ? (
        <span className="absolute top-[30px] right-3">
          <Code code={mail.code} small now={props.now} />
        </span>
      ) : mail.signInLink ? (
        // The code first: a mail rarely has both, and the link is on its page too. A line
        // of its own under the row's text, so neither the subject nor the preview loses
        // width.
        <SignInLinkLine link={mail.signInLink} receivedAt={mail.receivedAt} now={props.now} />
      ) : null}
    </div>
  );
}

type State = "new" | "kept" | "done";
/** What a swipe sets, and how its side reads under the row. */
const SWIPES = {
  done: { word: "Done", icon: CircleCheck, tone: "bg-good text-surface" },
  kept: { word: "Keep", icon: Bookmark, tone: "bg-accent text-surface" },
  new: { word: "To do", icon: RotateCcw, tone: "bg-text text-surface" },
} as const;

/**
 * A row a finger can swipe (owner, 2026-12-12 17:30 UTC): to the left sets `left`, to
 * the right `right`; null leaves that side still. Touch only: a mouse, a pen and the
 * keyboard use the mail's page. Past 30% of the row's width (at most 120 px) on release
 * it sets the state; short of it the row slides back. A move that starts more up or down
 * than sideways is the page's scroll.
 */
function SwipeRow(props: {
  id: string;
  left: State | null;
  right: State | null;
  onSwipe: (to: State) => void;
  children: ReactNode;
}) {
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef<{ x: number; y: number; pointer: number; sideways: boolean } | null>(null);
  const offset = useRef(0);
  const [width, setWidth] = useState(0);
  // A swipe ends on the row's link; the click that may follow must not open the mail.
  const swiped = useRef(false);
  const reach = () => Math.min(120, width * 0.3);
  const target = (value: number) =>
    value <= -reach() ? props.left : value >= reach() ? props.right : null;
  const finish = (pointer: number, commit: boolean) => {
    const was = gesture.current;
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
    <li
      data-mail={props.id}
      // Sideways moves are the row's; scrolling and zooming stay the browser's. Clipped only
      // while it slides, so focus rings are not cut.
      className={[
        "relative border-b border-line last:border-b-0",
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
        if (event.pointerType !== "touch" || (!props.left && !props.right)) return;
        gesture.current = {
          x: event.clientX,
          y: event.clientY,
          pointer: event.pointerId,
          sideways: false,
        };
        setWidth(event.currentTarget.offsetWidth);
      }}
      onPointerMove={(event) => {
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
        if (!swiped.current || event.detail === 0) return;
        swiped.current = false;
        event.preventDefault();
        event.stopPropagation();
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
        className={`relative bg-surface ${dragging ? "" : "transition-transform duration-200 motion-reduce:transition-none"}`}
      >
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
  rows: Row[];
  now: number;
  timeZone: string;
  words?: string | null;
  empty?: string;
  stateChange?: ListStateChange;
}) {
  // One sheet for the list: the mail whose icon or sender was tapped last.
  const details = useMailDetails();
  const [tapped, setTapped] = useState<Row | null>(null);
  const outcome = tapped?.outcome ?? null;
  const router = useRouter();
  // States swipes set, shown while a row still reads as before its first swipe (`base`)
  // or as before its last (`from`, which a read made between two swipes returns): the
  // list reads again, and rows it does not read again (below its first page) keep
  // showing the change. A row read with any other state, or gone from the list, drops it.
  const [swiped, setSwiped] = useState<
    ReadonlyMap<string, { base: State; from: State; to: State }>
  >(() => new Map());
  const [problem, setProblem] = useState<string | null>(null);
  const shows = (mail: Row, change: { base: State; from: State }) =>
    mail.state === change.base || mail.state === change.from;
  const rows = new Map(props.rows.map((mail) => [mail.id, mail]));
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
  const change = props.stateChange ?? null;
  // To do only for mail that reads new once its decision is taken back.
  const reopens = (mail: Row) =>
    change !== null &&
    change.start !== null &&
    mail.receivedAt !== null &&
    mail.receivedAt >= change.start;
  const swipe = async (mail: Row, from: State, to: State) => {
    setProblem(null);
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
      const result = await changeMailState(mail.id, to, from);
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
        return;
      }
      await router.invalidate();
    } catch {
      undo();
      setProblem("It could not be changed. Try again.");
    }
  };
  return (
    <>
      {problem ? (
        <output className="mx-2 mb-2 block rounded-xl border border-line px-3 py-2 text-[13px] text-muted">
          {problem}
        </output>
      ) : null}
      {/* One framed panel of lines: denser than a card for each mail (owner, 16:16 UTC).
          `isolate`: the icons lifted above the rows' links stay below a sticky header. */}
      {props.rows.length === 0 ? (
        <p className="px-5 py-6 text-sm text-muted">{props.empty ?? "No mail."}</p>
      ) : (
        <ul className="isolate mx-2 overflow-hidden rounded-xl border border-line bg-surface">
          {props.rows.map((mail) => {
            const state = stateOf(mail);
            // Left: Done, or back to To do once done; right: Keep. Stateless mail (imported,
            // or before the start time and undecided) has no swipe, as its page has no
            // buttons.
            const left =
              change === null || state === null
                ? null
                : state === "done"
                  ? reopens(mail)
                    ? "new"
                    : null
                  : "done";
            const right = change === null || state === null || state === "kept" ? null : "kept";
            return (
              <SwipeRow
                key={mail.id}
                id={mail.id}
                left={left}
                right={right}
                onSwipe={(to) => {
                  if (state !== null) void swipe(mail, state, to);
                }}
              >
                <Row
                  mail={mail}
                  state={state}
                  words={props.words ?? null}
                  now={props.now}
                  timeZone={props.timeZone}
                  onDetails={(kind) => {
                    setTapped(mail);
                    // Read again once the row shows the mail as handled otherwise.
                    details.show(kind, mail.id, JSON.stringify(mail.outcome));
                  }}
                />
              </SwipeRow>
            );
          })}
        </ul>
      )}
      {/* Kept while the list is empty too, so a sheet open when it emptied stays one. */}
      <MailDetails
        state={details}
        heading={{
          sender: {
            title: (
              <span className="flex items-center gap-2">
                <SenderLogo logo={tapped?.logo ?? null} />
                <span className="min-w-0">{tapped?.from ?? "Unknown sender"}</span>
              </span>
            ),
            label: "About the sender",
            sub: tapped?.subject || "(no subject)",
          },
          handling: {
            title: outcome ? resultOf(outcome.result).word : "How fumi handled it",
            label: "How fumi handled it",
            sub: outcome ? (reasonOf(outcome) ?? undefined) : undefined,
          },
        }}
      />
    </>
  );
}
