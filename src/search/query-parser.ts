// The query language of the search tools and the web list, and the SQL its filters become.
import { SEARCH_LIMITS } from "./search-limits.ts";
import { IDENTITY_VERSION } from "../catalog/mail-identity.ts";
import { HEADER_MESSAGE_ID } from "../mail/mail-rows.ts";
import { itemStateSql } from "../mail/mail-state-sql.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { CURRENT_EXTRACTION_SQL } from "../shared/mail-record.ts";
import {
  type SearchOutcome,
  searchOutcomes,
  type SearchState,
  searchStates,
} from "../shared/search-values.ts";

const PARAMETER_LIMITS = {
  /** Platform: D1 binds at most 100 parameters per statement. */
  statement: 100,
  /**
   * The most parameters a caller binds besides the parsed filters.
   * From: search_messages binds at most 32 in its archive collapse (two snapshots, archive
   * source, 20 for labels, two key lists, three for the cursor, three for the walk's last row,
   * limit), 28 in its archive walk (snapshot, archive source twice, 20 for labels, four for the
   * cursor, limit), 6 in its sent statement (snapshot, four for the cursor, limit) and as many
   * in its SMS statement, and search_mail_content 3 (phrase, cursor, limit). One more keeps
   * `filters` at 33.
   */
  caller: 33,
} as const;

export const SEARCH_QUERY_LIMITS = {
  /**
   * Filters of one search.
   * From: each binds at most two values: a from:, to: or subject: value with uppercase
   * non-ASCII, in the archive and the sent statement alike, and after: or before: in the
   * archive walk, which also bounds the walk by it, and rfc822msgid: (two forms). The
   * others bind none.
   */
  filters: Math.floor((PARAMETER_LIMITS.statement - PARAMETER_LIMITS.caller) / 2),
} as const;

/**
 * Joins filters as a balanced AND tree. A flat `a AND b AND c` chain nests one level per
 * filter, and D1 rejects expression trees deeper than 100 next to the callers' own clauses.
 */
function balancedAnd(clauses: string[]): string {
  if (clauses.length === 1) return clauses[0]!;
  const middle = Math.ceil(clauses.length / 2);
  return `(${balancedAnd(clauses.slice(0, middle))} AND ${balancedAnd(clauses.slice(middle))})`;
}

export type SearchFilter =
  | { kind: "text"; field: "from" | "to" | "subject"; needles: string[] }
  /** `value` is a UTC instant as toISOString writes it. */
  | { kind: "date"; operator: "after" | "before"; value: string }
  | { kind: "attachment" }
  /** `has:pending_download`: a link fumi chose to download but could not. */
  | { kind: "pending_download" }
  | { kind: "channel"; channel: "mail" | "sms" }
  | { kind: "mailbox"; label: "INBOX" | "SENT" }
  | { kind: "state"; values: readonly SearchState[] }
  | { kind: "outcome"; values: readonly SearchOutcome[]; negated: boolean }
  /** `is:spam` (true) and `-is:spam` (false): the decision's spam flag (ADR 0021). */
  | { kind: "spam"; value: boolean }
  | { kind: "message_id"; ids: string[] };

const MAILBOXES: Record<string, "INBOX" | "SENT"> = { inbox: "INBOX", sent: "SENT" };

/** A day (its start, UTC), or a time with its offset, such as 2027-01-02T09:30+09:00. */
function searchInstant(value: string) {
  const day = value.slice(0, 10);
  const match =
    /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.test(
      value,
    );
  const start = Date.parse(day);
  const at = Date.parse(value);
  if (
    !match ||
    !Number.isFinite(start) ||
    !Number.isFinite(at) ||
    new Date(start).toISOString().slice(0, 10) !== day
  )
    throw new MailReadError("invalid_search_date");
  const instant = new Date(at).toISOString();
  // An offset can move the time out of the four-digit years, whose strings sort by time.
  if (!/^\d{4}-/.test(instant)) throw new MailReadError("invalid_search_date");
  return instant;
}

/** `in:` is accepted only where sent mail is searched: search_messages and
 * search_mail_content. */
