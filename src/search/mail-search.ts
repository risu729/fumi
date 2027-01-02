// The metadata search over archived mail, fumi-sent mail and, over MCP, SMS.
import { SEARCH_LIMITS } from "./search-limits.ts";
import * as v from "valibot";
import {
  collapsedSql,
  MAIL_JOINS,
  type MailRow,
  mailSummary,
  NEWEST_FIRST,
  requireRead,
} from "../mail/mail-rows.ts";
import { freshMailListItems } from "../mail/mail-list-items.ts";
import {
  archiveFilterSql,
  onlySms,
  parseSearchFilters,
  type SearchFilter,
  sentFilterSql,
  smsCanMatch,
} from "./query-parser.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import {
  inboundMessageId,
  MAIL_SOURCE_SQL,
  type MailReadEnvironment,
  SENT_STATES,
  SENT_STATES_SQL,
  SENT_TIME_SQL,
} from "../shared/mail-record.ts";
import { PAGE_LIMITS, decodePageToken, encodePageToken } from "../shared/page-token.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import type { SearchState } from "../shared/search-values.ts";
import { SMS_COLUMNS, type SmsRow, smsSummary } from "../sms/sms-read.ts";

export interface SearchArgs {
  archive_source?: "all" | "gmail" | "email_routing" | "mailbox_export" | undefined;
  query?: string | undefined;
  max_results?: number | undefined;
  next_page_token?: string | undefined;
  label_ids?: string[] | null | undefined;
  expand_copies?: boolean | undefined;
}

const rowid = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const cursorSchema = v.strictObject({
  /** 2 since fumi-sent mail joined the search; earlier tokens are rejected. A search with
   * SMS and one without differ in `query`. */
  version: v.literal(2),
  snapshot: rowid,
  /** mail_identity rowid snapshot; copy groups are fixed for the whole traversal. */
  groups: rowid,
  /** The largest outbound_operations rowid when the search started. */
  sent: rowid,
  /** Order key of the last result: its time as an ISO string ('' for none) and public ID. */
  beforeTime: v.string(),
  beforeId: v.pipe(v.string(), v.regex(/^(?:mail|sent|sms)_/)),
  query: v.string(),
});
type Cursor = v.InferOutput<typeof cursorSchema>;

function decodeCursor(token: string): Cursor {
  const cursor = decodePageToken(token, cursorSchema);
  if (!cursor) throw new MailReadError("invalid_page_token");
  return cursor;
}

/**
 * The largest created_at whose ISO time can sort at or before a token time. ISO times of
 * created_at grow with it, so a time toISOString() writes maps to its millisecond, and ''
 * (an archive row without a time) sorts after every send. Any other string gets no bound.
 */
function sentTimeBound(time: string) {
  if (time === "") return -1;
  const milliseconds = Date.parse(time);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === time
    ? milliseconds
    : Number.MAX_SAFE_INTEGER;
}

interface SentRow {
  operation_id: string;
  state: string;
  created_at: number;
  sort_time: string;
  from_address: string;
  subject: string | null;
  recipients_json: string;
}

function sentSummary(row: SentRow, collapsed: boolean) {
  const id = `sent_${row.operation_id}`;
  const recipients = JSON.parse(row.recipients_json) as [string, string][];
  return {
    id,
    thread_id: id,
    label_ids: ["SENT"],
    state: row.state === "submitting" ? "unknown" : row.state,
    operation_id: row.operation_id,
    created_at: row.created_at,
    metadata: {
      subject: row.subject,
      from_address: row.from_address,
      to: recipients.filter(([kind]) => kind === "to").map(([, address]) => address),
      cc: recipients.filter(([kind]) => kind === "cc").map(([, address]) => address),
    },
    // A sent record is never grouped with archived copies (ADR 0004 groups originals).
    ...(collapsed ? { group_id: null, copies: 1 } : {}),
  };
}

