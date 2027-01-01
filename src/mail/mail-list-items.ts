// The inbox list's own table, `mail_list_items` (#769, docs/archive-catalog.md, "The list
// table"): what the list shows of each live mail, and the outcome and state of each SMS.
//
// The values are computed here alone, from the tables that own them. Triggers mark an item
// as out of date whenever one of those tables changes, whoever wrote; this file brings
// marked items up to date. It therefore needs no call from a writer.
import * as v from "valibot";
import { webFields, WEB_COLUMNS, WEB_JOINS, type WebRow } from "./mail-list-rows.ts";
import { mailOutcome } from "./mail-outcome.ts";
import { routingRecord } from "./mail-routing.ts";
import { MAIL_COLUMNS, MAIL_JOINS, mailMetadata } from "./mail-rows.ts";
import { safeErrorSummary } from "../shared/error-summary.ts";

/**
 * The version of the values below. Raise it with every change to what an item holds,
 * also one in a function or an SQL condition this file uses, such as `mailOutcome` or the
 * S/MIME results that hide a signature: the scheduled pass then computes every item again.
 */
export const LIST_PROJECTION_VERSION = 1;

/** Items brought up to date by one read of the tables that own their values. */
const REFRESH_ITEMS = 50;
/** UTF-8 bytes of computed items written by one statement: D1 binds at most 2 MB. */
const WRITE_BYTES = 1_000_000;
/** Reads of one scheduled pass: a rebuild of the whole table takes a few passes. */
const REPAIR_ROUNDS = 20;

interface ListEnvironment {
  MAIL_CATALOG: Pick<D1Database, "prepare">;
}

/**
 * Live mail whose original is present, has neither a `mail_extractions` row (complete or
 * blocked) nor complete header identity yet, and has no terminal failed `mime-v1` job.
 * Hidden from the main web list while extraction is in progress and surfaced via
 * `processingCount` instead (https://github.com/risu729/fumi/issues/803).
 */
export const UNEXTRACTED_LIVE_MAIL_SQL =
  "s.raw_state='present' AND e.raw_key IS NULL AND hi.raw_key IS NULL" +
  " AND NOT EXISTS (SELECT 1 FROM processing_jobs pj WHERE pj.raw_key=s.raw_key AND pj.pipeline_version='mime-v1' AND pj.state='failed')";

// Extraction metadata is JSON built from the mail's headers: every field is checked
// before it reaches a screen.
const text = v.fallback(v.nullable(v.string()), null);
// The header fields of the identity row (ADR 0007) carry an address without a name.
const address = v.fallback(
  v.nullable(v.object({ name: v.optional(text, null), address: text })),
  null,
);
const listedMetadata = v.fallback(
  v.object({ subject: text, from: address, to: v.fallback(v.array(address), []) }),
  { subject: null, from: null, to: [] },
);

/** The columns of an item that are computed, as its row holds them. */
export interface ListItemValues {
  raw_state: string;
  raw_sha256: string | null;
  received_at: string | null;
  extracting: 0 | 1;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  to_address: string | null;
  to_others: number | null;
  envelope_from: string | null;
  preview: string | null;
  file_count: number;
  code_value: string | null;
  code_display: string | null;
  code_expires_at: number | null;
  code_lifetime_stated: number | null;
  outcome: string | null;
  outcome_by: string | null;
  outcome_rule: string | null;
  outcome_category: string | null;
  outcome_owner: string | null;
  outcome_reason: string | null;
  spam: 0 | 1;
  stored_state: string | null;
  note: string | null;
  logo_sha256: string | null;
}

/** The names of those columns, each once: a missing or unknown one does not compile. */
const VALUE_COLUMNS = Object.keys({
  raw_state: 1,
  raw_sha256: 1,
  received_at: 1,
  extracting: 1,
  subject: 1,
  from_name: 1,
  from_address: 1,
  to_address: 1,
  to_others: 1,
  envelope_from: 1,
  preview: 1,
  file_count: 1,
  code_value: 1,
  code_display: 1,
  code_expires_at: 1,
  code_lifetime_stated: 1,
  outcome: 1,
  outcome_by: 1,
  outcome_rule: 1,
  outcome_category: 1,
  outcome_owner: 1,
  outcome_reason: 1,
  spam: 1,
  stored_state: 1,
  note: 1,
  logo_sha256: 1,
} satisfies Record<keyof ListItemValues, 1>) as (keyof ListItemValues)[];

