// What a mail's row and a mail's page both show of it (docs/web-client.md).
import Bell from "lucide-react/icons/bell";
import BellOff from "lucide-react/icons/bell-off";
import Check from "lucide-react/icons/check";
import CirclePause from "lucide-react/icons/circle-pause";
import EyeOff from "lucide-react/icons/eye-off";
import Clock from "lucide-react/icons/clock";
import Copy from "lucide-react/icons/copy";
import Funnel from "lucide-react/icons/funnel";
import Mail from "lucide-react/icons/mail";
import Sparkles from "lucide-react/icons/sparkles";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import UserCheck from "lucide-react/icons/user-check";
import {
  type ComponentType,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import type { MailListRow, MailOutcome } from "../src/web-context.ts";
import { phase, span, useNow } from "./expiry.ts";

/** How long the copy button says what happened. */
const COPIED_MS = 2000;

type Icon = ComponentType<{
  "aria-hidden": "true";
  size: number;
  strokeWidth: number;
  className: string;
}>;

/**
 * A word of the row drawn as an icon: the icon for the eye, the word for a screen
 * reader and as the tooltip. The owner asked for icons in place of some of the words,
 * not for a screen of icons (2026-12-11 09:54 UTC). A phone shows no tooltip, so a word
 * with nothing after it (`alone`) stays on screen beside its icon. On a row the link to
 * the mail lies over everything, so with a mouse the icon is lifted above it to keep
 * its tooltip, and a click on it follows that link: no spot of a row is dead.
 */
export function Glyph(props: {
  icon: Icon;
  word: string;
  alone?: boolean;
  className?: string;
  size?: number;
}) {
  return (
    // Only a mouse reaches a lifted icon; the keyboard and touch reach the link itself.
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <span
      title={props.word}
      onClick={followRowLink}
      className={["pointer-fine:relative pointer-fine:in-[li]:cursor-pointer", props.className]
        .filter(Boolean)
        .join(" ")}
    >
      <props.icon
        aria-hidden="true"
        size={props.size ?? 15}
        strokeWidth={1.8}
        className="inline-block align-[-2.5px]"
      />
      <span className={props.alone ? "ml-1" : "sr-only"}>{props.word}</span>
    </span>
  );
}

/** A click on an icon lifted above a row's link opens what the link opens. */
function followRowLink(event: MouseEvent<HTMLSpanElement>) {
  const icon = event.currentTarget;
  // A dialog (the details of a mail) is no part of the row, wherever it sits.
  if (icon.closest("a, button, dialog")) return;
  const link = icon.closest("li")?.querySelector("a[href]");
  if (!(link instanceof HTMLAnchorElement)) return;
  // With the keys held, so Ctrl or Cmd still opens the mail in a new tab.
  const { ctrlKey, metaKey, shiftKey, altKey, button } = event;
  link.dispatchEvent(
    new window.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ctrlKey,
      metaKey,
      shiftKey,
      altKey,
      button,
    }),
  );
}

/** The result of the routing, as the icon that stands for its word. */
export const RESULTS = {
  notified: { word: "Notified", icon: Bell },
  // `leave` (ADR 0017): nobody was woken; the inbox sweep reads it.
  left: { word: "Not notified", icon: BellOff },
  // `ignore`: a rule decided nothing is owed.
  ignored: { word: "Ignored", icon: EyeOff },
  owner: { word: "Handled by", icon: UserCheck },
  // `unknown`: no decision yet.
  unknown: { word: "Undecided", icon: CirclePause },
  pending: { word: "Pending", icon: Clock },
  failed: { word: "Failed", icon: TriangleAlert },
} as const;
/** `body_not_supported` as words. The codes are symbols the Worker checked. */
const words = (code: string) => code.replaceAll("_", " ");
/** A result's word and icon. A result this page does not know, such as one a newer
 * Worker sends to a tab opened before it was deployed, shows as its own words. */
export const resultOf = (result: string) =>
  RESULTS[result as keyof typeof RESULTS] ?? { word: words(result), icon: CirclePause };
/** `security-alert-a` as words, for a rule with no label. */
export const ruleWords = (id: string) => id.replaceAll("-", " ");

/** The colour a row draws each result in: mail that reached someone, waits or failed. */
export const TONES: Record<MailOutcome["result"], string> = {
  notified: "text-accent",
  owner: "text-accent",
  left: "text-muted",
  ignored: "text-muted",
  pending: "text-muted",
  unknown: "text-warn",
  failed: "text-bad",
};

/**
 * Why the mail came out as it did, in a few words for a row: "Spam" when the decision
 * marked it so, then the owner that took it, the category, the deciding rule or the
 * classifier's reason. Null when nothing says why.
 */
