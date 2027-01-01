// What a mail's row and a mail's page both show of it (docs/web-client.md).
import Bell from "lucide-react/icons/bell";
import BellOff from "lucide-react/icons/bell-off";
import Check from "lucide-react/icons/check";
import ChevronRight from "lucide-react/icons/chevron-right";
import CirclePause from "lucide-react/icons/circle-pause";
import EyeOff from "lucide-react/icons/eye-off";
import Clock from "lucide-react/icons/clock";
import Copy from "lucide-react/icons/copy";
import Mail from "lucide-react/icons/mail";
import ShieldAlert from "lucide-react/icons/shield-alert";
import ShieldCheck from "lucide-react/icons/shield-check";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import UserCheck from "lucide-react/icons/user-check";
import { type ComponentType, type MouseEvent, useEffect, useRef, useState } from "react";
import type { MailListRow } from "../src/web/web-context.ts";
import type { MailOutcome } from "../src/shared/mail-facts.ts";
import { phase, span, useNow } from "./expiry.ts";
import { useShortcuts } from "./shortcuts.ts";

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
  left: { word: "Left", icon: BellOff },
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
  notified: "text-text",
  owner: "text-text",
  left: "text-faint",
  ignored: "text-faint",
  pending: "text-faint",
  unknown: "text-warn",
  failed: "text-warn",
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
 * What fumi did with the mail and who decided it, in one line: "Notified by rule "Payment
 * failed"" (the rule's label, else its ID in words), "Left by the classifier · policy
 * exclusion" or "Handled by synthetic-owner". On a mail's or SMS's page a tap opens the rest
 * (`onOpen`); imported mail has no outcome, and the line leads to its sender alone.
 */
export function HandlingLine(props: {
  outcome: MailOutcome | null;
  onOpen?: (() => void) | undefined;
}) {
  const { outcome, onOpen } = props;
  const line = "mt-2.5 flex w-full min-w-0 items-center gap-2 text-left text-sm text-muted";
  const result = outcome && resultOf(outcome.result);
  const Icon = outcome?.spam ? ShieldAlert : (result?.icon ?? ShieldCheck);
  const tone = outcome?.spam ? "text-warn" : outcome ? TONES[outcome.result] : undefined;
  const word = outcome?.spam ? "Spam" : result?.word;
  const text = (
    <>
      <Icon aria-hidden="true" size={16} strokeWidth={1.8} className={`shrink-0 ${tone ?? ""}`} />
      <span className="min-w-0 flex-1 truncate">
        {outcome ? (
          <>
            <span className="font-semibold text-text">
              {outcome.owner ? `${word} ${outcome.owner}` : word}
            </span>
            {outcome.owner ? null : ` ${deciderOf(outcome)}`}
          </>
        ) : (
          "Sender and delivery"
        )}
      </span>
    </>
  );
  return onOpen ? (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={onOpen}
      className={`${line} min-h-11 rounded-xl border border-line px-3 hover:bg-hover`}
    >
      {text}
      <ChevronRight aria-hidden="true" size={17} strokeWidth={1.8} className="shrink-0" />
    </button>
  ) : (
    <p className={line}>{text}</p>
  );
}

/** Who decided, why and in which category: "by rule "Payment failed" · billing". */
function deciderOf(outcome: MailOutcome) {
  const by =
    outcome.by === "model"
      ? "by the classifier"
      : outcome.by !== "rule"
        ? null
        : outcome.rule
          ? `by rule \u201C${outcome.label ?? ruleWords(outcome.rule)}\u201D`
          : "by a rule";
  // The reason `spam` of mail marked as spam is not said twice.
  const reason =
    outcome.by !== "rule" && outcome.reason && !(outcome.spam && outcome.reason === "spam")
      ? words(outcome.reason)
      : null;
  const said = [by, reason, outcome.category ? words(outcome.category) : null]
    .filter((part) => part !== null)
    .join(" · ");
  return by || said === "" ? said : `· ${said}`;
}

/**
 * The verification code the mail asks to type, and a button that copies it. The button's
 * name says what it copies, which is not always what the mail wrote: `236213` for
 * `L-236213`; for a moment it says what a click did. The code is the sender's text like the
 * rest of the mail.
 *
 * Shown until it expires, then for 12 hours as expired without Copy, then not at all
 * (docs/verification-codes.md#expiry; owner, 2026-12-12 05:34 UTC). When the text states
 * no lifetime, it is taken to expire 30 minutes after receipt and is said to have likely
 * expired, in grey rather than in the colour of a problem.
 */
export function Code({
  code,
  now: initial,
  copyNow,
}: {
  code: NonNullable<MailListRow["code"]>;
  /** The server's time of the read (`now` of the loader), for the first render. */
  now: number;
  /** Copies the code as the page opens, unless it has expired (a notification's tap). */
  copyNow?: (() => void) | undefined;
}) {
  const now = useNow(initial);
  const state = phase(code, now);
  if (state === "gone") return null;
  const expired = state === "expired";
  const status = code.stated ? "Code expired" : "Code likely expired";
  return expired ? (
    <p className="mt-2.5 flex min-h-12 min-w-0 items-center gap-2 rounded-2xl bg-hover px-4">
      <span className="min-w-0 truncate font-code text-[17px] text-muted line-through">
        {code.display}
      </span>
      <span
        className={`shrink-0 text-sm font-semibold ${code.stated ? "text-warn" : "text-muted"}`}
      >
        {status}
      </span>
    </p>
  ) : (
    <LiveCode code={code} now={now} copyNow={copyNow} />
  );
}

function LiveCode(props: {
  code: NonNullable<MailListRow["code"]>;
  now: number;
  copyNow: (() => void) | undefined;
}) {
  const { code } = props;
  const { result, copy } = useCopy(code.value);
  useCopyNow(copy, props.copyNow);
  useShortcuts("mail", { c: () => void copy() });
  return (
    <div className="mt-2.5 flex min-w-0 items-center gap-3 rounded-2xl bg-hover py-3 pr-3 pl-4">
      <div className="min-w-0 flex-1">
        {/* All of it, on two lines if it must: it may be typed on another device. */}
        <p
          className={`font-code leading-8 wrap-anywhere ${code.display.length > 9 ? "text-[21px]" : "text-[27px]"}`}
        >
          {code.display}
        </p>
        {code.stated ? (
          <p className="text-[13px] text-muted">
            {`Expires in ${span(Date.parse(code.expiresAt) - props.now)}`}
          </p>
        ) : null}
      </div>
      <button
        type="button"
        aria-label={`Copy code ${code.value}`}
        aria-keyshortcuts="c"
        onClick={() => void copy()}
        className="flex h-12 min-w-28 shrink-0 items-center justify-center gap-2 rounded-xl bg-text px-4 text-[15px] font-semibold text-on hover:opacity-90"
      >
        {result?.copied ? (
          <Check aria-hidden="true" size={17} strokeWidth={2} />
        ) : (
          <Copy aria-hidden="true" size={17} strokeWidth={2} />
        )}
        {result === null ? "Copy" : result.copied ? "Copied" : "Not copied"}
      </button>
      {/* Outside the button, whose name stays the action: a status is read out. */}
      <output className="sr-only">
        {result === null ? "" : result.copied ? `Copied ${code.value}` : "Not copied"}
      </output>
    </div>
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

/** The To addresses of a mail: the first one and how many more there are. */
export function To({ address, others }: { address: string; others: number }) {
  return (
    <span className="min-w-0 flex-1 truncate">
      <Glyph icon={Mail} word="To" />
      {` ${address}${others > 0 ? ` and ${others} more` : ""}`}
    </span>
  );
}
