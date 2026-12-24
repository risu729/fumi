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
import RotateCcw from "lucide-react/icons/rotate-ccw";
import { type ComponentType, type ReactNode, useEffect, useState } from "react";
import type { WebMailState } from "../src/web-context.ts";
import { changeMailState, problemOf } from "./mail-state.tsx";
import { hush, say } from "./notice.tsx";
import { type Stop, useAround } from "./reading-order.ts";
import { Sheet, useCloseSheet } from "./sheet.tsx";
import { ICON_BUTTON } from "./shell.tsx";

type State = WebMailState["value"];
const DEEDS = {
  done: { word: "Done", icon: Check },
  kept: { word: "Keep", icon: Bookmark },
  new: { word: "Back to To do", icon: RotateCcw },
} as const;
const SAID = { done: "Done", kept: "Kept", new: "Back in To do" } as const;

/**
 * How long Done is deaf once it has opened the next mail: a second tap was meant for the
 * mail before.
 */
const SETTLE_MS = 800;
// Only a tap sets it, in the browser alone.
let openedNextAt = -Infinity;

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
  /** The lines of More. */
  more?: ReactNode;
  children: ReactNode;
}) {
  const { id, state } = props;
  const router = useRouter();
  const navigate = useNavigate();
  const { previous, next, owed } = useAround(id);
  const [busy, setBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => () => hush(id), [id]);

  // In place of this one, so that Back leads to the list whatever was read from it.
  const open = (stop: Stop) =>
    navigate({ to: route(stop), params: { id: stop.id }, replace: true });
  const change = async (from: State, to: State) => {
    if (busy || (to === "done" && performance.now() - openedNextAt < SETTLE_MS)) return;
    const here: Stop = {
      id,
      // The one page this frame also serves is an SMS's.
      sms: id.startsWith("sms_"),
      state: from,
    };
    // Read before the change, after which the list may no longer hold this mail.
    const goOn = to === "done" ? owed : null;
    const note = from === "kept" ? (state?.note ?? null) : null;
    setBusy(true);
    say(null);
    if (goOn) void router.preloadRoute({ to: route(goOn), params: { id: goOn.id } });
    try {
      const result = await changeMailState(id, to, from);
      if (result.status === "mismatch") {
        say({ text: "Someone changed it meanwhile; this is the latest.", undo: null });
        await router.invalidate();
        return;
      }
      if (result.status !== "changed") {
        say({ text: problemOf(result.status), undo: null });
        return;
      }
      const undo = async () => {
        say(null);
        const back = await changeMailState(id, from, to, note).catch(() => null);
        if (back?.status !== "changed") {
          say({
            text: back ? problemOf(back.status === "mismatch" ? "invalid" : back.status) : FAILED,
            undo: null,
          });
          return;
        }
        if (goOn) await open(here);
        await router.invalidate();
      };
      // Mail from before the start time cannot read new again.
      const reopens = from !== "new" || state?.canReopen === true;
      say({ text: SAID[to], undo: reopens ? () => void undo() : null });
      if (goOn) {
        openedNextAt = performance.now();
        await open(goOn);
      } else await router.invalidate();
    } catch {
      say({ text: FAILED, undo: null });
    } finally {
      setBusy(false);
    }
  };

  const deeds = !state?.canChange
    ? []
    : (["done", "new", "kept"] as const).filter(
        (to) => to !== state.value && (to !== "new" || state.canReopen),
      );
  const buttons = deeds.map((to, index) => {
    const { word, icon: Icon } = DEEDS[to];
    return (
      <button
        key={to}
        type="button"
        disabled={busy}
        onClick={() => void change(state!.value, to)}
        // The one that settles the mail, or takes that back, stands out.
        className={`flex h-12 items-center justify-center gap-2 rounded-xl px-3.5 text-[15px] font-semibold whitespace-nowrap disabled:opacity-50 lg:h-10 lg:text-sm ${
          index === 0
            ? "grow-[1.6] bg-text text-on hover:opacity-90 lg:grow-0"
            : "grow border border-line hover:bg-hover lg:grow-0"
        }`}
      >
        <Icon aria-hidden="true" size={17} strokeWidth={2} />
        {word}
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
            router.history.back();
          }}
          className={`${ICON_BUTTON} lg:hidden`}
        >
          <ArrowLeft aria-hidden="true" size={21} strokeWidth={1.8} />
        </Link>
        <fieldset aria-label="Actions" className="hidden gap-2 lg:flex">
          {buttons}
        </fieldset>
        <span className="flex-1" />
        {previous || next ? (
          <>
            <Step to={previous} word="Previous mail" icon={ChevronUp} />
            <Step to={next} word="Next mail" icon={ChevronDown} />
          </>
        ) : null}
        <span className="hidden lg:block">{more}</span>
      </header>
      <div className="mx-auto w-full max-w-3xl flex-1 lg:mx-0">{props.children}</div>
      {buttons.length > 0 || more ? (
        <fieldset
          aria-label="Actions"
          className="sticky bottom-0 z-[2] flex items-center justify-end gap-2 border-t border-line bg-surface px-4 py-3 lg:hidden print:hidden"
        >
          {buttons}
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

const FAILED = "It could not be changed. Try again.";

/** An arrow to the mail before or after this one; at an end of the list it leads nowhere. */
function Step(props: { to: Stop | null; word: string; icon: typeof ChevronUp }) {
  const icon = <props.icon aria-hidden="true" size={21} strokeWidth={1.8} />;
  return props.to ? (
    <Link
      to={route(props.to)}
      params={{ id: props.to.id }}
      replace
      aria-label={props.word}
      title={props.word}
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