async function searchSentMail(
  env: MailReadEnvironment,
  filters: { clauses: string[]; values: (string | number)[] },
  snapshot: number,
  cursor: Cursor | null,
  limit: number,
) {
  const clauses = ["o.rowid<=?", SENT_STATES_SQL, ...filters.clauses];
  const values: (string | number)[] = [snapshot, ...filters.values];
  if (cursor) {
    // The bound lets the index start at the token's position instead of scanning every
    // newer send; the ISO comparison keeps the exact merged order.
    clauses.push(
      `o.created_at<=? AND (${SENT_TIME_SQL}<? OR (${SENT_TIME_SQL}=? AND 'sent_'||o.operation_id<?))`,
    );
    values.push(
      sentTimeBound(cursor.beforeTime),
      cursor.beforeTime,
      cursor.beforeTime,
      cursor.beforeId,
    );
  }
  const [page, unavailable] = await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      `SELECT o.operation_id,o.state,o.created_at,${SENT_TIME_SQL} AS sort_time,o.from_address,o.subject,
       (SELECT json_group_array(json_array(r.kind,r.address)) FROM outbound_recipients r
         WHERE r.operation_id=o.operation_id AND r.kind IN ('to','cc')) AS recipients_json
       FROM outbound_operations o WHERE ${clauses.join(" AND ")}
       ORDER BY o.created_at DESC,o.operation_id DESC LIMIT ?`,
    ).bind(...values, limit + 1),
    env.MAIL_CATALOG.prepare(
      `SELECT COUNT(*) AS count FROM outbound_operations o
       WHERE o.rowid<=? AND ${SENT_STATES_SQL}
       AND (o.attachment_count IS NULL OR o.attachment_count<0)`,
    ).bind(snapshot),
  ]);
  return {
    rows: page!.results as SentRow[],
    unavailable: (unavailable!.results[0] as { count: number }).count,
  };
}

/**
 * SMS after the cursor, newest first, through the order index of their source kind. The
 * filters are those of the archive: they read the phone's fields where a mail has headers.
 */
async function searchSmsRows(
  env: MailReadEnvironment,
  page: {
    /** Bounds of the order key, as the archive walk has them, without a source kind. */
    range: string[];
    rangeValues: string[];
    filters: { clauses: string[]; values: (string | number)[] };
    snapshot: number;
    cursor: Cursor | null;
    limit: number;
  },
) {
  const clauses = ["s.source_kind='sms'", ...page.range, "s.rowid<=?", ...page.filters.clauses];
  const values = [...page.rangeValues, page.snapshot, ...page.filters.values];
  if (page.cursor) {
    clauses.push(
      "(COALESCE(s.received_at,'') < ? OR (COALESCE(s.received_at,'') = ? AND 'sms_'||s.external_id < ?))",
    );
    values.push(page.cursor.beforeTime, page.cursor.beforeTime, page.cursor.beforeId);
  }
  return (
    await env.MAIL_CATALOG.prepare(
      `SELECT ${SMS_COLUMNS} FROM archive_sources s INDEXED BY archive_sources_search_kind_order
       JOIN sms_messages sm ON sm.raw_key=s.raw_key
       LEFT JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.extractor_version='mime-v1'
       WHERE ${clauses.join(" AND ")} ORDER BY ${NEWEST_FIRST} LIMIT ?`,
    )
      .bind(...values, page.limit + 1)
      .all<SmsRow>()
  ).results;
}

const WALK_LIMITS = {
  /** Walk sizes as multiples of limit + 1. Past the last, one statement collapses everything.
   * Choice: copies of one mail are few, so the first mostly fills a page. */
  windows: [4, 32],
} as const;

interface ArchivePage {
  /** The index the walk follows: the page order, or the page order within one source kind. */
  index: "archive_sources_search_order" | "archive_sources_search_kind_order";
  /** Filters over `s`, `e` and `g`, and their values starting with the archive snapshot. */
  where: string;
  values: (string | number)[];
  /** The walk's source kind and the bounds of the order key that the filters and the
   * cursor imply. */
  range: string[];
  rangeValues: string[];
  /** The cursor condition and its values; empty on the first page. */
  after: string;
  afterValues: string[];
  groups: number;
  expand: boolean;
  limit: number;
  /** Collapse the matching originals at once, without a walk: for filters that select
   * few rows through their own index (a Message-ID, kept mail). */
  direct?: boolean;
}

interface WalkedRow {
  time: string;
  external_id: string;
  raw_key: string;
  group_id: string | null;
}

