// The buttons of an opened mail or SMS (ADR 0030): what to do with it, the ones around it
// in its list, and what is needed seldom behind More.
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import ArrowLeft from "lucide-react/icons/arrow-left";
import Bookmark from "lucide-react/icons/bookmark";
import Check from "lucide-react/icons/check";
import ChevronDown from "lucide-react/icons/chevron-down";
import ChevronUp from "lucide-react/icons/chevron-up";
import Copy from "lucide-react/icons/copy";
import Ellipsis from "lucide-react/icons/ellipsis";
import Reply from "lucide-react/icons/reply";
import RotateCcw from "lucide-react/icons/rotate-ccw";
import { type ComponentType, type ReactNode, useEffect, useState } from "react";
import type { WebMailState } from "../src/web/web-context.ts";
import { changeMailState, problemOf } from "./mail-state.tsx";
import { hush, say } from "./notice.tsx";
import { isListed, nextTo, type Stop, useAround } from "./reading-order.ts";
import { firstRowInView, focusRow, leaveFor, showRow } from "./row-focus.ts";
import { Sheet, useCloseSheet } from "./sheet.tsx";
import { ICON_BUTTON } from "./shell.tsx";
import { Key } from "./shortcut-list.tsx";
import { useShortcuts } from "./shortcuts.ts";
import { listPane, openPane } from "./wide.ts";

type State = WebMailState["value"];
const DEEDS = {
  done: { word: "Done", icon: Check, key: "E" },
  kept: { word: "Keep", icon: Bookmark, key: "S" },
  new: { word: "To do", icon: RotateCcw, key: null },
} as const;
const SAID = { done: "Done", kept: "Kept", new: "Back in To do" } as const;

/**
 * How long the buttons are deaf once Done has opened the next mail, or a change has put
 * other buttons in their place: a second tap was meant for what stood there before.
 */
const SETTLE_MS = 800;
// Only a tap and an effect set them, in the browser alone: the mail Done goes on to, and
// when the buttons on screen came.
let comingNext: string | null = null;
let came = { id: "", at: 0 };

const route = (stop: Stop) => (stop.sms ? "/sms/$id" : "/m/$id");

/** One line of More, which closes it. */
export function MoreItem(props: {
  icon: ComponentType<{ "aria-hidden": "true"; size: number; strokeWidth: number }>;
  children: ReactNode;
  onPick: () => void;
}) {
  const close = useCloseSheet();
  return (
    <button
      type="button"
      onClick={() => {
        close();
        props.onPick();
      }}
      className="flex min-h-13 w-full items-center gap-4 px-5 text-left text-[15px] hover:bg-hover lg:min-h-11 lg:px-4 lg:text-sm"
    >
      <span className="shrink-0 text-muted">
        <props.icon aria-hidden="true" size={19} strokeWidth={1.8} />
      </span>
      <span className="min-w-0 flex-1 wrap-anywhere">{props.children}</span>
    </button>
  );
}

/** The line of More that copies an ID, which fumi's MCP tools take. */
export function CopyId({ id, name }: { id: string; name: string }) {
  const copy = async () => {
    const copied = await navigator.clipboard.writeText(id).then(
      () => true,
      // No clipboard (a page not served over HTTPS), or the browser refused.
      () => false,
    );
    say({ text: copied ? `Copied ${name}` : "Not copied", undo: null, of: id });
  };
  return (
    <MoreItem icon={Copy} onPick={() => void copy()}>
      {`Copy ${name}`}
      <code className="mt-0.5 block font-mono text-xs text-faint">{id}</code>
    </MoreItem>
  );
}

/**
 * The frame of an opened mail, SMS or sent mail. A phone has the way back and the arrows at the top
 * and the buttons under the thumb; a wide window has all of them in one bar over it.
 */