type SourceRow = WebRow & {
  item_revision: number;
  source_state: string;
  source_sha256: string | null;
  extracting: 0 | 1;
  stored_state: string | null;
  stored_note: string | null;
};

/** Reads what the items `i` of the subquery are computed from, in one snapshot. */
const sourceSql = (items: string) =>
  `SELECT ${MAIL_COLUMNS},${WEB_COLUMNS},i.revision AS item_revision,
     s.raw_state AS source_state,s.raw_sha256 AS source_sha256,
     CASE WHEN s.source_kind='email_routing' AND ${UNEXTRACTED_LIVE_MAIL_SQL} THEN 1 ELSE 0 END AS extracting,
     st.state AS stored_state,st.note AS stored_note
   FROM (${items}) i JOIN archive_sources s ON s.raw_key=i.raw_key ${MAIL_JOINS} ${WEB_JOINS}
   LEFT JOIN mail_states st ON st.raw_key=s.raw_key`;

/** A lone surrogate, which SQLite would not give back as it was. */
const wellFormed = (value: string | null) => value?.toWellFormed() ?? null;

function valuesOf(row: SourceRow): ListItemValues {
  const metadata = v.parse(listedMetadata, mailMetadata(row).metadata);
  const to = metadata.to.flatMap((entry) => (entry?.address ? [entry.address] : []));
  const record = routingRecord(row);
  const outcome = record && mailOutcome(record);
  return {
    raw_state: row.source_state,
    raw_sha256: row.source_sha256,
    received_at: row.received_at,
    extracting: row.extracting,
    subject: wellFormed(metadata.subject),
    from_name: wellFormed(metadata.from?.name ?? null),
    from_address: wellFormed(metadata.from?.address ?? null),
    to_address: wellFormed(to[0] ?? null),
    to_others: to.length === 0 ? null : to.length - 1,
    envelope_from: wellFormed(row.envelope_from),
    preview: row.list_preview,
    file_count: webFields(row).files,
    code_value: row.list_code_value,
    code_display: row.list_code_display,
    code_expires_at: row.list_code_expires_at,
    code_lifetime_stated: row.list_code_lifetime_stated,
    outcome: outcome?.result ?? null,
    outcome_by: outcome?.by ?? null,
    outcome_rule: outcome?.rule ?? null,
    outcome_category: outcome?.category ?? null,
    outcome_owner: outcome?.owner ?? null,
    outcome_reason: outcome?.reason ?? null,
    // The decision's own flag, also where the record says no outcome.
    spam: row.job_spam === 1 ? 1 : 0,
    stored_state: row.stored_state,
    note: row.stored_note,
    logo_sha256: row.list_logo,
  };
}

/** One bad row must not keep the others out of date: it is logged and left marked. */
function computed(row: SourceRow): ListItemValues | null {
  try {
    return valuesOf(row);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "mail_list_item",
        status: "not_computed",
        id: row.external_id,
        ...safeErrorSummary(error),
      }),
    );
    return null;
  }
}

/** The items as JSON arrays of at most `WRITE_BYTES`; one item is far smaller. */
function batches(items: object[]): string[] {
  const made: string[] = [];
  let batch: string[] = [];
  let bytes = 0;
  for (const item of items) {
    const json = JSON.stringify(item);
    const size = new TextEncoder().encode(json).byteLength + 1;
    if (batch.length > 0 && bytes + size > WRITE_BYTES) {
      made.push(`[${batch.join(",")}]`);
      batch = [];
      bytes = 0;
    }
    batch.push(json);
    bytes += size;
  }
  if (batch.length > 0) made.push(`[${batch.join(",")}]`);
  return made;
}

