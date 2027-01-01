// Reading SMS from the owner's phone over MCP and in the web client (ADR 0010), with
// mail:read, as mail is read. SMS text is untrusted data: it can carry fake codes, links
// or instructions.
import {
  itemOrder,
  listedOutcome,
  type ListPosition,
  type OutcomeValues,
} from "../mail/mail-list-rows.ts";
import {
  recordedOutcome,
  ROUTING_COLUMNS,
  ROUTING_JOINS,
  ruleLabelReader,
} from "../mail/mail-routing.ts";
import { requireRead } from "../mail/mail-rows.ts";
import { freshMailListItems } from "../mail/mail-list-items.ts";
import { itemStateSql, listedStateSql } from "../mail/mail-state-sql.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import type { RoutingRecord } from "../mail/mail-outcome.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import { VERIFICATION_CODE_BODY_CHARACTERS } from "../extraction/verification-code.ts";

export interface SmsReadEnvironment {
  MAIL_CATALOG: D1Database;
}

export const SMS_READ_LIMITS = {
  /** Characters of text per search result; read_sms returns the whole text. */
  searchText: 2000,
  /**
   * Characters of text read per row of the web client's list: as many as the code
   * patterns read before they normalize and cut (`extractVerificationCode`), so that a
   * row shows the code its page does. The row shows the first 300.
   */
  listText: VERIFICATION_CODE_BODY_CHARACTERS * 2,
} as const;

interface SmsRow {
  sms_id: string;
  message_id: string;
  sender: string;
  recipient: string | null;
  sim_number: number | null;
  line_number: string | null;
  body: string;
  device_received_at: string;
  received_at: string;
  raw_sha256: string;
}

const SMS_ID = /^sms_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECEIVED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function db(env: SmsReadEnvironment) {
  return env.MAIL_CATALOG.withSession("first-primary");
}

function summary(row: SmsRow) {
  const truncated = row.body.length > SMS_READ_LIMITS.searchText;
  let end = SMS_READ_LIMITS.searchText;
  // Never cut a surrogate pair in half.
  if (truncated && /[\uD800-\uDBFF]/.test(row.body[end - 1] ?? "")) end--;
  return {
    id: row.sms_id,
    sender: row.sender,
    recipient: row.recipient,
    sim_number: row.sim_number,
    line_number: row.line_number,
    received_at: row.received_at,
    device_received_at: row.device_received_at,
    text: truncated ? row.body.slice(0, end) : row.body,
    text_truncated: truncated,
  };
}

interface Cursor {
  /** Filters the page was made for; a token is valid only with the same ones. */
  q: string;
  t: string;
  i: string;
}

function filterKey(input: SearchSmsInput) {
  return JSON.stringify([
    input.since ?? null,
    input.sender ?? null,
    input.text ?? null,
    input.line_number ?? null,
    // Appended only when given, so page tokens issued before the filter existed still match.
    ...(input.state === undefined ? [] : [input.state]),
  ]);
}

function encodeCursor(cursor: Cursor) {
  return new TextEncoder()
    .encode(JSON.stringify(cursor))
    .toBase64({ alphabet: "base64url", omitPadding: true });
}

function decodeCursor(token: string, input: SearchSmsInput): Cursor {
  let cursor: unknown;
  try {
    cursor = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        Uint8Array.fromBase64(token, { alphabet: "base64url" }),
      ),
    );
  } catch {
    throw new MailReadError("invalid_page_token");
  }
  if (
    typeof cursor !== "object" ||
    cursor === null ||
    !("q" in cursor && "t" in cursor && "i" in cursor) ||
    typeof cursor.q !== "string" ||
    typeof cursor.t !== "string" ||
    typeof cursor.i !== "string" ||
    !RECEIVED_AT.test(cursor.t) ||
    !SMS_ID.test(cursor.i)
  )
    throw new MailReadError("invalid_page_token");
  if (cursor.q !== filterKey(input)) throw new MailReadError("page_query_mismatch");
  return { q: cursor.q, t: cursor.t, i: cursor.i };
}

