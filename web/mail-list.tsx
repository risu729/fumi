import { Link } from "@tanstack/react-router";
import type { MailListRow } from "../src/web-context.ts";
import { Code, Outcome, To } from "./mail-parts.tsx";
import { receivedTime } from "./time.ts";

/**
 * One live mail. Every text here is the sender's: React writes it as text only. The
 * sender, subject and preview are the link to the mail's page, and the link covers the
 * whole row (its `::after`), so a click on the row opens the mail, except on the copy
 * button. With a mouse the icons lie above it for their tooltips, and a click on one
 * follows the link (`Glyph`).
 */
function Row({ mail, now, timeZone }: { mail: MailListRow; now: number; timeZone: string }) {
  const received = receivedTime(mail.receivedAt, now, timeZone);
  return (
    <li className="relative border-b border-line px-5 py-3.5 hover:bg-hover">
      <Link
        to="/m/$id"
        params={{ id: mail.id }}
        className="block after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
      >
        <span className="flex items-baseline justify-between gap-3">
          <span className="truncate text-[15px] font-semibold">
            {mail.from ?? "Unknown sender"}
          </span>
          {received && mail.receivedAt ? (
            <time
              dateTime={mail.receivedAt}
              title={received.full}
              className="shrink-0 text-[13px] text-muted tabular-nums"
            >
              {received.short}
            </time>
          ) : null}
        </span>
        <span className="block truncate">{mail.subject || "(no subject)"}</span>
        {mail.preview ? (
          <span className="block truncate text-sm text-muted">{mail.preview}</span>
        ) : null}
      </Link>
      {mail.code ? <Code code={mail.code} /> : null}
      {mail.outcome || mail.to ? (
        <p className="mt-1 flex gap-3 text-[13px] text-muted">
          {mail.outcome ? <Outcome outcome={mail.outcome} /> : null}
          {mail.to ? <To address={mail.to.address} others={mail.to.others} /> : null}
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
