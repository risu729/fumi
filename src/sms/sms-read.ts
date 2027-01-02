// Reading SMS from the owner's phone over MCP and in the web client (ADR 0010), with
// mail:read, as mail is read. SMS text is untrusted data: it can carry fake codes, links
// or instructions.
import {
  recordedOutcome,
  ROUTING_COLUMNS,
  ROUTING_JOINS,
  ruleLabelReader,
} from "../mail/mail-routing.ts";
import { requireRead } from "../mail/mail-rows.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import type { RoutingRecord } from "../mail/mail-outcome.ts";
import { SMS_MANIFEST } from "../shared/mail-record.ts";
import type { MailPrincipal } from "../shared/principal.ts";

export interface SmsReadEnvironment {
  MAIL_CATALOG: D1Database;
}

export const SMS_READ_LIMITS = {
  /** Characters of text per search result; read_messages returns the whole text.
   * Measured 2027-01-02: the longest of 50 SMS has 633. */
  searchText: 2000,
} as const;

export interface SmsRow {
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

/** What a search result of an SMS shows, over sms_messages `sm`. */
export const SMS_COLUMNS =
  "sm.sms_id,sm.message_id,sm.sender,sm.recipient,sm.sim_number,sm.line_number,sm.body,sm.device_received_at,sm.received_at,sm.raw_sha256";

const SMS_ID = /^sms_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function db(env: SmsReadEnvironment) {
  return env.MAIL_CATALOG.withSession("first-primary");
}

/** One SMS as a search result. */
export function smsSummary(row: SmsRow) {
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

/** The stored verification code of an SMS, for its page in the web client; the client
 * applies the expiry (`codeView`). */
export async function readSmsCode(env: SmsReadEnvironment, p: MailPrincipal, id: string) {
  requireRead(p);
  const row = await db(env)
    .prepare(
      `SELECT pv.code_value AS value, pv.code_display AS display, pv.code_expires_at AS expires_at,
        pv.code_lifetime_stated AS stated
      FROM sms_messages s JOIN mail_previews pv ON pv.raw_key = s.raw_key
      WHERE s.sms_id = ? AND pv.manifest_key = ? AND pv.code_value IS NOT NULL`,
    )
    .bind(id, SMS_MANIFEST)
    .first<{ value: string; display: string; expires_at: number | null; stated: number | null }>();
  return row && { ...row, stated: row.stated === 1 };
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