/**
 * The archive rows of one search page: the first limit + 1 representatives (with expand,
 * originals) after the cursor, newest first, as collapsedSql returns them over every
 * matching original. Collapsing all of them reads the whole archive on every page, so
 * this walks a window of matching originals newest first from the cursor through
 * archive_sources_search_order (with an archive_source, archive_sources_search_kind_order
 * within that kind), then collapses only the walked originals and every
 * original that shares an identity group_id with one, and keeps results no older than
 * the last walked original.
 *
 * The result is the same. A representative after the cursor is itself a matching
 * original, so each one at or above the last walked original was walked. A copy group
 * with a walked member is complete in the collapse: it is either that original alone or
 * the group_id of its identity row, and the group_id lookup ignores version, status and
 * snapshot, so it finds a superset of the members. Its representative and `copies` are
 * therefore the same as over the whole archive. A walk that did not fill its window
 * reached every matching original after the cursor, so no lower bound applies. When a
 * full window yields too few results, a larger one runs.
 */
async function archivePage(env: MailReadEnvironment, page: ArchivePage): Promise<MailRow[]> {
  const collapse = async (walked: WalkedRow[] | null, last: WalkedRow | null) =>
    (
      await env.MAIL_CATALOG.prepare(
        collapsedSql(
          walked
            ? `${page.where} AND s.raw_key IN (SELECT value FROM json_each(?)
    UNION SELECT raw_key FROM mail_identity WHERE group_id IN (SELECT value FROM json_each(?)))`
            : page.where,
          NEWEST_FIRST,
          page.expand,
          {
            after: [
              page.after,
              last
                ? "(COALESCE(s.received_at,'') > ? OR (COALESCE(s.received_at,'') = ? AND s.external_id >= ?))"
                : "",
            ]
              .filter(Boolean)
              .join(" AND "),
          },
        ),
      )
        .bind(
          page.groups,
          ...page.values,
          ...(walked
            ? [
                JSON.stringify(walked.map((row) => row.raw_key)),
                JSON.stringify([
                  ...new Set(
                    walked.flatMap((row) => (row.group_id === null ? [] : [row.group_id])),
                  ),
                ]),
              ]
            : []),
          ...page.afterValues,
          ...(last ? [last.time, last.time, last.external_id] : []),
          page.limit + 1,
        )
        .all<MailRow>()
    ).results;
  const walk = async (window: number) =>
    (
      await env.MAIL_CATALOG.prepare(
        // Without INDEXED BY, a source_kind filter (archive_source, label_ids, in:inbox)
        // makes SQLite read every source of that kind through the primary key and sort.
        `SELECT COALESCE(s.received_at,'') AS time,s.external_id,s.raw_key,i.group_id
         FROM archive_sources s INDEXED BY ${page.index} ${MAIL_JOINS}
         LEFT JOIN mail_identity i ON i.raw_key=s.raw_key
         WHERE ${[page.where, ...page.range, ...(page.after ? [page.after] : [])].join(" AND ")}
         ORDER BY ${NEWEST_FIRST} LIMIT ?`,
      )
        .bind(...page.values, ...page.rangeValues, ...page.afterValues, window)
        .all<WalkedRow>()
    ).results;
  if (page.direct) return collapse(null, null);
  for (const factor of WALK_LIMITS.windows) {
    const window = factor * (page.limit + 1);
    // oxlint-disable-next-line no-await-in-loop -- A larger walk runs only when the last fell short.
    const walked = await walk(window);
    if (!walked.length) return [];
    const last = walked.length === window ? walked.at(-1)! : null;
    // oxlint-disable-next-line no-await-in-loop -- See the walk above.
    const rows = await collapse(walked, last);
    if (!last || rows.length > page.limit) return rows;
  }
  return collapse(null, null);
}