export function parseSearchFilters(query: string, mailbox: boolean): SearchFilter[] {
  if (query.length > SEARCH_LIMITS.queryCharacters) throw new MailReadError("query_too_long");
  const tokens = query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  if (tokens.join(" ").replaceAll(" ", "") !== query.replace(/\s/g, ""))
    throw new MailReadError("unsupported_query");
  if (tokens.length > SEARCH_QUERY_LIMITS.filters) throw new MailReadError("query_too_long");
  return tokens.map((token): SearchFilter => {
    // The negated operators: mail whose decision is not marked as spam, and live mail
    // whose routing result is not the one named. Like is:, a value may be quoted and in
    // any case.
    if (/^-is:(?:[Ss][Pp][Aa][Mm]|"[Ss][Pp][Aa][Mm]")$/.test(token))
      return { kind: "spam", value: false };
    const negated = token.startsWith("-outcome:");
    const match =
      /^(from|to|subject|after|before|has|in|is|outcome|rfc822msgid|channel):(.+)$/.exec(
        negated ? token.slice(1) : token,
      );
    if (!match) throw new MailReadError("unsupported_query");
    const [, operator, raw] = match;
    const value = raw!.replace(/^"(.*)"$/, "$1");
    if (operator === "in") {
      const label =
        mailbox && Object.hasOwn(MAILBOXES, value.toLowerCase())
          ? MAILBOXES[value.toLowerCase()]
          : undefined;
      if (!label) throw new MailReadError("unsupported_query");
      return { kind: "mailbox", label };
    }
    if (operator === "has") {
      if (value === "pending_download") return { kind: "pending_download" };
      if (value !== "attachment") throw new MailReadError("unsupported_query");
      return { kind: "attachment" };
    }
    if (operator === "channel") {
      if (value !== "mail" && value !== "sms") throw new MailReadError("unsupported_query");
      return { kind: "channel", channel: value };
    }
    if (operator === "is") {
      if (value.toLowerCase() === "spam") return { kind: "spam", value: true };
      const values = searchStates(value);
      if (!values) throw new MailReadError("unsupported_query");
      return { kind: "state", values };
    }
    if (operator === "outcome") {
      const values = searchOutcomes(value);
      if (!values) throw new MailReadError("unsupported_query");
      return { kind: "outcome", values, negated };
    }
    if (operator === "rfc822msgid") {
      // Extraction keeps the header as written, normally in angle brackets; match the
      // value as given and in brackets, as Gmail's rfc822msgid: takes either.
      const id = value.replace(/^<(.*)>$/, "$1");
      if (!/^[^\s<>]{1,998}$/.test(id)) throw new MailReadError("unsupported_query");
      return { kind: "message_id", ids: [`<${id}>`, id] };
    }
    if (operator === "after" || operator === "before")
      return { kind: "date", operator, value: searchInstant(value) };
    // SQLite LOWER() folds ASCII only, so match non-ASCII as written and, when that
    // differs, also in lowercase (the form earlier versions matched). Neither needle has
    // ASCII uppercase, as the LOWER() column has none.
    const needles = [
      ...new Set([value.replace(/[A-Z]/g, (letter) => letter.toLowerCase()), value.toLowerCase()]),
    ];
    return { kind: "text", field: operator as "from" | "to" | "subject", needles };
  });
}

/** instr() rather than LIKE: D1 rejects LIKE patterns over 50 bytes, and a value has no
 * wildcards to escape. */
const containsAny = (column: string, needles: string[]) =>
  `(${needles.map(() => `instr(${column},?)>0`).join(" OR ")})`;

const gmailLabel = (label: "INBOX" | "SENT") =>
  `(+s.source_kind='gmail' AND EXISTS(SELECT 1 FROM json_each(COALESCE(g.label_ids_json,'[]')) WHERE value='${label}'))`;

/**
 * Imported sent mail that carries no Gmail API label: a Takeout message whose labels
 * include the whole label `Sent` (Takeout writes display names, comma separated, a
 * non-ASCII one RFC 2047 encoded; the owner's exports are English), and a PST item in a
 * top-level sent folder (owner, 2026-12-11 15:32 UTC).
 */