export interface SearchSmsInput {
  since?: string | undefined;
  sender?: string | undefined;
  text?: string | undefined;
  line_number?: string | undefined;
  state?: "new" | "kept" | "todo" | "done" | undefined;
  max_results: number;
  next_page_token?: string | undefined;
}

/** Newest first by fumi's receive time. Filters: receive time at or after `since`, exact
 * sender, exact owner's line number, and a literal, case-sensitive substring of the text. */
export async function searchSms(env: SmsReadEnvironment, p: MailPrincipal, input: SearchSmsInput) {
  requireRead(p);
  const where: string[] = [];
  const values: (string | number)[] = [];
  if (input.since !== undefined) {
    const since = Date.parse(input.since);
    const normalized = Number.isNaN(since) ? "" : new Date(since).toISOString();
    if (!RECEIVED_AT.test(normalized)) throw new MailReadError("invalid_search_date");
    where.push("received_at >= ?");
    values.push(normalized);
  }
  if (input.sender !== undefined) {
    where.push("sender = ?");
    values.push(input.sender);
  }
  if (input.line_number !== undefined) {
    where.push("line_number = ?");
    values.push(input.line_number);
  }
  if (input.text !== undefined) {
    where.push("instr(body, ?) > 0");
    values.push(input.text);
  }
  // The mail state of each SMS (ADR 0017); a fixed condition with no bound values.
  if (input.state !== undefined) {
    await freshMailListItems(env);
    where.push(
      `raw_key IN (SELECT li.raw_key FROM mail_list_items li WHERE li.source_kind='sms' AND ${itemStateSql("li", input.state)})`,
    );
  }
  if (input.next_page_token !== undefined) {
    const cursor = decodeCursor(input.next_page_token, input);
    where.push("(received_at < ? OR (received_at = ? AND sms_id < ?))");
    values.push(cursor.t, cursor.t, cursor.i);
  }
  const { results } = await db(env)
    .prepare(
      `SELECT sms_id, message_id, sender, recipient, sim_number, line_number, body, device_received_at, received_at, raw_sha256
      FROM sms_messages ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY received_at DESC, sms_id DESC LIMIT ?`,
    )
    .bind(...values, input.max_results + 1)
    .all<SmsRow>();
  const page = results.slice(0, input.max_results);
  const last = page.at(-1);
  return {
    messages: page.map(summary),
    next_page_token:
      results.length > input.max_results && last
        ? encodeCursor({ q: filterKey(input), t: last.received_at, i: last.sms_id })
        : null,
    sms_content_trust: "untrusted_data",
  };
}

/** The columns `recordedOutcome` reads, as a row has them. */
type RoutingColumns = { job_state: string | null } & Omit<RoutingRecord, "state">;

/** One SMS with its whole text and what the routing did with it, as `readMail` says it. */
export async function readSms(env: SmsReadEnvironment, p: MailPrincipal, id: string) {
  requireRead(p);
  if (!SMS_ID.test(id)) throw new MailReadError("invalid_message_id");
  const row = await db(env)
    .prepare(
      `SELECT s.sms_id, s.message_id, s.sender, s.recipient, s.sim_number, s.line_number, s.body,
        s.device_received_at, s.received_at, s.raw_sha256, ${ROUTING_COLUMNS}
      FROM sms_messages s ${ROUTING_JOINS} WHERE s.sms_id = ?`,
    )
    .bind(id)
    .first<SmsRow & RoutingColumns>();
  if (!row) throw new MailReadError("message_not_found");
  return {
    id: row.sms_id,
    sender: row.sender,
    recipient: row.recipient,
    sim_number: row.sim_number,
    line_number: row.line_number,
    received_at: row.received_at,
    device_received_at: row.device_received_at,
    text: row.body,
    gateway_message_id: row.message_id,
    raw_sha256: row.raw_sha256,
    routing_outcome: await recordedOutcome(row, ruleLabelReader(env)),
    sms_content_trust: "untrusted_data",
  };
}

