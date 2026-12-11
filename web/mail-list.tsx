import { Link } from "@tanstack/react-router";
import Archive from "lucide-react/icons/archive";
import Paperclip from "lucide-react/icons/paperclip";
import type { MailListRow, MailSearchRow } from "../src/web-context.ts";
import { Code, Glyph, Outcome, To } from "./mail-parts.tsx";
import { receivedTime } from "./time.ts";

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
 * One mail. Every text here is the sender's: React writes it as text only. The
 * sender, subject and preview are the link to the mail's page, and the link covers the
 * whole row (its `::after`), so a click on the row opens the mail, except on the copy
 * button. With a mouse the icons lie above it for their tooltips, and a click on one
 * follows the link (`Glyph`).
 */
function Row(props: { mail: Row; words: string | null; now: number; timeZone: string }) {
  const { mail } = props;
  const received = receivedTime(mail.receivedAt, props.now, props.timeZone);
  return (
    <li data-mail={mail.id} className="relative border-b border-line px-5 py-3.5 hover:bg-hover">
      <Link
        to="/m/$id"
        params={{ id: mail.id }}
        className="block after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
      >
        <span className="flex items-baseline justify-between gap-3">
          <span className="truncate text-[15px] font-semibold">
            {mail.from ?? "Unknown sender"}
          </span>
          {mail.files > 0 ? (
            // Beside the time, as mail apps show it; the number is for a screen reader.
            <span
              title={mail.files === 1 ? "1 attachment" : `${mail.files} attachments`}
              className="ml-auto shrink-0 self-center text-muted"
            >
              <Paperclip aria-hidden="true" size={14} strokeWidth={1.8} />
              <span className="sr-only">
                {mail.files === 1 ? "1 attachment" : `${mail.files} attachments`}
              </span>
            </span>
          ) : null}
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
        {mail.excerpt ? (
          // Where the words were found, in place of the first characters of the body.
          <span className="line-clamp-2 text-sm text-muted">
            <Marked text={mail.excerpt.replace(/\s+/g, " ")} words={props.words} />
          </span>
        ) : mail.preview ? (
          <span className="block truncate text-sm text-muted">{mail.preview}</span>
        ) : null}
      </Link>
      {mail.code ? <Code code={mail.code} /> : null}
      {mail.outcome || mail.to || mail.imported ? (
        <p className="mt-1 flex gap-3 text-[13px] text-muted">
          {mail.imported ? <Glyph icon={Archive} word="Imported" alone /> : null}
          {mail.outcome ? <Outcome outcome={mail.outcome} /> : null}
          {mail.to ? <To address={mail.to.address} others={mail.to.others} /> : null}
        </p>
      ) : null}
    </li>
  );
}

/** `words`: what a search looked for, marked in the rows' excerpts. */
export function MailList(props: {
  rows: Row[];
  now: number;
  timeZone: string;
  words?: string | null;
  empty?: string;
}) {
  if (props.rows.length === 0)
    return <p className="px-5 py-6 text-sm text-muted">{props.empty ?? "No mail."}</p>;
  return (
    <ul>
      {props.rows.map((mail) => (
        <Row
          key={mail.id}
          mail={mail}
          words={props.words ?? null}
          now={props.now}
          timeZone={props.timeZone}
        />
      ))}
    </ul>
  );
}
