// How stored mail is named and read: the bindings, the public IDs and the SQL conditions that
// every reader of it shares.

export interface MailReadEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}

/**
 * A mail_extractions row `e` is current for its archive_sources row `s` only while it is
 * complete and was extracted from the original the catalog holds now. Every reader of
 * derived content uses this, and it matches current_complete in mail-health.ts.
 */
export const CURRENT_EXTRACTION_SQL =
  "e.status='complete' AND s.raw_state='present' AND e.raw_sha256=s.raw_sha256";

/** The `archive_sources` kinds that are mail. The catalog also holds `sms` (ADR 0010). */
export const MAIL_SOURCE_KINDS = ["email_routing", "gmail", "mailbox_export"] as const;
export type MailSourceKind = (typeof MAIL_SOURCE_KINDS)[number];

/**
 * An archive_sources row `s` is mail. Every query that serves, repairs or counts mail
 * without naming one kind, or joining a table that only mail has, uses this: another
 * kind has no MIME original, no extraction and no `mail_` ID. Unary + keeps the planner
 * on the index the query is written for, not one that starts with source_kind.
 */
export const MAIL_SOURCE_SQL = `+s.source_kind IN (${MAIL_SOURCE_KINDS.map((kind) => `'${kind}'`).join(",")})`;

/** The `manifest_key` of an SMS's rows in the tables it shares with mail: an SMS has no MIME
 * manifest. Also the namespace of its source. */
export const SMS_MANIFEST = "sms-v1";

/** The `manifest_key` of a fumi-sent mail's entry in the content index, whose key is that of the
 * send's input.json. Migration 0093 repeats it. */
export const SENT_MANIFEST = "sent-v1";

export const inboundMessageId = (id: string) => `mail_${id}`;

/** A public sent-record ID. Its suffix names an outbound operation. */
export const SENT_ID = /^sent_[A-Za-z0-9_-]{1,200}$/;

/**
 * Submission states searched as sent mail: provider acceptance, and the uncertain outcomes
 * that may have reached the provider (a surviving `submitting` claim reads as `unknown`).
 * `prepared` was never submitted and `rejected` was refused by the provider.
 */
export const SENT_STATES = ["accepted", "unknown"];
export const SENT_STATES_SQL = "o.state IN ('accepted','unknown','submitting')";

/** The ISO time of an operation's created_at, so sent and archived mail share one order key. */
export const SENT_TIME_SQL =
  "strftime('%Y-%m-%dT%H:%M:%S',o.created_at/1000,'unixepoch')||printf('.%03dZ',o.created_at%1000)";