const IMPORTED_SENT_SQL = `(+s.source_kind='gmail' AND EXISTS(SELECT 1 FROM gmail_takeout_labels t
    WHERE t.raw_key=s.raw_key AND instr(','||t.labels||',',',Sent,')>0))
  OR (+s.source_kind='mailbox_export' AND EXISTS(SELECT 1 FROM pst_messages p
    WHERE p.raw_key=s.raw_key AND json_extract(p.folder_json,'$[0]') IN ('Sent Items','送信済みアイテム')))`;

/**
 * A done item `li` counts as to do while another live copy of the same message (copy
 * grouping, docs/copy-grouping.md) is, so `is:done` and `is:todo` never both list it.
 * Copies are linked as collapsed reads link them: current identity rows written for the
 * catalog's SHA-256 of a present original.
 */
const OTHER_COPY_TODO_SQL = `EXISTS(SELECT 1 FROM mail_identity a
    JOIN mail_identity b ON b.group_id=a.group_id AND b.raw_key<>a.raw_key
      AND b.identity_version='${IDENTITY_VERSION}' AND b.status='complete'
    JOIN mail_list_items other ON other.raw_key=b.raw_key AND other.source_kind='email_routing'
      AND other.raw_state='present' AND other.raw_sha256=b.raw_sha256
    WHERE a.raw_key=li.raw_key AND a.identity_version='${IDENTITY_VERSION}' AND a.status='complete'
      AND li.raw_state='present' AND a.raw_sha256=li.raw_sha256 AND ${itemStateSql("other", "todo")})`;

// What the operators over live items select, over an item `li` of `mail_list_items`: the
// one definition the web list, SMS and the search share. Bound values: none.
type ItemFilter = Extract<SearchFilter, { kind: "state" | "outcome" | "spam" }>;
const isItemFilter = (filter: SearchFilter): filter is ItemFilter =>
  filter.kind === "state" || filter.kind === "outcome" || filter.kind === "spam";

/** An item whose routing decision for its current bytes is marked as spam (ADR 0021
 * decision 4). */
const SPAM_SQL = "li.spam=1";

/**
 * An SMS has no copies, so the one rule of copies leaves it alone. `done` holds most items:
 * beside another state no index applies, or SQLite would read and sort every done item
 * where a walk in the order of the list ends at a full page.
 */
const stateSql = (values: readonly SearchState[]) => {
  const indexed = values.length === 1 || !values.includes("done");
  return `(${values
    .map((value) =>
      value === "done"
        ? `(${itemStateSql("li", "done", indexed)} AND NOT ${OTHER_COPY_TODO_SQL})`
        : itemStateSql("li", value, indexed),
    )
    .join(" OR ")})`;
};

/** Only the constants returned by searchOutcomes reach SQL. Missing results count as
 * `none`, so `-outcome:notified` still matches items without a decision. One result is
 * compared bare, so that its index applies; several are tested along the page order. */
function outcomeSql(filter: Extract<SearchFilter, { kind: "outcome" }>) {
  const [first] = filter.values;
  if (!filter.negated && filter.values.length === 1 && first !== "none")
    return `li.outcome='${first}'`;
  const values = filter.values.map((value) => `'${value}'`).join(",");
  return `COALESCE(li.outcome,'none') ${filter.negated ? "NOT IN" : "IN"} (${values})`;
}

/**
 * The same over archive_sources `s`, for the search. Imported mail has no item, so it has
 * no state, no outcome and is never spam. The item is looked up for each original the
 * search walks, which stops at a full page; only the kept ones, a few among many, are
 * found first, through their index.
 */
function archiveItemSql(filter: ItemFilter) {
  const clause =
    filter.kind === "state"
      ? stateSql(filter.values)
      : filter.kind === "spam"
        ? SPAM_SQL
        : outcomeSql(filter);
  const kept = filter.kind === "state" && filter.values.every((value) => value === "kept");
  const match = `(+s.source_kind IN ('email_routing','sms') AND ${
    kept
      ? `s.raw_key IN (SELECT li.raw_key FROM mail_list_items li WHERE ${clause})`
      : `EXISTS(SELECT 1 FROM mail_list_items li WHERE li.raw_key=s.raw_key AND ${clause})`
  })`;
  return filter.kind === "spam" && !filter.value ? `NOT ${match}` : match;
}

