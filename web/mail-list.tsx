import Check from "lucide-react/icons/check";
import Copy from "lucide-react/icons/copy";
import { useEffect, useState } from "react";
import type { MailListRow, MailOutcome } from "../src/web-context.ts";
import { receivedTime } from "./time.ts";

/** How long the copy button says what happened. */
const COPIED_MS = 2000;

const RESULTS = {
  notified: "Notified",
  not_notified: "Not notified",
  owner: "Handled by",
  held: "Held",
  pending: "Pending",
  failed: "Failed",
} as const;
/** `body_not_supported` as words. The codes are symbols the Worker checked. */
const words = (code: string) => code.replaceAll("_", " ");

/**
 * What fumi did with the mail: "Notified · security · rule synthetic-id",
 * "Not notified · model: policy exclusion", "Handled by synthetic-owner".
 */
function Outcome({ outcome }: { outcome: MailOutcome }) {
  const decided =
    outcome.by === "rule"
      ? outcome.rule
        ? `rule ${outcome.rule}`
        : "rule"
      : outcome.by === "model"
        ? outcome.reason
          ? `model: ${words(outcome.reason)}`
          : "model"
        : outcome.reason
          ? words(outcome.reason)
          : null;
  const details = [outcome.category === null ? null : words(outcome.category), decided].filter(
    (part) => part !== null,
  );
  const done = outcome.result === "notified" || outcome.result === "owner";
  return (
    <span className="min-w-0 shrink truncate">
      <span className={done ? "font-medium text-accent" : "font-medium"}>
        {outcome.owner ? `${RESULTS[outcome.result]} ${outcome.owner}` : RESULTS[outcome.result]}
      </span>
      {details.map((part) => ` · ${part}`).join("")}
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
              To {mail.to.address}
              {mail.to.others > 0 ? ` and ${mail.to.others} more` : ""}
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
