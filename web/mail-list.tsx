import { Link } from "@tanstack/react-router";
import Archive from "lucide-react/icons/archive";
import Paperclip from "lucide-react/icons/paperclip";
import type { MailListRow, MailSearchRow } from "../src/web-context.ts";
import { Code, Glyph, RESULTS, TONES, reasonOf } from "./mail-parts.tsx";
import { SignInLinkChip } from "./sign-in-link.tsx";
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
 * One mail, as a line of the framed list the owner chose (design D, 2026-12-11 16:23
 * UTC): the icon of how fumi handled it on the left, then the sender, the time, the
 * subject with the code's copy chip, and a line that starts with why in the result's
 * colour and goes on with the preview. Every text here is the sender's: React writes it
 * as text only. The link covers the whole row (its `::after`), so a click on the row
 * opens the mail, except on the copy chip. With a mouse the icons lie above it for
 * their tooltips, and a click on one follows the link (`Glyph`).
 */
function Row(props: { mail: Row; words: string | null; now: number; timeZone: string }) {
  const { mail } = props;
  const received = receivedTime(mail.receivedAt, props.now, props.timeZone);
  const outcome = mail.outcome;
  const result = outcome ? RESULTS[outcome.result] : null;
  const reason = outcome ? reasonOf(outcome) : null;
  const tone = outcome ? TONES[outcome.result] : "text-muted";
  return (
    <li
      data-mail={mail.id}
      className="relative grid grid-cols-[2rem_minmax(0,1fr)] gap-x-2 border-b border-line py-2 pr-3 pl-2 last:border-b-0 hover:bg-hover"
    >
      <span className={`flex justify-center pt-0.5 ${tone}`}>
        {result ? (
          <Glyph
            // Above the link's cover, so a mouse reaches it for its tooltip.
            className="pointer-fine:z-[1]"
            icon={result.icon}
            // Why, in words, when the line below shows where a search found its words
            // in place of the reason.
            word={reason && mail.excerpt ? `${result.word} · ${reason}` : result.word}
            size={17}
          />
        ) : mail.imported ? (
          <Glyph icon={Archive} word="Imported" size={17} className="pointer-fine:z-[1]" />
        ) : null}
      </span>
      <Link
        to="/m/$id"
        params={{ id: mail.id }}
        className="block min-w-0 after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
      >
        <span className="flex items-center gap-1.5">
          <span className="truncate text-[15px] font-semibold">
            {mail.from ?? "Unknown sender"}
          </span>
          {mail.files > 0 ? (
            // Beside the time, as mail apps show it; the number is for a screen reader.
            <span
              title={mail.files === 1 ? "1 attachment" : `${mail.files} attachments`}
              className="ml-auto flex shrink-0 items-center gap-px text-xs text-muted"
            >
              <Paperclip aria-hidden="true" size={14} strokeWidth={1.8} />
              <span aria-hidden="true">{mail.files > 1 ? mail.files : ""}</span>
              <span className="sr-only">
                {mail.files === 1 ? "1 attachment" : `${mail.files} attachments`}
              </span>
            </span>
          ) : null}
          {received && mail.receivedAt ? (
            <time
              dateTime={mail.receivedAt}
              title={received.full}
              className={`${mail.files > 0 ? "" : "ml-auto "}shrink-0 text-[13px] text-muted tabular-nums`}
            >
              {received.short}
            </time>
          ) : null}
        </span>
        {/* Room on the right for the code's or link's chip, which lies over the row's link. */}
        <span className={`block truncate ${mail.code ? "pr-36" : ""}`}>
          {mail.subject || "(no subject)"}
        </span>
        {mail.excerpt ? (
          // Where the words were found, in place of the first characters of the body.
          <span className="line-clamp-2 text-sm text-muted">
            <Marked text={mail.excerpt.replace(/\s+/g, " ")} words={props.words} />
          </span>
        ) : reason || mail.preview || mail.signInLink ? (
          <span
            className={`block truncate text-sm text-muted ${mail.signInLink && !mail.code ? "pr-44" : ""}`}
          >
            {reason ? <span className={`font-medium ${tone}`}>{reason}</span> : null}
            {reason && (mail.signInLink || mail.preview) ? " · " : null}
            {mail.signInLink && !mail.code ? (
              // Who verifiably sent the link the chip opens (ADR 0014 amendment).
              <span title="Sender verified by fumi" className="text-text">
                {mail.signInLink.domain} ✓
              </span>
            ) : null}
            {mail.signInLink && !mail.code && mail.preview ? " · " : null}
            {mail.preview}
          </span>
        ) : null}
      </Link>
      {mail.code ? (
        <span className="absolute top-[30px] right-3">
          <Code code={mail.code} small />
        </span>
      ) : mail.signInLink ? (
        // The code first: a mail rarely has both, and the link is on its page too. On the
        // line below the subject, beside who verifiably sent it, so the subject keeps
        // its width.
        <span className="absolute top-[50px] right-3">
          <SignInLinkChip link={mail.signInLink} receivedAt={mail.receivedAt} now={props.now} />
        </span>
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
    // One framed panel of lines: denser than a card for each mail (owner, 16:16 UTC).
    // `isolate`: the icons lifted above the rows' links stay below a sticky header.
    <ul className="isolate mx-2 overflow-hidden rounded-xl border border-line bg-surface">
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