/**
 * The web list's own reading of a query (docs/web-client.md, "One screen"): when every
 * operator of it selects live items by their own records (`is:<state>`, `is:spam`,
 * `outcome:`, `-outcome:`), the list reads it with the clauses the search tools use, over
 * the items `li` of live mail and SMS (`listItems`), so it keeps its order of both and pages
 * both ways. `where` is null when the query is empty. Null for any other query, which the
 * search reads. Bound values: none.
 */
export function listFilterSql(
  query: string,
): { where: string | null; showsProcessing: boolean } | null {
  let filters: SearchFilter[];
  try {
    filters = parseSearchFilters(query, false);
  } catch {
    return null;
  }
  const clauses: string[] = [];
  let showsProcessing = true;
  for (const filter of filters)
    if (filter.kind === "state") {
      clauses.push(stateSql(filter.values));
      if (!filter.values.includes("new")) showsProcessing = false;
    } else if (filter.kind === "outcome") {
      clauses.push(outcomeSql(filter));
      const allowsNone = filter.negated
        ? !filter.values.includes("none")
        : filter.values.includes("none") || filter.values.includes("pending");
      if (!allowsNone) showsProcessing = false;
    } else if (filter.kind === "spam" && filter.value) {
      clauses.push(SPAM_SQL);
      showsProcessing = false;
    } else return null;
  return { where: clauses.length === 0 ? null : balancedAnd(clauses), showsProcessing };
}

/** Mail with a link that fumi chose to download but could not (migration 0056's partial
 * index), while the extraction that found the link is current. */
const PENDING_DOWNLOAD_SQL = `(s.raw_key IN (SELECT raw_key FROM mail_link_downloads
  WHERE state IN ('pending_login','pending_html')) AND ${CURRENT_EXTRACTION_SQL})`;

/** What from:, to: and subject: search in a received message. An SMS has no extraction: its
 * sender is the phone's, and its to: the owner's line and the number the phone reported. */
function headerText(field: "from" | "to" | "subject", sms: boolean) {
  const mail = `json_extract(e.metadata_json, '$.${field}')`;
  const other = !sms
    ? ""
    : field === "from"
      ? "sm.sender,"
      : field === "to"
        ? "sm.line_number||' '||COALESCE(sm.recipient,''),sm.recipient,"
        : "";
  return `LOWER(COALESCE(${mail},${other}''))`;
}

/**
 * Clauses over archive_sources `s`, mail_extractions `e` and gmail_messages `g`, and with
 * `sms` over sms_messages `sm`, which is joined then. `items`: they read `mail_list_items`,
 * which the caller first brings up to date (`freshMailListItems`).
 */
export function archiveFilterSql(filters: SearchFilter[], sms = false) {
  const clauses: string[] = [];
  const values: (string | number)[] = [];
  for (const filter of filters) {
    if (filter.kind === "mailbox")
      // Live ingress is INBOX; imported Gmail keeps its provider label IDs.
      clauses.push(
        filter.label === "INBOX"
          ? `(+s.source_kind='email_routing' OR ${gmailLabel("INBOX")})`
          : `(${gmailLabel("SENT")} OR ${IMPORTED_SENT_SQL})`,
      );
    else if (filter.kind === "attachment") clauses.push("COALESCE(e.attachment_count,0)>0");
    else if (filter.kind === "pending_download") clauses.push(PENDING_DOWNLOAD_SQL);
    else if (filter.kind === "channel")
      clauses.push(`+s.source_kind${filter.channel === "sms" ? "=" : "<>"}'sms'`);
    else if (isItemFilter(filter)) clauses.push(archiveItemSql(filter));
    else if (filter.kind === "message_id") {
      // The expression must match the index in migrations/0020_thread_lookup.sql.
      clauses.push(
        `s.raw_key IN (SELECT raw_key FROM mail_extractions WHERE extractor_version='mime-v1' AND ${HEADER_MESSAGE_ID} IN (?,?))`,
      );
      values.push(...filter.ids);
    } else if (filter.kind === "date") {
      clauses.push(`s.received_at ${filter.operator === "after" ? ">=" : "<"} ?`);
      values.push(filter.value);
    } else {
      clauses.push(containsAny(headerText(filter.field, sms), filter.needles));
      values.push(...filter.needles);
    }
  }
  return {
    clauses: clauses.length ? [balancedAnd(clauses)] : [],
    values,
    items: filters.some(isItemFilter),
  };
}