export function reasonOf(outcome: MailOutcome): string | null {
  // A decision that marked the mail as spam says so first (ADR 0021 decision 4); the
  // classifier's own reason `spam` is not said twice.
  if (outcome.spam) {
    const why =
      outcome.by === "model" && outcome.reason === "spam"
        ? null
        : reasonOf({ ...outcome, spam: false });
    return why === null ? "Spam" : `Spam · ${why}`;
  }
  if (outcome.owner) return outcome.owner;
  if (outcome.category) return words(outcome.category);
  // The rule's readable name (owner, 2026-12-11 16:15 UTC), else its ID in words;
  // "Rule" for rows from before the ID was kept.
  if (outcome.by === "rule")
    return outcome.rule ? (outcome.label ?? ruleWords(outcome.rule)) : "Rule";
  if (outcome.by === "model") return outcome.reason ? words(outcome.reason) : "Classifier";
  return outcome.reason ? words(outcome.reason) : null;
}

/**
 * What fumi did with the mail, read aloud as "Notified security · rule Payment failed"
 * (the rule's label, else its ID in words),
 * "Not notified model policy exclusion", "Ignored Spam · model spam" or "Handled by
 * synthetic-owner". On screen the
 * result, "rule" and "model" are icons: a bell, a funnel and sparkles.
 */
export function Outcome({ outcome }: { outcome: MailOutcome }) {
  const result = resultOf(outcome.result);
  const done = outcome.result === "notified" || outcome.result === "owner";
  const decided: ReactNode =
    outcome.by === "rule" ? (
      <>
        <Glyph icon={Funnel} word="rule" alone={outcome.rule === null} />
        {/* Its readable name, else its ID in words (the owner, 2026-12-11 16:15 UTC). */}
        {outcome.rule ? ` ${outcome.label ?? ruleWords(outcome.rule)}` : ""}
      </>
    ) : outcome.by === "model" ? (
      <>
        <Glyph icon={Sparkles} word="model" alone={outcome.reason === null} />
        {outcome.reason ? ` ${words(outcome.reason)}` : ""}
      </>
    ) : outcome.reason ? (
      words(outcome.reason)
    ) : null;
  return (
    <span className="min-w-0 shrink truncate">
      <Glyph
        icon={result.icon}
        word={result.word}
        alone={
          outcome.owner === null && outcome.category === null && decided === null && !outcome.spam
        }
        // A little room before the icon of who decided, so the two read as two.
        className={done ? "mr-0.5 text-accent" : "mr-0.5"}
      />
      {/* The decision marked it as spam (ADR 0021 decision 4). */}
      {outcome.spam ? <span className="font-medium text-warn"> Spam</span> : null}
      {outcome.owner ? (
        <span className="font-medium text-accent">{`${outcome.spam ? " ·" : ""} ${outcome.owner}`}</span>
      ) : null}
      {outcome.category === null ? null : (
        <span className="font-medium text-text">{`${outcome.spam ? " ·" : ""} ${words(outcome.category)}`}</span>
      )}
      {decided === null ? null : (
        <>
          {outcome.category === null && !outcome.spam ? " " : " · "}
          {decided}
        </>
      )}
    </span>
  );
}

/**
 * The verification code the mail asks to type, and a button that copies it. The button
 * is the copy icon alone; its name says what it copies, which is not always what the
 * mail wrote: `236213` for `L-236213`. Beside it the row says what a click did, for a
 * moment. The code is the sender's text like the rest of the row.
 *
 * Shown until it expires, then for 12 hours as expired without Copy, then not at all
 * (docs/verification-codes.md#expiry; owner, 2026-12-12 05:34 UTC). When the text states
 * no lifetime, it is taken to expire 30 minutes after receipt and is said to have likely
 * expired, in grey rather than red.
 */
