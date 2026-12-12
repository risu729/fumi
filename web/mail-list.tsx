import { Link } from "@tanstack/react-router";
import Archive from "lucide-react/icons/archive";
import Bookmark from "lucide-react/icons/bookmark";
import CircleCheck from "lucide-react/icons/circle-check";
import MessageSquareText from "lucide-react/icons/message-square-text";
import Paperclip from "lucide-react/icons/paperclip";
import type { MailListRow, MailSearchRow } from "../src/web-context.ts";
import { useState } from "react";
import { type DetailsKind, MailDetails, useMailDetails } from "./mail-details.tsx";
import { Code, Glyph, TONES, reasonOf, resultOf } from "./mail-parts.tsx";
import { SignInLinkLine } from "./sign-in-link.tsx";
import { receivedTime } from "./time.ts";
import { SenderLogo } from "./sender-logo.tsx";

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
 * opens the mail, except on the outcome icon and the sender, which open their sheets,
 * and on the copy chip.
 */
function Row(props: {
  mail: Row;
  words: string | null;
  now: number;
  timeZone: string;
  /** Opens the sheet of how fumi handled the mail, or of its sender (design D). */
  onDetails: (kind: DetailsKind) => void;
}) {
  const { mail } = props;
  const received = receivedTime(mail.receivedAt, props.now, props.timeZone);
  const outcome = mail.outcome;
  const result = outcome ? resultOf(outcome.result) : null;
  const reason = outcome ? reasonOf(outcome) : null;
  const tone = outcome ? (TONES[outcome.result] ?? "text-muted") : "text-muted";
  const marked = mail.state === "kept" || mail.state === "done";
  return (
    <li
      data-mail={mail.id}
      className="relative grid grid-cols-[2rem_minmax(0,1fr)] gap-x-2 border-b border-line py-2 pr-3 pl-2 last:border-b-0 hover:bg-hover"
    >
      {result && mail.sms ? (
        // An SMS has no sheets yet: its icon is a tooltip, and a tap opens its page. The
        // link says the result for a screen reader, before the reason it shows.
        <span aria-hidden="true" className={`row-span-3 flex justify-center pt-0.5 ${tone}`}>
          <Glyph
            icon={result.icon}
            word={reason ? `${result.word} · ${reason}` : result.word}
            size={17}
            className="pointer-fine:z-[1]"
          />
        </span>
      ) : result ? (
        // The whole left edge of the row, above the link's cover: a tap opens how fumi
        // handled the mail (owner, 2026-12-11 16:05 UTC: details behind the icons).
        <button
          type="button"
          onClick={() => props.onDetails("handling")}
          aria-haspopup="dialog"
          aria-label={`How fumi handled it: ${reason ? `${result.word} · ${reason}` : result.word}`}
          title={reason && mail.excerpt ? `${result.word} · ${reason}` : result.word}
          // 48 px wide: out over the row's padding and into the gap beside it.
          className={`relative z-[1] row-span-3 -my-2 -mr-2 -ml-2 flex justify-center px-2 pt-2.5 hover:bg-black/5 dark:hover:bg-white/5 ${tone}`}
        >
          <result.icon aria-hidden="true" size={17} strokeWidth={1.8} />
        </button>
      ) : (
        <span className="row-span-3 flex justify-center pt-0.5 text-muted">
          {mail.imported ? (
            <Glyph icon={Archive} word="Imported" size={17} className="pointer-fine:z-[1]" />
          ) : null}
        </span>
      )}
      <span className="flex min-w-0 items-center gap-1.5">
        {mail.sms ? (
          // The sender as the phone reported it, which anyone can choose: no sheet. The
          // link says it, with "SMS", for a screen reader.
          <span
            aria-hidden="true"
            className="flex min-w-0 items-center gap-1 py-px text-[15px] font-semibold"
          >
            <Glyph
              icon={MessageSquareText}
              word="SMS"
              size={15}
              className="shrink-0 text-muted pointer-fine:z-[1]"
            />
            <span className="truncate">{mail.from ?? "Unknown sender"}</span>
          </span>
        ) : (
          /* Above the link's cover: a tap opens who sent the mail and how it arrived. */
          <button
            type="button"
            onClick={() => props.onDetails("sender")}
            aria-haspopup="dialog"
            aria-label={`${mail.from ?? "Unknown sender"}, about the sender`}
            className="relative z-[1] -my-1.5 -ml-1.5 flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-[15px] font-semibold hover:bg-black/5 dark:hover:bg-white/5"
          >
            <SenderLogo logo={mail.logo} />
            <span className="truncate">{mail.from ?? "Unknown sender"}</span>
          </button>
        )}
        {marked ? (
          // A small mark of the mail state (docs/mail-state.md); "new" has none.
          <span
            aria-hidden="true"
            title={mail.state === "kept" ? "Kept" : "Done"}
            className={`ml-auto flex shrink-0 items-center ${mail.state === "kept" ? "text-accent" : "text-muted"}`}
          >
            {mail.state === "kept" ? (
              <Bookmark aria-hidden="true" size={14} strokeWidth={1.8} />
            ) : (
              <CircleCheck aria-hidden="true" size={14} strokeWidth={1.8} />
            )}
          </span>
        ) : null}
        {mail.files > 0 ? (
          // Beside the time, as mail apps show it; the link says it for a screen reader.
          <span
            aria-hidden="true"
            title={mail.files === 1 ? "1 attachment" : `${mail.files} attachments`}
            className={`${marked ? "" : "ml-auto "}flex shrink-0 items-center gap-px text-xs text-muted`}
          >
            <Paperclip aria-hidden="true" size={14} strokeWidth={1.8} />
            <span>{mail.files > 1 ? mail.files : ""}</span>
          </span>
        ) : null}
        {received && mail.receivedAt ? (
          <time
            aria-hidden="true"
            dateTime={mail.receivedAt}
            title={received.full}
            className={`${mail.files > 0 || marked ? "" : "ml-auto "}shrink-0 text-[13px] text-muted tabular-nums`}
          >
            {received.short}
          </time>
        ) : null}
      </span>
      <Link
        to={mail.sms ? "/sms/$id" : "/m/$id"}
        params={{ id: mail.id }}
        className="block min-w-0 after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
      >
        {/* The sender, the attachments and the time lie outside the link, beside the
            sender's button; the link still says them for a screen reader. */}
        <span className="sr-only">
          {`${[
            mail.sms
              ? `SMS from ${mail.from ?? "an unknown sender"}`
              : (mail.from ?? "Unknown sender"),
            mail.state === "kept" ? "kept" : mail.state === "done" ? "done" : null,
            mail.files === 0
              ? null
              : mail.files === 1
                ? "1 attachment"
                : `${mail.files} attachments`,
            received && mail.receivedAt ? received.full : null,
            // An SMS's icon is no button that says it.
            mail.sms && result ? result.word : null,
          ]
            .filter(Boolean)
            .join(", ")}: `}
        </span>
        {/* Room on the right for the code's chip, which lies over the row's link. */}
        {mail.sms ? (
          // An SMS has no subject: its text takes two lines, and why below it.
          <>
            <span className={`line-clamp-2 ${mail.code ? "pr-36" : ""}`}>
              {mail.preview || "(no text)"}
            </span>
            {reason ? (
              <span className={`block truncate text-sm font-medium ${tone}`}>{reason}</span>
            ) : null}
          </>
        ) : (
          <span className={`block truncate ${mail.code ? "pr-36" : ""}`}>
            {mail.subject || "(no subject)"}
          </span>
        )}
        {mail.sms ? null : mail.excerpt ? (
          // Where the words were found, in place of the first characters of the body.
          <span className="line-clamp-2 text-sm text-muted">
            <Marked text={mail.excerpt.replace(/\s+/g, " ")} words={props.words} />
          </span>
        ) : reason || mail.preview ? (
          <span className="block truncate text-sm text-muted">
            {reason ? <span className={`font-medium ${tone}`}>{reason}</span> : null}
            {reason && mail.preview ? " · " : null}
            {mail.preview}
          </span>
        ) : null}
      </Link>
      {mail.code ? (
        <span className="absolute top-[30px] right-3">
          <Code code={mail.code} small now={props.now} />
        </span>
      ) : mail.signInLink ? (
        // The code first: a mail rarely has both, and the link is on its page too. A line
        // of its own under the row's text, so neither the subject nor the preview loses
        // width.
        <SignInLinkLine link={mail.signInLink} receivedAt={mail.receivedAt} now={props.now} />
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
  // One sheet for the list: the mail whose icon or sender was tapped last.
  const details = useMailDetails();
  const [tapped, setTapped] = useState<Row | null>(null);
  const outcome = tapped?.outcome ?? null;
  return (
    <>
      {/* One framed panel of lines: denser than a card for each mail (owner, 16:16 UTC).
          `isolate`: the icons lifted above the rows' links stay below a sticky header. */}
      {props.rows.length === 0 ? (
        <p className="px-5 py-6 text-sm text-muted">{props.empty ?? "No mail."}</p>
      ) : (
        <ul className="isolate mx-2 overflow-hidden rounded-xl border border-line bg-surface">
          {props.rows.map((mail) => (
            <Row
              key={mail.id}
              mail={mail}
              words={props.words ?? null}
              now={props.now}
              timeZone={props.timeZone}
              onDetails={(kind) => {
                setTapped(mail);
                // Read again once the row shows the mail as handled otherwise.
                details.show(kind, mail.id, JSON.stringify(mail.outcome));
              }}
            />
          ))}
        </ul>
      )}
      {/* Kept while the list is empty too, so a sheet open when it emptied stays one. */}
      <MailDetails
        state={details}
        heading={{
          sender: {
            title: (
              <span className="flex items-center gap-2">
                <SenderLogo logo={tapped?.logo ?? null} />
                <span className="min-w-0">{tapped?.from ?? "Unknown sender"}</span>
              </span>
            ),
            label: "About the sender",
            sub: tapped?.subject || "(no subject)",
          },
          handling: {
            title: outcome ? resultOf(outcome.result).word : "How fumi handled it",
            label: "How fumi handled it",
            sub: outcome ? (reasonOf(outcome) ?? undefined) : undefined,
          },
        }}
      />
    </>
  );
}
