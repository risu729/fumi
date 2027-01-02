import {
  CURRENT_EXTRACTION_SQL,
  inboundMessageId,
  MAIL_SOURCE_SQL,
} from "../shared/mail-record.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { compareMailListItems, LIST_PROJECTION_VERSION } from "./mail-list-items.ts";
import { createDeadline } from "../shared/bounded-io.ts";
import { CURRENT_IDENTITY_SQL } from "../catalog/mail-identity.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import { FORWARD_FAILURE_CODES, SMTP_ENHANCED_STATUS } from "../catalog/receipt-schema.ts";

export interface MailHealthEnvironment {
  MAIL_CATALOG: Pick<D1Database, "prepare">;
}
const DAY_MS = 24 * 60 * 60 * 1000;

const HEALTH_LIMITS = {
  /** How long the whole answer may take. What is late is left out of it.
   * Choice: a caller waits for it. */
  deadlineMs: 5_000,
  /** Rows that one section counts: the newest of a table, or the oldest undecided and kept
   * items. Only the count of the list table is over all of it.
   * Choice: about two weeks of live mail (docs/limits.md). */
  rows: 1000,
  /** Characters of a receipt's copy in D1 that is read.
   * Measured 2027-01-02: a receipt has 550 bytes at most. */
  snapshotCharacters: 64 * 1024,
  /** The failed forward list is a short worklist; counts still cover the whole window.
   * Choice: one fault fails them all alike. */
  failedForwards: 20,
  /** The newest items of the list table whose values are computed again and compared.
   * From: one page of the list (`WEB_MAIL_LIMITS.rows`). */
  compared: 50,
  /** Mail to do that is counted as old. Choice: what nobody decided the same day. */
  undecidedMs: DAY_MS,
  /** Kept mail that is counted as old. Choice: a week. */
  keptMs: 7 * DAY_MS,
} as const;
const EXTERNAL_ID = /^[a-zA-Z0-9-]{1,128}$/;
const RECEIVED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// A retained snapshot whose version, forwarding outcome and identity agree with its row.
const KNOWN_RECEIPT_SQL = `CASE WHEN receipt_snapshot IS NOT NULL AND length(receipt_snapshot)<=${HEALTH_LIMITS.snapshotCharacters} AND json_valid(receipt_snapshot)
        THEN CASE WHEN (
          (json_extract(receipt_snapshot,'$.schemaVersion')=1 AND forward_status IN ('forwarded','failed'))
          OR (json_extract(receipt_snapshot,'$.schemaVersion')=3 AND forward_status='failed')
          OR (json_extract(receipt_snapshot,'$.schemaVersion')=4 AND forward_status='skipped'
            AND json_extract(receipt_snapshot,'$.forward.reason')='gmail_relay')
          OR (json_extract(receipt_snapshot,'$.schemaVersion')=5 AND forward_status='skipped'
            AND json_extract(receipt_snapshot,'$.forward.reason')='not_awaited'))
          AND json_extract(receipt_snapshot,'$.ingestId')=external_id
          AND json_extract(receipt_snapshot,'$.archive.status') IN ('stored','failed')
          AND json_extract(receipt_snapshot,'$.forward.status')=forward_status THEN 1 ELSE 0 END ELSE 0 END`;
const TABLES = [
  "archive_sources",
  "archive_scan",
  "processing_jobs",
  "mail_extractions",
  "mail_identity",
  "gmail_relay_deliveries",
  "mail_states",
  "mail_state_start",
  "sms_messages",
  "mail_list_items",
] as const;
type HealthSection =
  | {
      status: "observed";
      window: {
        records: number;
        limit: number;
        truncated: boolean;
        selection: "latest_inserted_rows" | "state_rows" | "newest_items";
      };
      counts: Record<string, number>;
    }
  | UnknownSection;