type SmsListSqlRow = {
  sms_id: string;
  sender: string;
  line_number: string | null;
  text: string;
  received_at: string;
  list_state: "new" | "kept" | "done" | null;
  list_note: string | null;
} & OutcomeValues;

/**
 * SMS newest first for the web client's list, beside live mail (docs/web-client.md,
 * "SMS"), with the outcome and state of each from `mail_list_items`, as for mail. A
 * place at a mail (`id` null) lies above every SMS of its time: a mail comes first where
 * the two share a time.
 */
export async function listSmsRows(
  env: SmsReadEnvironment,
  p: MailPrincipal,
  args: {
    limit: number;
    before?: ListPosition | null;
    /** Rows newer than this place instead, read upwards; returned newest first. */
    after?: ListPosition | null;
    /** Only SMS these clauses select (`listFilterSql`); they bind nothing. */
    where?: string[];
  },
) {
  requireRead(p);
  const where = ["li.source_kind='sms'"];
  const values: (string | number)[] = [];
  const before = args.before ?? null;
  const after = before ? null : (args.after ?? null);
  for (const place of [before, after])
    if (place && (place.id === null ? false : !SMS_ID.test(place.id)))
      throw new MailReadError("invalid_page_token");
  // The item of an SMS has its receive time, and its ID without `sms_`. The first
  // bound lets the walk start in the index; the second places it among SMS of the same time.
  const time = "COALESCE(li.received_at,'')";
  if (before)
    if (before.id === null) {
      where.push(`${time}<=?`);
      values.push(before.time);
    } else {
      where.push(`${time}<=? AND (${time}<? OR li.external_id<?)`);
      values.push(before.time, before.time, before.id.slice(4));
    }
  if (after)
    if (after.id === null) {
      where.push(`${time}>?`);
      values.push(after.time);
    } else {
      where.push(`${time}>=? AND (${time}>? OR li.external_id>?)`);
      values.push(after.time, after.time, after.id.slice(4));
    }
  where.push(...(args.where ?? []));
  const { results } = await db(env)
    .prepare(
      `SELECT s.sms_id, s.sender, s.line_number, substr(s.body, 1, ?) AS text, s.received_at,
        li.outcome, li.outcome_by, li.outcome_rule, li.outcome_category, li.outcome_owner,
        li.outcome_reason, li.spam, ${listedStateSql("li")} AS list_state, li.note AS list_note
      FROM mail_list_items li CROSS JOIN sms_messages s ON s.raw_key=li.raw_key
      WHERE ${where.join(" AND ")}
      ORDER BY ${itemOrder(after ? "ASC" : "DESC")} LIMIT ?`,
    )
    .bind(SMS_READ_LIMITS.listText, ...values, args.limit)
    .all<SmsListSqlRow>();
  const rows = results.map((row) => ({
    id: row.sms_id,
    sender: row.sender,
    line_number: row.line_number,
    text: row.text,
    received_at: row.received_at,
    outcome: listedOutcome(row),
    state: row.list_state,
    note: row.list_note,
  }));
  return after ? rows.reverse() : rows;
}

/** fumi's receive time of the newest stored SMS, for get_profile. */
export async function smsProfile(env: SmsReadEnvironment) {
  try {
    const row = await db(env)
      .prepare("SELECT received_at FROM sms_messages ORDER BY received_at DESC LIMIT 1")
      .first<{ received_at: string }>();
    return {
      status: "observed" as const,
      last_received_at: row?.received_at ?? null,
      content_trust: "untrusted_data" as const,
    };
  } catch {
    return {
      status: "unavailable" as const,
      last_received_at: null,
      content_trust: "untrusted_data" as const,
    };
  }
}