/** Descending by time, then by public ID; the SQL order of each source agrees with it. */
function newerFirst(a: { time: string; id: string }, b: { time: string; id: string }) {
  if (a.time !== b.time) return a.time < b.time ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** How a page walks the order of time: the source kind that alone can match, the bounds of the
 * order key, and whether an index finds the few matches without a walk. */
function pageOrder(filters: SearchFilter[], source: string, cursor: Cursor | null) {
  // Bounds of the page order that the filters and the cursor imply, so the walk starts
  // and stops in the index: received_at >= v (or < v) implies the same of the order key.
  const range: string[] = [];
  const rangeValues: string[] = [];
  for (const filter of filters)
    if (filter.kind === "date") {
      range.push(`COALESCE(s.received_at,'') ${filter.operator === "after" ? ">=" : "<"} ?`);
      rangeValues.push(filter.value);
    }
  if (cursor) {
    range.push("COALESCE(s.received_at,'')<=?");
    rangeValues.push(cursor.beforeTime);
  }
  // An archive_source walks the order within its kind, so a search of live captures
  // never reads the Gmail copies around and below them. is: and (-)outcome: select live mail
  // only, so they walk the live captures too, and is:new only those since the start time.
  // A range or index for one state cannot constrain a union with another state.
  const states = filters.flatMap((filter) => (filter.kind === "state" ? [filter.values] : []));
  const requiresState = (state: SearchState) =>
    states.some((group) => group.length === 1 && group[0] === state);
  const liveOnly =
    states.length > 0 ||
    filters.some((filter) => filter.kind === "outcome" || (filter.kind === "spam" && filter.value));
  const walkKind = source !== "all" ? source : liveOnly ? "email_routing" : null;
  if (requiresState("new"))
    range.push("COALESCE(s.received_at,'')>=(SELECT start_at FROM mail_state_start WHERE id=1)");
  // A Message-ID, a link that waits or kept mail matches a few originals found through
  // their own indexes; a walk of the page order would read every original before them.
  const direct =
    filters.some((filter) => filter.kind === "message_id" || filter.kind === "pending_download") ||
    requiresState("kept");
  return { walkKind, range, rangeValues, direct };
}

/** One page of archived and sent mail, and with `withSms` of SMS, in one order of time. */
async function searchPage(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: SearchArgs,
  withSms: boolean,
) {
  requireRead(principal);
  const source = args.archive_source ?? "all";
  if (!["all", "gmail", "email_routing", "mailbox_export"].includes(source))
    throw new MailReadError("unsupported_archive_source");
  const labels = [...new Set(args.label_ids ?? [])].sort();
  if (
    labels.length > SEARCH_LIMITS.labels ||
    labels.some((label) => !/^[A-Za-z0-9_-]{1,128}$/.test(label))
  )
    throw new MailReadError("unsupported_label");
  const query = args.query ?? "";
  const filters = parseSearchFilters(query, true);
  const smsOnly = onlySms(filters);
  // A caller that cannot show SMS has nothing to answer.
  if (smsOnly && !withSms) throw new MailReadError("unsupported_query");
  const parsed = archiveFilterSql(filters);
  // fumi-sent mail is not an archive source, so naming archive sources leaves it out;
  // its only label is SENT.
  const sentFilters =
    args.archive_source === undefined && labels.every((label) => label === "SENT")
      ? sentFilterSql(filters)
      : null;
  // An SMS has no label, and naming archive sources asks for archived mail.
  const smsFilters =
    withSms && args.archive_source === undefined && !labels.length && smsCanMatch(filters)
      ? archiveFilterSql(filters, true)
      : null;
  const limit = args.max_results ?? PAGE_LIMITS.defaultRows;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMITS.rows)
    throw new MailReadError("invalid_limit");
  const cursor = args.next_page_token ? decodeCursor(args.next_page_token) : null;
  const expand = args.expand_copies ?? false;
  const binding = JSON.stringify([
    query,
    args.archive_source ?? null,
    labels,
    expand,
    ...(withSms ? ["sms"] : []),
  ]);
  if (cursor && cursor.query !== binding) throw new MailReadError("page_query_mismatch");
  if (parsed.items) await freshMailListItems(env);
  const snapshots =
    cursor ??
    (await env.MAIL_CATALOG.prepare(
      `SELECT (SELECT COALESCE(MAX(rowid),0) FROM archive_sources) AS snapshot,
       (SELECT COALESCE(MAX(rowid),0) FROM mail_identity) AS groups,
       (SELECT COALESCE(MAX(rowid),0) FROM outbound_operations) AS sent`,
    ).first<{ snapshot: number; groups: number; sent: number }>())!;
  // The unary `+` on source_kind here and in archiveFilterSql keeps SQLite from reading
  // every source of the kind through the primary key instead of the page's own originals.
  const clauses = ["s.rowid<=?", MAIL_SOURCE_SQL, ...parsed.clauses];
  const values: (string | number)[] = [snapshots.snapshot, ...parsed.values];
  if (source !== "all") {
    clauses.push("+s.source_kind=?");
    values.push(source);
  }
  for (const label of labels) {
    clauses.push(
      "((+s.source_kind='email_routing' AND ?='INBOX') OR (+s.source_kind='gmail' AND EXISTS(SELECT 1 FROM json_each(COALESCE(g.label_ids_json,'[]')) WHERE value=?)))",
    );
    values.push(label, label);
  }
  const { walkKind, range, rangeValues, direct } = pageOrder(filters, source, cursor);
  const [archived, sent, sms] = await Promise.all([
    smsOnly
      ? []
      : archivePage(env, {
          index:
            walkKind === null
              ? "archive_sources_search_order"
              : "archive_sources_search_kind_order",
          direct,
          where: clauses.join(" AND "),
          values,
          range: [...(walkKind === null ? [] : ["s.source_kind=?"]), ...range],
          rangeValues: [...(walkKind === null ? [] : [walkKind]), ...rangeValues],
          // The cursor follows representatives, so it applies after the copies collapse.
          after: cursor
            ? "(COALESCE(s.received_at,'') < ? OR (COALESCE(s.received_at,'') = ? AND 'mail_'||s.external_id < ?))"
            : "",
          afterValues: cursor ? [cursor.beforeTime, cursor.beforeTime, cursor.beforeId] : [],
          groups: snapshots.groups,
          expand,
          limit,
        }),
    sentFilters ? searchSentMail(env, sentFilters, snapshots.sent, cursor, limit) : null,
    smsFilters
      ? searchSmsRows(env, {
          range,
          rangeValues,
          filters: smsFilters,
          snapshot: snapshots.snapshot,
          cursor,
          limit,
        })
      : null,
  ]);
  // Each source returns at most limit + 1 rows after the cursor in the same order, so
  // the first limit rows of their merge are the page and the next row proves more.
  const merged = [
    ...archived.map((row) => ({
      time: row.received_at ?? "",
      id: inboundMessageId(row.external_id),
      archived: row,
    })),
    ...(sent?.rows ?? []).map((row) => ({
      time: row.sort_time,
      id: `sent_${row.operation_id}`,
      sent: row,
    })),
    ...(sms ?? []).map((row) => ({ time: row.received_at, id: row.sms_id, sms: row })),
  ].sort(newerFirst);
  const page = merged.slice(0, limit);
  const last = page.at(-1);
  return {
    page,
    expand,
    next_page_token:
      merged.length > limit && last
        ? encodePageToken({
            version: 2,
            snapshot: snapshots.snapshot,
            groups: snapshots.groups,
            sent: snapshots.sent,
            beforeTime: last.time,
            beforeId: last.id,
            query: binding,
          } satisfies Cursor)
        : null,
    coverage: {
      source: "archive_catalog",
      archive_source: source,
      label_ids: labels,
      searches: "extracted_metadata_only",
      incomplete_extractions_visible: true,
      copies: expand ? "every_original" : "one_representative_per_copy_group",
      sent_operations: sent
        ? {
            searched: true,
            states: SENT_STATES,
            metadata_unavailable: sent.unavailable,
          }
        : { searched: false },
      ...(withSms ? { sms_searched: sms !== null } : {}),
    },
    supported_query_operators: [
      "from:",
      "to:",
      "subject:",
      "after:",
      "before:",
      "has:attachment",
      "has:pending_download",
      ...(withSms ? ["channel:mail", "channel:sms"] : []),
      "in:inbox",
      "in:sent",
      "is:new",
      "is:kept",
      "is:todo",
      "is:done",
      "is:unmarked",
      "is:spam",
      "-is:spam",
      "outcome:",
      "-outcome:",
      "rfc822msgid:",
    ],
  };
}

/** Mail alone, for the web client. */
export async function searchMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: SearchArgs,
) {
  const { page, expand, ...rest } = await searchPage(env, principal, args, false);
  return {
    emails: page.flatMap(
      (entry): (ReturnType<typeof mailSummary> | ReturnType<typeof sentSummary>)[] =>
        "archived" in entry
          ? [mailSummary(entry.archived)]
          : "sent" in entry
            ? [sentSummary(entry.sent, !expand)]
            : [],
    ),
    ...rest,
  };
}

/** Mail and SMS, for the search_messages tool. */
export async function searchMessages(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: SearchArgs,
) {
  const { page, expand, ...rest } = await searchPage(env, principal, args, true);
  return {
    messages: page.map((entry) =>
      "archived" in entry
        ? mailSummary(entry.archived)
        : "sent" in entry
          ? sentSummary(entry.sent, !expand)
          : smsSummary(entry.sms),
    ),
    ...rest,
  };
}