/**
 * Brings up to `REFRESH_ITEMS` marked items up to date, the newest first. An item that
 * changed since its values were read keeps its mark: its revision moved on.
 */
async function refreshOnce(env: ListEnvironment, skip: ReadonlySet<string>) {
  const { results } = await env.MAIL_CATALOG.prepare(
    sourceSql(`SELECT raw_key,revision FROM mail_list_items
      WHERE projection_version<? AND raw_key NOT IN (SELECT value FROM json_each(?))
      ORDER BY COALESCE(received_at,'') DESC LIMIT ?`),
  )
    .bind(LIST_PROJECTION_VERSION, JSON.stringify([...skip]), REFRESH_ITEMS)
    .all<SourceRow>();
  const failed: string[] = [];
  const items = results.flatMap((row) => {
    const values = computed(row);
    if (values) return [{ raw_key: row.raw_key, revision: row.item_revision, ...values }];
    failed.push(row.raw_key);
    return [];
  });
  for (const batch of batches(items))
    // oxlint-disable-next-line no-await-in-loop -- One statement, but for very long headers.
    await env.MAIL_CATALOG.prepare(
      `UPDATE mail_list_items SET projection_version=?1,
         ${VALUE_COLUMNS.map((column) => `${column}=item.value->>'${column}'`).join(",")}
       FROM json_each(?2) item
       WHERE mail_list_items.raw_key=item.value->>'raw_key'
         AND mail_list_items.revision=item.value->>'revision'`,
    )
      .bind(LIST_PROJECTION_VERSION, batch)
      .run();
  return { read: results.length, refreshed: items.length, failed };
}

/** The scheduled pass: brings every marked item up to date, a bounded number at a time. */
export async function repairMailListItems(env: ListEnvironment, rounds = REPAIR_ROUNDS) {
  const failed = new Set<string>();
  let refreshed = 0;
  for (let round = 0; round < rounds; round++) {
    // oxlint-disable-next-line no-await-in-loop -- Each round reads what the last one left.
    const result = await refreshOnce(env, failed);
    refreshed += result.refreshed;
    for (const key of result.failed) failed.add(key);
    if (result.read < REFRESH_ITEMS) break;
  }
  return { refreshed, failed: failed.size };
}

/**
 * Compares the newest up-to-date items with their values computed again, for
 * `get_mail_health` and the tests. An item that changed between the two reads is left out.
 * `bounded` runs each read, under the caller's deadline.
 */
export async function compareMailListItems(
  env: ListEnvironment,
  limit: number,
  bounded: <T>(read: () => Promise<T>) => Promise<T> = (read) => read(),
) {
  const newest = `SELECT raw_key,revision FROM mail_list_items WHERE projection_version>=?
    ORDER BY COALESCE(received_at,'') DESC,raw_key LIMIT ?`;
  const stored = await bounded(() =>
    env.MAIL_CATALOG.prepare(
      `SELECT raw_key,revision,${VALUE_COLUMNS.join(",")} FROM mail_list_items
       WHERE raw_key IN (SELECT raw_key FROM (${newest}))`,
    )
      .bind(LIST_PROJECTION_VERSION, limit)
      .all<ListItemValues & { raw_key: string; revision: number }>(),
  );
  const { results } = await bounded(() =>
    env.MAIL_CATALOG.prepare(sourceSql(newest))
      .bind(LIST_PROJECTION_VERSION, limit)
      .all<SourceRow>(),
  );
  const rows = new Map(results.map((row) => [row.raw_key, row]));
  let compared = 0;
  const different: { raw_key: string; columns: string[] }[] = [];
  for (const item of stored.results) {
    const row = rows.get(item.raw_key);
    if (row?.item_revision !== item.revision) continue;
    compared++;
    const values = valuesOf(row);
    const columns = VALUE_COLUMNS.filter((column) => values[column] !== item[column]);
    if (columns.length > 0) different.push({ raw_key: item.raw_key, columns });
  }
  return { compared, different };
}