export function Reading(props: {
  id: string;
  /** Null while there is nothing to decide: not read, imported, or no `mail:state`. */
  state: WebMailState | null;
  /** The list it belongs to, for a page opened by its address alone. */
  list?: "/" | "/sent";
  /** It is still being read: the buttons are yet to come. */
  waiting?: boolean;
  /** The lines of More. */
  more?: ReactNode;
  /** Writes an answer to it. */
  onReply?: () => void;
  /** An answer is open under it, which Escape closes first. */
  answering?: boolean;
  children: ReactNode;
}) {
  const { id, state, waiting = false } = props;
  const router = useRouter();
  const navigate = useNavigate();
  const around = useAround(id);
  const { owed } = around;
  // What stood around it as its state was set here: on To do it goes to another place in the
  // list then, or leaves it, and the arrows go on from where it was.
  const [stood, setStood] = useState<{
    id: string;
    previous: Stop | null;
    next: Stop | null;
  } | null>(null);
  const { previous, next } = stood?.id === id ? stood : around;
  const [busy, setBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => () => hush(id), [id]);
  useEffect(() => {
    // Counted from the buttons, which a mail on its way does not have.
    if (waiting || comingNext !== id) return;
    comingNext = null;
    came = { id, at: performance.now() };
  }, [id, waiting]);

  // The bar of the mail on its way went with what had the focus in it: the keyboard goes on in
  // the mail, as when it was opened (web/routes/_panes.tsx).
  useEffect(() => {
    if (!waiting && document.activeElement === document.body)
      openPane()?.focus({ preventScroll: true });
  }, [waiting]);

  // In place of this one, so that Back leads to the list whatever was read from it.
  const open = (stop: Stop) => {
    // Beside the list, its row comes into view with it.
    if (listPane()) showRow(stop.id);
    return navigate({ to: route(stop), params: { id: stop.id }, replace: true });
  };
  // The address the router is at or on its way to: the owner may have gone on meanwhile.
  const isAt = (mail: string) => router.state.location.pathname.endsWith(`/${mail}`);
  /** Reads the page again and waits for it: other buttons may stand here then. */
  const readAgain = async () => {
    await router.invalidate({ sync: true });
    came = { id, at: performance.now() };
  };
  /** Sets the state, or says why not; the page reads again what somebody else changed. */
  const set = async (from: State, to: State, note: string | null) => {
    try {
      const { status } = await changeMailState(id, to, from, note);
      if (status === "changed") return true;
      say({
        text:
          status !== "mismatch"
            ? problemOf(status)
            : isAt(id)
              ? "Someone changed it meanwhile; this is the latest."
              : "Someone changed it meanwhile. Open the mail to see its state.",
        undo: null,
      });
      if (status === "mismatch") await readAgain();
    } catch {
      say({ text: "It could not be changed. Try again.", undo: null });
    }
    return false;
  };
  const change = async (from: State, to: State) => {
    if (busy) return;
    if (came.id === id && performance.now() - came.at < SETTLE_MS) return;
    // The one page this frame also serves is an SMS's.
    const here: Stop = { id, sms: id.startsWith("sms_"), state: from };
    // Read before the change, after which the list may no longer hold this mail.
    const goOn = to === "done" ? owed : null;
    // What was owed on it, or what an agent wrote as it was done, for Undo.
    const note = from === "new" ? null : (state?.note ?? null);
    setBusy(true);
    say(null);
    if (goOn) void router.preloadRoute({ to: route(goOn), params: { id: goOn.id } });
    try {
      if (!(await set(from, to, null))) return;
      setStood({ id, previous, next });
      const undo = async () => {
        say(null);
        // Taken back on purpose: what is tapped next is meant.
        comingNext = null;
        came = { id: "", at: 0 };
        if (!(await set(to, from, note))) return;
        // Back to it from the mail that Done opened, not from where the owner went since.
        if (goOn && isAt(goOn.id)) await open(here);
        await router.invalidate();
      };
      // Mail from before the start time cannot read new again.
      const reopens = from !== "new" || state?.canReopen === true;
      say({ text: SAID[to], undo: reopens ? () => void undo() : null });
      if (goOn && isAt(id)) {
        comingNext = goOn.id;
        await open(goOn);
        // The owner went elsewhere meanwhile: opened later, that mail is no second tap's.
        if (!isAt(goOn.id)) comingNext = null;
      } else await readAgain();
    } finally {
      setBusy(false);
    }
  };

  const deeds = !state?.canChange
    ? []
    : (["done", "new", "kept"] as const).filter(
        (to) => to !== state.value && (to !== "new" || state.canReopen),
      );
  const press = (to: "done" | "kept") => {
    // Not on the mail that is still on screen while another one is on its way.
    if (deeds.includes(to) && isAt(id)) void change(state!.value, to);
  };
  const step = (way: "previous" | "next") => {
    const at = router.state.location.pathname.split("/").at(-1) ?? id;
    // Its row has left the list, as from To do with the last Done: the list goes on from there.
    const to = at === id ? { previous, next }[way] : nextTo(at, way);
    if (!to && !isListed(at)) return false;
    if (to) void open(to);
    return true;
  };
  const toList = () => {
    if (router.history.canGoBack()) router.history.back();
    else void navigate({ to: props.list ?? "/" });
  };
  useShortcuts("mail", {
    j: () => step("next"),
    k: () => step("previous"),
    e: () => press("done"),
    s: () => press("kept"),
    // Its row is asked first (web/mail-list.tsx); a mail that has none leaves it to the list.
    x: () => false,
    ...(props.onReply ? { r: props.onReply } : {}),
    Escape: () => {
      if (props.answering) return false;
      // Beside the mail its row has the focus then; elsewhere the list comes back with it.
      if (listPane()) return focusRow(id) || focusRow(firstRowInView() ?? "");
      leaveFor(id);
      toList();
      return true;
    },
  });
  const buttons = deeds.map((to, index) => {
    const { word, icon: Icon, key } = DEEDS[to];
    return (
      <button
        key={to}
        type="button"
        disabled={busy}
        onClick={() => void change(state!.value, to)}
        {...(key ? { "aria-keyshortcuts": key.toLowerCase() } : {})}
        {...(to === "new" ? { "aria-label": "Back to To do", title: "Back to To do" } : {})}
        // The one that settles the mail, or takes that back, stands out.
        className={`flex h-12 items-center justify-center gap-2 rounded-xl px-2.5 text-[15px] font-semibold whitespace-nowrap disabled:opacity-50 min-[360px]:px-3.5 lg:h-10 lg:text-sm ${
          index === 0
            ? "grow-[1.6] bg-text text-on hover:opacity-90 lg:grow-0"
            : "grow border border-line hover:bg-hover lg:grow-0"
        }`}
      >
        <Icon aria-hidden="true" size={17} strokeWidth={2} />
        {word}
        {key ? (
          <span aria-hidden="true" className="hidden xl:inline-flex">
            <Key name={key} on={index === 0} />
          </span>
        ) : null}
      </button>
    );
  });
  const more = props.more ? (
    <button
      type="button"
      aria-label="More"
      title="More"
      aria-haspopup="dialog"
      onClick={() => setMoreOpen(true)}
      className={ICON_BUTTON}
    >
      <Ellipsis aria-hidden="true" size={21} strokeWidth={1.8} />
    </button>
  ) : null;

  const reply = props.onReply ? (
    <button
      type="button"
      onClick={props.onReply}
      aria-label="Reply"
      title="Reply (R)"
      aria-keyshortcuts="r"
      className={ICON_BUTTON}
    >
      <Reply aria-hidden="true" size={21} strokeWidth={1.8} />
    </button>
  ) : null;

  return (
    <div className="flex min-h-dvh flex-col lg:min-h-full">
      <header className="sticky top-0 z-[2] flex h-14 shrink-0 items-center gap-2 bg-surface px-2 lg:border-b lg:border-line lg:px-4 print:hidden">
        {/* On a wide window the list is beside it, and there is nothing to go back to. */}
        <Link
          to={props.list ?? "/"}
          aria-label="Back to the list"
          title="Back to the list"
          // Back in the app's history where there is one, so the list (or the search)
          // comes back as it was, at its place; else to what is to do.
          onClick={(event) => {
            // A click that opens a new tab or window keeps the link's own address.
            if (
              !router.history.canGoBack() ||
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            toList();
          }}
          className={`${ICON_BUTTON} lg:hidden`}
        >
          <ArrowLeft aria-hidden="true" size={21} strokeWidth={1.8} />
        </Link>
        <fieldset aria-label="Actions" className="hidden gap-2 lg:flex">
          {buttons}
          {reply}
        </fieldset>
        <span className="flex-1" />
        {previous || next ? (
          <>
            <Step to={previous} word="Previous mail" icon={ChevronUp} name="K" />
            <Step to={next} word="Next mail" icon={ChevronDown} name="J" />
          </>
        ) : null}
        <span className="hidden lg:block">{more}</span>
      </header>
      <div className="mx-auto w-full max-w-3xl flex-1 lg:mx-0">{props.children}</div>
      {buttons.length > 0 || reply || more ? (
        <fieldset
          aria-label="Actions"
          className="sticky bottom-0 z-[2] flex items-center justify-end gap-2 border-t border-line bg-surface px-4 py-3 lg:hidden print:hidden"
        >
          {buttons}
          {reply}
          {more}
        </fieldset>
      ) : null}
      {moreOpen && props.more ? (
        <Sheet title="More" place="menu" onClosed={() => setMoreOpen(false)}>
          <div className="pt-1 pb-4 lg:py-1.5">{props.more}</div>
        </Sheet>
      ) : null}
    </div>
  );
}

/** An arrow to the mail before or after this one; at an end of the list it leads nowhere. */
function Step(props: { to: Stop | null; word: string; icon: typeof ChevronUp; name: string }) {
  const icon = <props.icon aria-hidden="true" size={21} strokeWidth={1.8} />;
  const { to } = props;
  return to ? (
    <Link
      onClick={() => {
        if (listPane()) showRow(to.id);
      }}
      to={route(to)}
      params={{ id: to.id }}
      replace
      aria-label={props.word}
      title={`${props.word} (${props.name})`}
      aria-keyshortcuts={props.name.toLowerCase()}
      className={ICON_BUTTON}
    >
      {icon}
    </Link>
  ) : (
    <span aria-hidden="true" className={`${ICON_BUTTON} pointer-events-none opacity-35`}>
      {icon}
    </span>
  );
}
