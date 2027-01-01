// The conversation under a mail or a send (docs/web-client.md, "Conversation").
import { Link } from "@tanstack/react-router";
import Archive from "lucide-react/icons/archive";
import Send from "lucide-react/icons/send";
import { use, useDeferredValue, useId, useState } from "react";
import type { ConversationResult, ConversationRow } from "../src/web/web-context.ts";
import { Glyph } from "./mail-parts.tsx";
import { receivedTime } from "./time.ts";

/**
 * Who a row is from, or to whom it was sent. Every text here is the sender's or a
 * recipient's: React writes it as text only, and a row's place in the conversation is a
 * claim of its headers, so the sender is always shown.
 */
function Who({ row }: { row: ConversationRow }) {
  if (row.sent)
    return (
      <>
        <Glyph icon={Send} word="Sent" alone={!row.to} />
        {row.to
          ? ` To ${row.to.address}${row.to.others > 0 ? ` and ${row.to.others} more` : ""}`
          : null}
      </>
    );
  return <>{row.from ?? "Unknown sender"}</>;
}

function Row(props: {
  row: ConversationRow;
  subject: string | null;
  now: number;
  timeZone: string;
}) {
  const { row } = props;
  const at = receivedTime(row.at, props.now, props.timeZone);
  const text = (
    <>
      <span className="flex items-baseline justify-between gap-3">
        <span className="truncate text-sm font-semibold">
          <Who row={row} />
        </span>
        {at && row.at ? (
          <time
            dateTime={row.at}
            title={at.full}
            className="shrink-0 text-[13px] text-muted tabular-nums"
          >
            {at.short}
          </time>
        ) : null}
      </span>
      {/* The subject only where it differs from the page's own. */}
      {row.subject && row.subject !== props.subject ? (
        <span className="block truncate text-sm">{row.subject}</span>
      ) : null}
      {row.preview ? (
        <span className="block truncate text-[13px] text-muted">{row.preview}</span>
      ) : null}
      {row.imported ? (
        <span className="block text-[13px] text-muted">
          <Glyph icon={Archive} word="Imported" alone />
        </span>
      ) : null}
    </>
  );
  const box = "block min-h-11 rounded-xl px-3 py-2";
  if (row.current)
    return (
      <li aria-current="page" className={`${box} bg-hover`}>
        {text}
      </li>
    );
  return (
    <li>
      {row.sent ? (
        <Link to="/sent/$id" params={{ id: row.id }} className={`${box} hover:bg-hover`}>
          {text}
        </Link>
      ) : (
        <Link to="/m/$id" params={{ id: row.id }} className={`${box} hover:bg-hover`}>
          {text}
        </Link>
      )}
    </li>
  );
}

/** How many earlier messages stand above the body before "Show n earlier" is tapped. */
const EARLIER_SHOWN = 2;

/**
 * The mail and sends linked with this one by Message-ID, oldest first. On a mail's page a
 * reply has the messages before it above its body (`part`: `earlier`), where a reader
 * needs them, and the ones after it below (`later`); without a part they all stand
 * together, this one marked. Nothing shows when nothing is linked, or when the
 * conversation cannot be read: the page is still the mail's.
 */
export function Conversation(props: {
  conversation: ConversationResult;
  subject: string | null;
  part?: "earlier" | "later" | undefined;
}) {
  const { conversation, part } = props;
  const id = useId();
  const [all, setAll] = useState(false);
  if (conversation.status !== "ready" || conversation.rows.length < 2) return null;
  const at = conversation.rows.findIndex((row) => row.current);
  const rows =
    part === undefined
      ? conversation.rows
      : part === "earlier"
        ? conversation.rows.slice(0, Math.max(at, 0))
        : conversation.rows.slice(at + 1);
  // Said once, where the mail is that it is near to.
  const partial = conversation.truncated && (part !== "later" || at === 0);
  if (rows.length === 0) return null;
  const hidden = part === "earlier" && !all ? Math.max(0, rows.length - EARLIER_SHOWN) : 0;
  return (
    <section
      aria-labelledby={id}
      className={part === "earlier" ? "mt-3" : "border-t border-line px-2 py-3"}
    >
      <h2
        id={id}
        className={
          part === "earlier" ? "sr-only" : "px-3 pb-1 text-[13px] font-semibold text-muted"
        }
      >
        {part === "earlier"
          ? "Earlier messages"
          : part === "later"
            ? "Later messages"
            : "This conversation"}
      </h2>
      {hidden > 0 ? (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="-ml-3 flex min-h-11 items-center rounded-xl px-3 text-sm font-semibold hover:bg-hover"
        >
          {`Show ${hidden} earlier`}
        </button>
      ) : null}
      <ol
        className={
          part === "earlier" ? "divide-y divide-line rounded-xl border border-line" : undefined
        }
      >
        {rows.slice(hidden).map((row) => (
          <Row
            key={row.id}
            row={row}
            subject={props.subject}
            now={conversation.now}
            timeZone={conversation.timeZone}
          />
        ))}
      </ol>
      {partial ? (
        <p className={`pt-1 text-[13px] text-muted ${part === "earlier" ? "" : "px-3"}`}>
          Only part of this conversation may be shown here: the mail nearest this one in time, a few
          replies deep.
        </p>
      ) : null}
    </section>
  );
}

/**
 * The conversation of a page that did not wait for it, inside a `Suspense` boundary. When
 * the page is read again (Done, or a step back to it), the one shown stays until the new
 * one arrives.
 */
export function LaterConversation(props: {
  conversation: Promise<ConversationResult>;
  subject: string | null;
  part?: "earlier" | "later" | undefined;
}) {
  return <Conversation {...props} conversation={use(useDeferredValue(props.conversation))} />;
}