export function Code({
  code,
  small,
  now: initial,
  copyNow,
}: {
  code: NonNullable<MailListRow["code"]>;
  /** A row's chip: the code and the copy icon in one button, drawn 28 px tall. */
  small?: boolean;
  /** The server's time of the read (`now` of the loader), for the first render. */
  now: number;
  /** Copies the code as the page opens, unless it has expired (a notification's tap). */
  copyNow?: (() => void) | undefined;
}) {
  const now = useNow(initial);
  const { result, copy } = useCopy(code.value);
  const state = phase(code, now);
  if (state === "gone") return null;
  const name = `Copy code ${code.value}`;
  const expired = state === "expired";
  const status = code.stated ? "Code expired" : "Code likely expired";
  const until = code.stated ? `Expires in ${span(Date.parse(code.expiresAt) - now)}` : null;
  const tone = code.stated ? "text-bad" : "text-muted";
  if (!small)
    return expired ? (
      <p className="mt-0.5 flex min-h-11 min-w-0 items-center gap-2">
        <span className="min-w-0 truncate text-[17px] font-semibold tracking-wider text-muted tabular-nums line-through">
          {code.display}
        </span>
        <span className={`shrink-0 text-sm font-medium ${tone}`}>{status}</span>
      </p>
    ) : (
      <Copyable value={code.value} name={name} className="mt-0.5" copyNow={copyNow}>
        <span className="min-w-0 truncate text-[17px] font-semibold tracking-wider tabular-nums">
          {code.display}
        </span>
        {until ? <span className="order-last shrink-0 text-sm text-muted">{until}</span> : null}
      </Copyable>
    );
  if (expired)
    return (
      <span
        title={`${status}: ${code.display}`}
        className={`flex h-7 shrink-0 items-center text-[13px] font-medium ${tone}`}
      >
        {code.stated ? "Code expired" : "Likely expired"}
      </span>
    );
  return (
    <>
      <button
        type="button"
        aria-label={name}
        title={until ? `${name}. ${until}` : name}
        onClick={() => void copy()}
        // Drawn 28 px tall; its `::after` reaches 8 px above and below, a target of 44 px.
        className="relative flex h-7 max-w-36 shrink-0 items-center gap-1.5 rounded-md border border-line bg-hover px-2 text-text after:absolute after:inset-x-0 after:-inset-y-2"
      >
        <span className="truncate text-[15px] font-semibold tracking-wider tabular-nums">
          {code.display}
        </span>
        <span className="shrink-0 text-accent">
          {result?.copied ? (
            <Check aria-hidden="true" size={14} strokeWidth={1.8} />
          ) : (
            <Copy aria-hidden="true" size={14} strokeWidth={1.8} />
          )}
        </span>
      </button>
      {/* Outside the button, whose name stays the action: a status is read out. */}
      <output className="sr-only">
        {result === null ? "" : result.copied ? `Copied ${code.value}` : "Not copied"}
      </output>
    </>
  );
}

/** Copies `value` on `copy()`; `result` says for a moment what the last copy did. */
export function useCopy(value: string) {
  // A new object for every click, so a second click starts the moment anew.
  const [result, setResult] = useState<{ copied: boolean } | null>(null);
  useEffect(() => {
    if (result === null) return;
    const timer = setTimeout(() => setResult(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setResult({ copied: true });
    } catch {
      // No clipboard (a page not served over HTTPS), or the browser refused.
      setResult({ copied: false });
    }
  };
  return { result, copy };
}

/**
 * Runs `copy` once when the component mounts with `done`, then calls `done`. Chrome
 * writes the clipboard without a click but only for a focused page, and a page a
 * notification opens may get focus a moment after it renders: then it copies on focus.
 */
function useCopyNow(copy: () => Promise<void>, done: (() => void) | undefined) {
  // Only what the first render held: the page drops the request from its address after.
  const pending = useRef(done);
  useEffect(() => {
    const run = () => {
      const finish = pending.current;
      if (!finish) return;
      pending.current = undefined;
      void copy().finally(finish);
    };
    if (!pending.current) return;
    if (document.hasFocus()) {
      run();
      return;
    }
    window.addEventListener("focus", run, { once: true });
    return () => window.removeEventListener("focus", run);
  }, [copy]);
}

/**
 * `children` (how `value` is shown), a 44 px button named `name` that copies `value`, and
 * beside it, for a moment, what a click did: `copied`, by default "Copied <value>".
 */
export function Copyable({
  value,
  name,
  copied = `Copied ${value}`,
  className,
  copyNow,
  children,
}: {
  value: string;
  name: string;
  copied?: string;
  className?: string;
  /** Copies `value` once as the page opens, then calls this (a notification's tap). */
  copyNow?: (() => void) | undefined;
  children: ReactNode;
}) {
  const { result, copy } = useCopy(value);
  useCopyNow(copy, copyNow);
  return (
    <p className={["flex items-center gap-1", className].filter(Boolean).join(" ")}>
      {children}
      <button
        type="button"
        aria-label={name}
        title={name}
        onClick={() => void copy()}
        className="relative flex size-11 shrink-0 items-center justify-center rounded-full text-accent hover:bg-hover"
      >
        {result?.copied ? (
          <Check aria-hidden="true" size={17} strokeWidth={1.8} />
        ) : (
          <Copy aria-hidden="true" size={17} strokeWidth={1.8} />
        )}
      </button>
      {/* Outside the button, whose name stays the action: a status is read out. */}
      <output className="shrink-0 text-sm text-muted">
        {result === null ? "" : result.copied ? copied : "Not copied"}
      </output>
    </p>
  );
}

/** The To addresses of a mail: the first one and how many more there are. */
export function To({ address, others }: { address: string; others: number }) {
  return (
    <span className="min-w-0 flex-1 truncate">
      <Glyph icon={Mail} word="To" />
      {` ${address}${others > 0 ? ` and ${others} more` : ""}`}
    </span>
  );
}