/**
 * Clauses over outbound_operations `o`, or null when the filters exclude fumi-sent mail.
 * to: matches To and Cc recipients; Bcc is never searched. An operation whose subject
 * and attachment count are not projected yet matches no subject: or has:attachment. It
 * binds the values that archiveFilterSql binds, in the same order: search_mail_content gives
 * them once for both.
 */
export function sentFilterSql(filters: SearchFilter[]) {
  const clauses: string[] = [];
  const values: (string | number)[] = [];
  for (const filter of filters) {
    if (filter.kind === "mailbox") {
      if (filter.label === "INBOX") return null;
    } else if (filter.kind === "spam") {
      // Sent mail is never spam: is:spam excludes it, -is:spam keeps it.
      if (filter.value) return null;
    } else if (filter.kind === "channel") {
      if (filter.channel === "sms") return null;
    } else if (
      filter.kind === "state" ||
      filter.kind === "outcome" ||
      filter.kind === "pending_download"
    )
      // Sent records have no mail state, no routing outcome and no downloaded links.
      return null;
    else if (filter.kind === "message_id") {
      // The Message-ID that the provider gave the send; it has an index.
      clauses.push("o.provider_message_id IN (?,?)");
      values.push(...filter.ids);
    } else if (filter.kind === "attachment") clauses.push("o.attachment_count>0");
    else if (filter.kind === "date") {
      clauses.push(
        `o.created_at ${filter.operator === "after" ? ">=" : "<"} ROUND(unixepoch(?,'subsec')*1000)`,
      );
      values.push(filter.value);
    } else {
      clauses.push(
        filter.field === "from"
          ? containsAny("LOWER(o.from_address)", filter.needles)
          : filter.field === "subject"
            ? `(o.subject IS NOT NULL AND ${containsAny("LOWER(o.subject)", filter.needles)})`
            : `EXISTS(SELECT 1 FROM outbound_recipients r WHERE r.operation_id=o.operation_id AND r.kind IN ('to','cc') AND ${containsAny("LOWER(r.address)", filter.needles)})`,
      );
      values.push(...filter.needles);
    }
  }
  return { clauses: clauses.length ? [balancedAnd(clauses)] : [], values };
}

/** Whether an SMS can match the filters. Its statement is not run for those that only mail
 * can match, since it would read every SMS to find none. */
export const smsCanMatch = (filters: SearchFilter[]) =>
  !filters.some(
    (filter) =>
      filter.kind === "mailbox" ||
      filter.kind === "attachment" ||
      filter.kind === "pending_download" ||
      filter.kind === "message_id" ||
      (filter.kind === "channel" && filter.channel === "mail") ||
      (filter.kind === "text" && filter.field === "subject"),
  );

/** Whether the filters ask for SMS alone. */
export const onlySms = (filters: SearchFilter[]) =>
  filters.some((filter) => filter.kind === "channel" && filter.channel === "sms");

/**
 * Search filters of search_mail_content, which reads both in one statement: clauses over the
 * archive, and over sent operations `o`, or null when the filters exclude fumi-sent mail
 * (in:inbox). Their parameters are numbered from `first`, and `values` holds them once.
 */
export function parseContentSearch(query: string, first: number) {
  const filters = parseSearchFilters(query, true);
  const numbered = (clauses: string[]) => {
    let next = first;
    return clauses.map((clause) => clause.replaceAll("?", () => `?${next++}`));
  };
  const archive = archiveFilterSql(filters, true);
  const sent = sentFilterSql(filters);
  return {
    archive: numbered(archive.clauses),
    sent: sent && numbered(sent.clauses),
    values: archive.values,
    items: archive.items,
    onlySms: onlySms(filters),
  };
}
