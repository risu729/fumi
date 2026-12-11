import type { MailListRow } from "../src/web-context.ts";
import { receivedTime } from "./time.ts";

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
      {mail.to ? (
        <p className="mt-1 truncate text-[13px] text-muted">
          To {mail.to.address}
          {mail.to.others > 0 ? ` and ${mail.to.others} more` : ""}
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
