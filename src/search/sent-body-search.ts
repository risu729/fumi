import { ARCHIVE_LIMITS } from "../catalog/limits.ts";
import * as v from "valibot";
import { SENT_MANIFEST, SENT_STATES_SQL } from "../shared/mail-record.ts";
import { safeErrorSummary } from "../shared/error-summary.ts";
import { sha256Hex } from "../shared/sha256.ts";
import {
  bodyChunks,
  InvalidSearchSource,
  OUTDATED_SQL,
  publishEntry,
  verifiedText,
} from "./search-text.ts";

/**
 * The bodies of mail sent through fumi, as entries of the content index that all messages
 * share (docs/sent-body-search.md). An entry has the key of the send's input.json, and
 * `searchMailContent` finds it with the rest. Apart from content-search.ts, so that a send
 * does without what indexes received mail.
 */
interface Catalog {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}
interface Send {
  operation_id: string;
  input_key: string;
  input_hash: string;
  created_at: number;
}

/** What the index reads of an input.json. */
const sentInput = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    input: v.object({
      payload: v.object({ text: v.optional(v.string()), html: v.optional(v.string()) }),
      reply_message_id: v.optional(v.unknown()),
    }),
    forward_message_id: v.optional(v.unknown()),
  }),
);

/** The composed message of a send, or null when its input.json can never be read: it is not
 * there, not the one that was sent, or not the expected JSON. */
async function composedMessage(ctx: Catalog, send: Send) {
  let json: string;
  try {
    json = await verifiedText(
      ctx.MAIL_ARCHIVE,
      send.input_key,
      send.input_hash,
      ARCHIVE_LIMITS.sendBytes,
    );
  } catch (error) {
    if (error instanceof InvalidSearchSource) return null;
    throw error;
  }
  const parsed = v.safeParse(sentInput, json);
  return parsed.success ? parsed.output : null;
}

/** The searched sends that the index lacks, or holds as an older version wrote them. */
const SENDS_SQL = `SELECT o.operation_id,o.input_key,o.input_hash,o.created_at FROM outbound_operations o
  LEFT JOIN mail_search_documents d ON d.raw_key=o.input_key
  WHERE ${SENT_STATES_SQL} AND (d.raw_key IS NULL OR d.manifest_key!='${SENT_MANIFEST}' OR ${OUTDATED_SQL("d")})`;

/** Indexes one send. What can never be read gets an entry without text, so that it is read
 * once; a failed D1 or R2 request leaves the send to the next run. */
async function indexSend(
  ctx: Catalog,
  db: D1DatabaseSession,
  send: Send,
): Promise<"indexed" | "deferred"> {
  try {
    const message = await composedMessage(ctx, send);
    const part = async (text: string) => ({
      text,
      sha256: await sha256Hex(new TextEncoder().encode(text)),
    });
    const { text, html } = message?.input.payload ?? {};
    const body = await bodyChunks(
      text === undefined ? null : await part(text),
      html === undefined ? null : () => part(html),
    );
    await publishEntry(
      db,
      { rawKey: send.input_key, time: send.created_at, manifestKey: SENT_MANIFEST },
      body.entries,
      message
        ? {
            omitted: body.omitted,
            composed:
              typeof message.forward_message_id === "string"
                ? "forward"
                : typeof message.input.reply_message_id === "string"
                  ? "reply"
                  : "new",
          }
        : { omitted: ["sent_record_unavailable"] },
      // A send never changes what it sent, so two runs write the same entry.
      {
        sql: "EXISTS (SELECT 1 FROM outbound_operations WHERE operation_id=? AND input_hash=?)",
        values: [send.operation_id, send.input_hash],
      },
    );
    return "indexed";
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "sent_body_search",
        status: "failed",
        operationId: send.operation_id,
        ...safeErrorSummary(error),
      }),
    );
    return "deferred";
  }
}

/**
 * Indexes a send right after it settles (ADR 0022), so it is searchable at once, and again a
 * minute later in the send's task. One that is indexed, or not searched, is left alone.
 */
export async function indexSentBody(ctx: Catalog, operationId: string) {
  const db = ctx.MAIL_CATALOG.withSession("first-primary");
  const send = await db
    .prepare(`${SENDS_SQL} AND o.operation_id=?`)
    .bind(operationId)
    .first<Send>();
  return send ? await indexSend(ctx, db, send) : "absent";
}

/** The sends of one run of the repair (`repairContentSearch`), newest first: those that neither
 * the send nor its task indexed, and those of an older index version. */
export async function repairSentBodies(ctx: Catalog, limit: number) {
  const db = ctx.MAIL_CATALOG.withSession("first-primary");
  const sends = (
    await db.prepare(`${SENDS_SQL} ORDER BY o.created_at DESC LIMIT ?`).bind(limit).all<Send>()
  ).results;
  const counts = { indexed: 0, deferred: 0 };
  for (const send of sends)
    // oxlint-disable-next-line no-await-in-loop -- Hold at most one bounded input in memory.
    counts[await indexSend(ctx, db, send)] += 1;
  return counts;
}