type UnknownSection = {
  status: "unknown";
  reason: "schema_missing" | "query_unavailable" | "invalid_catalog_evidence";
};
interface FailedForward {
  id: string;
  received_at: string;
  code: (typeof FORWARD_FAILURE_CODES)[number];
  smtp_status: string | null;
  /** Whether a later forwarded ingress row in the window has the same Message-ID header. */
  recovery: "recovered" | "unrecovered" | "unknown";
  recovered_by: string | null;
}
type ForwardFailureSection =
  | (Extract<HealthSection, { status: "observed" }> & {
      failed_forwards: FailedForward[];
      failed_forwards_truncated: boolean;
    })
  | UnknownSection;
interface ForwardFailureRow {
  records: number;
  truncated: number;
  failures: number;
  recovered: number;
  unrecovered: number;
  recovery_unknown: number;
  external_id: string | null;
  received_at: unknown;
  code: unknown;
  smtp_status: unknown;
  keyed: number | null;
  recovered_by: unknown;
}

/** Bounded catalog evidence, not a live R2 audit or proof that every email was captured. */
export async function getMailHealth(
  env: MailHealthEnvironment,
  principal: MailPrincipal,
  now = Date.now(),
) {
  if (!hasScope(principal, "mail:read")) throw new MailReadError("forbidden");
  const deadline = createDeadline(
    HEALTH_LIMITS.deadlineMs,
    () => new Error("Health query deadline"),
  );
  const bounded = <T>(read: () => Promise<T>): Promise<T> =>
    deadline.expired() ? Promise.reject(new Error("Health query deadline")) : deadline.race(read());
  try {
    let tables = new Set<string>();
    let schemaAvailable = false;
    try {
      const found = await bounded(() =>
        env.MAIL_CATALOG.prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name IN (${TABLES.map(() => "?").join(",")}) LIMIT ${TABLES.length}`,
        )
          .bind(...TABLES)
          .all<{ name: string }>(),
      );
      tables = new Set(found.results.map((row) => row.name));
      schemaAvailable = true;
    } catch {
      /* Unavailable schema remains unknown; do not synthesize zero counts. */
    }
    const section = async (
      required: string[],
      sql: string,
      fields: readonly string[],
      limit: number = HEALTH_LIMITS.rows,
      values: (number | string)[] = [],
      selection: "latest_inserted_rows" | "state_rows" = "latest_inserted_rows",
    ): Promise<HealthSection> => {
      if (!schemaAvailable) return { status: "unknown", reason: "query_unavailable" };
      if (!required.every((table) => tables.has(table)))
        return { status: "unknown", reason: "schema_missing" };
      let row: Record<string, number> | null;
      try {
        row = await bounded(() =>
          env.MAIL_CATALOG.prepare(sql)
            .bind(...values)
            .first<Record<string, number>>(),
        );
      } catch {
        return { status: "unknown", reason: "query_unavailable" };
      }
      if (
        !row ||
        ["records", "truncated", ...fields].some(
          (field) => !Number.isSafeInteger(row[field]) || row[field]! < 0,
        ) ||
        row["records"]! > limit ||
        row["truncated"]! > 1
      )
        return { status: "unknown", reason: "invalid_catalog_evidence" };
      return {
        status: "observed",
        window: {
          records: row["records"]!,
          limit,
          truncated: Boolean(row["truncated"]),
          selection,
        },
        counts: Object.fromEntries(fields.map((field) => [field, row[field]!])),
      };
    };
    const window = (where: string) =>
      `WITH observed AS (SELECT s.rowid AS health_row,s.* FROM archive_sources s ${where} ORDER BY s.rowid DESC LIMIT ${HEALTH_LIMITS.rows + 1}),
      sample AS (SELECT * FROM observed ORDER BY health_row DESC LIMIT ${HEALTH_LIMITS.rows})`;
    // The catalog section counts every source; the others judge work that only mail has.
    const catalogWindow = window("");
    const mailWindow = window(`WHERE ${MAIL_SOURCE_SQL}`);
    const windowCount =
      "COUNT(*) AS records,(SELECT COUNT(*) FROM observed)>" + HEALTH_LIMITS.rows + " AS truncated";
    // One query lists the newest failed forwards and counts recovery over the same window.
    // A failure is recovered when a later forwarded ingress row in the window carries the
    // same Message-ID header in a current extraction and the same envelope sender. Without
    // a msg-id shaped header (a non-empty part on each side of '@', so not "<>") it is
    // unknown. The match may be a copy of the same message to another alias, not a retry.
    const forwardFailures = async (): Promise<ForwardFailureSection> => {
      if (!schemaAvailable) return { status: "unknown", reason: "query_unavailable" };
      if (!tables.has("archive_sources") || !tables.has("mail_extractions"))
        return { status: "unknown", reason: "schema_missing" };
      let rows: ForwardFailureRow[];
      try {
        rows = (
          await bounded(() =>
            env.MAIL_CATALOG.prepare(
              `${mailWindow}, headers AS (
              SELECT s.health_row,s.external_id,s.received_at,s.forward_status,s.receipt_snapshot,
              ${KNOWN_RECEIPT_SQL} AS known_receipt,
              CASE WHEN ${CURRENT_EXTRACTION_SQL} AND json_valid(e.metadata_json)
                AND json_type(e.metadata_json,'$.messageId')='text'
              THEN json_extract(e.metadata_json,'$.messageId') END AS message_id
              FROM sample s LEFT JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.extractor_version='mime-v1'
              WHERE s.source_kind='email_routing'),
            keyed AS MATERIALIZED (SELECT h.*,
              CASE WHEN instr(trim(message_id,'<> '),'@')>1
                AND instr(trim(message_id,'<> '),'@')<length(trim(message_id,'<> '))
              THEN message_id END AS message_key,
              CASE WHEN known_receipt=1 THEN json_extract(receipt_snapshot,'$.envelope.from') END AS envelope_from
              FROM headers h),
            failed AS MATERIALIZED (SELECT f.*,CASE WHEN f.message_key IS NULL THEN NULL ELSE (
              SELECT r.external_id FROM keyed r WHERE r.message_key=f.message_key AND r.known_receipt=1
              AND r.envelope_from=f.envelope_from
              AND r.forward_status='forwarded' AND r.received_at>f.received_at
              ORDER BY r.received_at,r.external_id LIMIT 1) END AS recovered_by
              FROM keyed f WHERE f.known_receipt=1 AND f.forward_status='failed'),
            totals AS (SELECT (SELECT COUNT(*) FROM sample) AS records,
              (SELECT COUNT(*) FROM observed)>${HEALTH_LIMITS.rows} AS truncated,COUNT(*) AS failures,
              COALESCE(SUM(recovered_by IS NOT NULL),0) AS recovered,
              COALESCE(SUM(message_key IS NOT NULL AND recovered_by IS NULL),0) AS unrecovered,
              COALESCE(SUM(message_key IS NULL),0) AS recovery_unknown FROM failed),
            listed AS (SELECT health_row,external_id,received_at,recovered_by,message_key IS NOT NULL AS keyed,
              json_extract(receipt_snapshot,'$.forward.code') AS code,
              json_extract(receipt_snapshot,'$.forward.smtpStatus') AS smtp_status FROM failed
              ORDER BY COALESCE(received_at,'') DESC,health_row DESC LIMIT ${HEALTH_LIMITS.failedForwards})
            SELECT t.*,l.external_id,l.received_at,l.code,l.smtp_status,l.keyed,l.recovered_by
            FROM totals t LEFT JOIN listed l ORDER BY COALESCE(l.received_at,'') DESC,l.health_row DESC`,
            ).all<ForwardFailureRow>(),
          )
        ).results;
      } catch {
        return { status: "unknown", reason: "query_unavailable" };
      }
      const invalid = { status: "unknown", reason: "invalid_catalog_evidence" } as const;
      const totals = rows[0];
      const fields = [
        "records",
        "truncated",
        "failures",
        "recovered",
        "unrecovered",
        "recovery_unknown",
      ] as const;
      if (
        !totals ||
        fields.some((field) => !Number.isSafeInteger(totals[field]) || totals[field] < 0) ||
        totals.records > HEALTH_LIMITS.rows ||
        totals.truncated > 1 ||
        totals.recovered + totals.unrecovered + totals.recovery_unknown !== totals.failures
      )
        return invalid;
      const listed = rows.filter((row) => row.external_id !== null);
      if (listed.length !== Math.min(totals.failures, HEALTH_LIMITS.failedForwards)) return invalid;
      const failedForwards: FailedForward[] = [];
      for (const row of listed) {
        const {
          external_id: id,
          received_at: at,
          code,
          smtp_status: status,
          recovered_by: by,
        } = row;
        if (
          !EXTERNAL_ID.test(id!) ||
          typeof at !== "string" ||
          !RECEIVED_AT.test(at) ||
          !FORWARD_FAILURE_CODES.includes(code as FailedForward["code"]) ||
          (status !== null && (typeof status !== "string" || !SMTP_ENHANCED_STATUS.test(status))) ||
          (by !== null && (typeof by !== "string" || !EXTERNAL_ID.test(by))) ||
          (row.keyed !== 0 && row.keyed !== 1) ||
          (row.keyed === 0 && by !== null)
        )
          return invalid;
        failedForwards.push({
          id: inboundMessageId(id!),
          received_at: at,
          code: code as FailedForward["code"],
          smtp_status: status,
          recovery: by !== null ? "recovered" : row.keyed ? "unrecovered" : "unknown",
          recovered_by: by === null ? null : inboundMessageId(by),
        });
      }
      return {
        status: "observed",
        window: {
          records: totals.records,
          limit: HEALTH_LIMITS.rows,
          truncated: Boolean(totals.truncated),
          selection: "latest_inserted_rows",
        },
        counts: {
          receipt_forward_failures: totals.failures,
          receipt_forward_failures_recovered: totals.recovered,
          receipt_forward_failures_unrecovered: totals.unrecovered,
          receipt_forward_failures_recovery_unknown: totals.recovery_unknown,
        },
        failed_forwards: failedForwards,
        failed_forwards_truncated: totals.failures > HEALTH_LIMITS.failedForwards,
      };
    };
    // The list's own table (docs/archive-catalog.md, "The list table"): marked items wait
    // for a reader or the scheduled pass; a missing or different one is a defect.
    const listItems = async (): Promise<HealthSection> => {
      const counted = await section(
        ["archive_sources", "mail_list_items"],
        `SELECT 0 AS records,0 AS truncated,COUNT(i.raw_key) AS items,
        COALESCE(SUM(i.projection_version<?),0) AS marked,
        COALESCE(SUM(i.raw_key IS NULL),0) AS missing
        FROM archive_sources s LEFT JOIN mail_list_items i ON i.raw_key=s.raw_key
        WHERE s.source_kind IN ('email_routing','sms')`,
        ["items", "marked", "missing"],
        HEALTH_LIMITS.compared,
        [LIST_PROJECTION_VERSION],
      );
      if (counted.status === "unknown") return counted;
      try {
        const { compared, different } = await compareMailListItems(
          env,
          HEALTH_LIMITS.compared,
          bounded,
        );
        return {
          ...counted,
          window: {
            records: compared,
            limit: HEALTH_LIMITS.compared,
            truncated:
              counted.counts["items"]! - counted.counts["marked"]! > HEALTH_LIMITS.compared,
            selection: "newest_items",
          },
          counts: { ...counted.counts, different: different.length },
        };
      } catch {
        return { status: "unknown", reason: "query_unavailable" };
      }
    };
    const [catalog, mime, processing, scan, failures, copies, relay, state, list] =
      await Promise.all([
        section(
          ["archive_sources"],
          `${catalogWindow}, evidence AS (SELECT *,${KNOWN_RECEIPT_SQL} AS known_receipt FROM sample)
        SELECT ${windowCount},COALESCE(SUM(raw_state='present'),0) AS stored,
        COALESCE(SUM(raw_state='missing'),0) AS missing,COALESCE(SUM(raw_state NOT IN ('present','missing')),0) AS unknown,
        COALESCE(SUM(known_receipt),0) AS known_ingress_snapshots,
        COALESCE(SUM(CASE WHEN known_receipt THEN json_extract(receipt_snapshot,'$.archive.status')='failed' ELSE 0 END),0) AS receipt_archive_failures,
        COALESCE(SUM(CASE WHEN known_receipt THEN forward_status='failed' ELSE 0 END),0) AS receipt_forward_failures,
        COALESCE(SUM(CASE WHEN known_receipt THEN forward_status='skipped'
          AND json_extract(receipt_snapshot,'$.forward.reason')!='not_awaited' ELSE 0 END),0) AS receipt_forward_skipped,
        COALESCE(SUM(CASE WHEN known_receipt THEN json_extract(receipt_snapshot,'$.forward.reason')='not_awaited' ELSE 0 END),0) AS receipt_forward_not_recorded,
        COALESCE(SUM(CASE WHEN known_receipt THEN json_extract(receipt_snapshot,'$.forward.reason')='gmail_relay' ELSE 0 END),0) AS receipt_gmail_relay,
        COALESCE(SUM(source_kind='email_routing' AND known_receipt=0),0) AS ingress_snapshot_unknown,
        COALESCE(SUM(receipt_state='missing'),0) AS current_receipt_missing,
        COALESCE(SUM(receipt_state='invalid'),0) AS current_receipt_invalid,
        COALESCE(SUM(source_kind='gmail'),0) AS gmail_sources,
        COALESCE(SUM(source_kind='mailbox_export'),0) AS mailbox_export_sources,
        COALESCE(SUM(source_kind='sms'),0) AS sms_sources FROM evidence`,
          [
            "stored",
            "missing",
            "unknown",
            "known_ingress_snapshots",
            "receipt_archive_failures",
            "receipt_forward_failures",
            "receipt_forward_skipped",
            "receipt_forward_not_recorded",
            "receipt_gmail_relay",
            "ingress_snapshot_unknown",
            "current_receipt_missing",
            "current_receipt_invalid",
            "gmail_sources",
            "mailbox_export_sources",
            "sms_sources",
          ],
        ),
        section(
          ["archive_sources", "mail_extractions"],
          `${mailWindow}, coverage AS (
        SELECT s.raw_state,s.raw_sha256,e.raw_sha256 AS extracted_sha,e.status FROM sample s LEFT JOIN mail_extractions e
        ON e.raw_key=s.raw_key AND e.extractor_version='mime-v1')
        SELECT ${windowCount},COALESCE(SUM(status='complete' AND raw_state='present' AND extracted_sha=raw_sha256),0) AS current_complete,
        COALESCE(SUM(status='blocked'),0) AS blocked,
        COALESCE(SUM(status IS NULL AND raw_state='present'),0) AS pending,
        COUNT(*)-COALESCE(SUM(CASE WHEN status='blocked' OR (status IS NULL AND raw_state='present')
          OR (status='complete' AND raw_state='present' AND extracted_sha=raw_sha256) THEN 1 ELSE 0 END),0) AS unknown FROM coverage`,
          ["current_complete", "blocked", "pending", "unknown"],
        ),
        section(
          ["processing_jobs"],
          `WITH observed AS (SELECT rowid AS health_row,state FROM processing_jobs ORDER BY rowid DESC LIMIT ${HEALTH_LIMITS.rows + 1}),
        sample AS (SELECT * FROM observed ORDER BY health_row DESC LIMIT ${HEALTH_LIMITS.rows}) SELECT ${windowCount},
        COALESCE(SUM(state='pending'),0) AS pending,COALESCE(SUM(state='running'),0) AS running,
        COALESCE(SUM(state='complete'),0) AS complete,COALESCE(SUM(state='failed'),0) AS failed FROM sample`,
          ["pending", "running", "complete", "failed"],
        ),
        section(
          ["archive_scan"],
          `SELECT COUNT(*) AS records,0 AS truncated,COALESCE(MAX(pass),0) AS completed_listing_passes,
        COALESCE(MAX(revision),0) AS revision,COALESCE(MAX(cursor GLOB 'ingest/*' OR cursor GLOB 'sms/*'),0) AS listing_in_progress FROM archive_scan WHERE id=1 HAVING COUNT(*)=1`,
          ["completed_listing_passes", "revision", "listing_in_progress"],
          1,
        ),
        forwardFailures(),
        // Counts follow collapsed reads: only a current-version row whose SHA-256 is the
        // catalog's, on a present original, groups (docs/copy-grouping.md#reads). A group
        // is shared when a second such original exists; each group in the window is
        // searched once, and the search stops at that second original.
        section(
          ["archive_sources", "mail_identity"],
          `${mailWindow}, identity AS (SELECT s.raw_key,s.raw_state,i.status,i.group_id,i.message_id_conflict,
        s.raw_state='present' AND i.raw_sha256=s.raw_sha256 AS for_original,
        i.raw_key IS NULL AND s.raw_state='present' AND s.raw_sha256 IS NOT NULL AS queued FROM sample s
        LEFT JOIN mail_identity i ON i.raw_key=s.raw_key AND ${CURRENT_IDENTITY_SQL}),
        shared AS (SELECT g.group_id FROM (SELECT DISTINCT group_id FROM identity WHERE for_original AND status='complete') g
          WHERE (SELECT 1 FROM mail_identity i JOIN archive_sources o ON o.raw_key=i.raw_key WHERE i.group_id=g.group_id
          AND ${CURRENT_IDENTITY_SQL} AND o.raw_state='present' AND i.raw_sha256=o.raw_sha256 LIMIT 1 OFFSET 1) IS NOT NULL)
        SELECT ${windowCount},COALESCE(SUM(for_original AND status='complete'),0) AS indexed,
        COALESCE(SUM(for_original AND status='blocked'),0) AS blocked,
        COALESCE(SUM(queued),0) AS pending,COUNT(*)-COALESCE(SUM(for_original OR queued),0) AS unknown,
        COALESCE(SUM(for_original AND message_id_conflict=1),0) AS message_id_conflicts,
        COALESCE(SUM(for_original AND status='complete' AND group_id IN (SELECT group_id FROM shared)),0) AS in_multi_copy_groups
        FROM identity`,
          [
            "indexed",
            "blocked",
            "pending",
            "unknown",
            "message_id_conflicts",
            "in_multi_copy_groups",
          ],
        ),
        // Deliveries Gmail forwarded back (#161). Rows are best-effort observations; a
        // dropped copy always has one, because a copy is archived when its row fails.
        section(
          ["gmail_relay_deliveries"],
          `WITH observed AS (SELECT rowid AS health_row,outcome FROM gmail_relay_deliveries ORDER BY rowid DESC LIMIT ${HEALTH_LIMITS.rows + 1}),
        sample AS (SELECT * FROM observed ORDER BY health_row DESC LIMIT ${HEALTH_LIMITS.rows}) SELECT ${windowCount},
        COUNT(*) AS received,COALESCE(SUM(outcome='archived'),0) AS archived,
        COALESCE(SUM(outcome='archive_failed'),0) AS archive_failed,
        COALESCE(SUM(outcome='duplicate_of_live'),0) AS duplicate_of_live FROM sample`,
          ["received", "archived", "archive_failed", "duplicate_of_live"],
        ),
        // Mail state (ADR 0017): live mail and SMS nobody has decided since the start time
        // (none while it is unset), and kept items, each counted up to the catalog limit.
        section(
          ["archive_sources", "mail_states", "mail_state_start", "sms_messages"],
          `WITH start AS (SELECT start_at FROM mail_state_start WHERE id=1),
        undecided AS (SELECT received_at FROM (
          SELECT s.received_at FROM archive_sources s WHERE s.source_kind='email_routing'
            AND COALESCE(s.received_at,'')>=(SELECT start_at FROM start)
            AND NOT EXISTS(SELECT 1 FROM mail_states m WHERE m.raw_key=s.raw_key)
          UNION ALL SELECT t.received_at FROM sms_messages t WHERE t.received_at>=(SELECT start_at FROM start)
            AND NOT EXISTS(SELECT 1 FROM mail_states m WHERE m.raw_key=t.raw_key))
          ORDER BY received_at LIMIT ${HEALTH_LIMITS.rows + 1}),
        kept AS (SELECT changed_at FROM mail_states WHERE state='kept' ORDER BY changed_at LIMIT ${HEALTH_LIMITS.rows + 1}),
        sizes AS (SELECT (SELECT COUNT(*) FROM undecided) AS undecided,(SELECT COUNT(*) FROM kept) AS kept)
        SELECT MIN(undecided,${HEALTH_LIMITS.rows})+MIN(kept,${HEALTH_LIMITS.rows}) AS records,
        undecided>${HEALTH_LIMITS.rows} OR kept>${HEALTH_LIMITS.rows} AS truncated,
        (SELECT COUNT(*) FROM start) AS start_set,MIN(undecided,${HEALTH_LIMITS.rows}) AS new,
        (SELECT COUNT(*) FROM (SELECT 1 FROM undecided WHERE received_at<? LIMIT ${HEALTH_LIMITS.rows})) AS new_over_1_day,
        MIN(kept,${HEALTH_LIMITS.rows}) AS kept,
        (SELECT COUNT(*) FROM (SELECT 1 FROM kept WHERE changed_at<? LIMIT ${HEALTH_LIMITS.rows})) AS kept_over_7_days
        FROM sizes`,
          ["start_set", "new", "new_over_1_day", "kept", "kept_over_7_days"],
          2 * HEALTH_LIMITS.rows,
          [new Date(now - HEALTH_LIMITS.undecidedMs).toISOString(), now - HEALTH_LIMITS.keptMs],
          "state_rows",
        ),
        listItems(),
      ]);
    const sections = {
      catalog,
      mime,
      processing,
      archive_scan: scan,
      forward_failures: failures,
      copy_grouping: copies,
      gmail_relay: relay,
      mail_state: state,
      mail_list: list,
    };
    const partial = Object.values(sections).some(
      (value) => value.status === "unknown" || value.window.truncated,
    );
    return {
      observed_at: new Date(now).toISOString(),
      status: partial ? "partial_observations" : "observations_available",
      archive_completeness: "unknown",
      sections,
      coverage: {
        source: "bounded_d1_catalog_and_retained_receipt_observations",
        r2_live_objects_verified: false,
        unseen_ingress_count: null,
        mailbox_total: null,
        zero_failures_proves_complete: false,
        sections_are_transactionally_consistent: false,
        max_queries: 12,
        deadline_ms: HEALTH_LIMITS.deadlineMs,
        caveat:
          "Uncataloged objects and events without surviving catalog/receipt evidence are not counted. Counts describe bounded catalog windows, not a complete archive or a live R2 audit.",
      },
    };
  } finally {
    deadline.dispose();
  }
}
