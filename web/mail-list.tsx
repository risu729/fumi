import Bell from "lucide-react/icons/bell";
import BellOff from "lucide-react/icons/bell-off";
import Check from "lucide-react/icons/check";
import CirclePause from "lucide-react/icons/circle-pause";
import Clock from "lucide-react/icons/clock";
import Copy from "lucide-react/icons/copy";
import Funnel from "lucide-react/icons/funnel";
import Mail from "lucide-react/icons/mail";
import Sparkles from "lucide-react/icons/sparkles";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import UserCheck from "lucide-react/icons/user-check";
import { type ComponentType, type ReactNode, useEffect, useState } from "react";
import type { MailListRow, MailOutcome } from "../src/web-context.ts";
import { receivedTime } from "./time.ts";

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
 * with nothing after it (`alone`) stays on screen beside its icon.
 */
function Glyph(props: { icon: Icon; word: string; alone?: boolean; className?: string }) {
  return (
    <span title={props.word} className={props.className}>
      <props.icon
        aria-hidden="true"
        size={15}
        strokeWidth={1.8}
        className="inline-block align-[-2.5px]"
      />
      <span className={props.alone ? "ml-1" : "sr-only"}>{props.word}</span>
    </span>
  );
}

/** The result of the routing, as the icon that stands for its word. */
const RESULTS = {
  notified: { word: "Notified", icon: Bell },
  not_notified: { word: "Not notified", icon: BellOff },
  owner: { word: "Handled by", icon: UserCheck },
  held: { word: "Held", icon: CirclePause },
  pending: { word: "Pending", icon: Clock },
  failed: { word: "Failed", icon: TriangleAlert },
} as const;
/** `body_not_supported` as words. The codes are symbols the Worker checked. */
const words = (code: string) => code.replaceAll("_", " ");

/**
 * What fumi did with the mail, read aloud as "Notified security · rule synthetic-id",
 * "Not notified model policy exclusion" or "Handled by synthetic-owner". On screen the
 * result, "rule" and "model" are icons: a bell, a funnel and sparkles.
 */
function Outcome({ outcome }: { outcome: MailOutcome }) {
  const result = RESULTS[outcome.result];
  const done = outcome.result === "notified" || outcome.result === "owner";
  const decided: ReactNode =
    outcome.by === "rule" ? (
      <>
        <Glyph icon={Funnel} word="rule" alone={outcome.rule === null} />
        {outcome.rule ? ` ${outcome.rule}` : ""}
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
        alone={outcome.owner === null && outcome.category === null && decided === null}
        // A little room before the icon of who decided, so the two read as two.
        className={done ? "mr-0.5 text-accent" : "mr-0.5"}
      />
      {outcome.owner ? (
        <span className="font-medium text-accent">{` ${outcome.owner}`}</span>
      ) : null}
      {outcome.category === null ? null : (
        <span className="font-medium text-text">{` ${words(outcome.category)}`}</span>
      )}
      {decided === null ? null : (
        <>
          {outcome.category === null ? " " : " · "}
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
 */
function Code({ code }: { code: NonNullable<MailListRow["code"]> }) {
  // A new object for every click, so a second click starts the moment anew.
  const [result, setResult] = useState<{ copied: boolean } | null>(null);
  useEffect(() => {
    if (result === null) return;
    const timer = setTimeout(() => setResult(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code.value);
      setResult({ copied: true });
    } catch {
      // No clipboard (a page not served over HTTPS), or the browser refused.
      setResult({ copied: false });
    }
  };
  const name = `Copy code ${code.value}`;
  return (
    <p className="mt-0.5 flex items-center gap-1">
      <span className="min-w-0 truncate text-[17px] font-semibold tracking-wider tabular-nums">
        {code.display}
      </span>
      <button
        type="button"
        aria-label={name}
        title={name}
        onClick={() => void copy()}
        className="flex size-10 shrink-0 items-center justify-center rounded-full text-accent hover:bg-hover"
      >
        {result?.copied ? (
          <Check aria-hidden="true" size={17} strokeWidth={1.8} />
        ) : (
          <Copy aria-hidden="true" size={17} strokeWidth={1.8} />
        )}
      </button>
      {/* Outside the button, whose name stays the action: a status is read out. */}
      <output className="shrink-0 text-sm text-muted">
        {result === null ? "" : result.copied ? `Copied ${code.value}` : "Not copied"}
      </output>
    </p>
  );
}

/** One live mail. Every text here is the sender's: React writes it as text only. */
function Row({ mail, now, timeZone }: { mail: MailListRow; now: number; timeZone: string }) {
  const received = receivedTime(mail.receivedAt, now, timeZone);
  return (
    <li className="border-b border-line px-5 py-3.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="truncate text-[15px] font-semibold">{mail.from ?? "Unknown sender"}</span>
        {received && mail.receivedAt ? (
          <time
            dateTime={mail.receivedAt}
            title={received.full}
            className="shrink-0 text-[13px] text-muted tabular-nums"
          >
            {received.short}
          </time>
        ) : null}
      </div>
      <p className="truncate">{mail.subject || "(no subject)"}</p>
      {mail.preview ? <p className="truncate text-sm text-muted">{mail.preview}</p> : null}
      {mail.code ? <Code code={mail.code} /> : null}
      {mail.outcome || mail.to ? (
        <p className="mt-1 flex gap-3 text-[13px] text-muted">
          {mail.outcome ? <Outcome outcome={mail.outcome} /> : null}
          {mail.to ? (
            <span className="min-w-0 flex-1 truncate">
              <Glyph icon={Mail} word="To" />
              {` ${mail.to.address}${mail.to.others > 0 ? ` and ${mail.to.others} more` : ""}`}
            </span>
          ) : null}
        </p>
      ) : null}
    </li>
  );
}

export function MailList(props: { rows: MailListRow[]; now: number; timeZone: string }) {
  if (props.rows.length === 0) return <p className="px-5 py-6 text-sm text-muted">No mail.</p>;
  return (
    <ul>
      {props.rows.map((mail) => (
        <Row key={mail.id} mail={mail} now={props.now} timeZone={props.timeZone} />
      ))}
    </ul>
  );
}
