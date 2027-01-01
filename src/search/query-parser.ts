// The query language of the search tools and the web list, and the SQL its filters become.
import { IDENTITY_VERSION } from "../catalog/mail-identity.ts";
import { outcomeResultSql } from "../mail/mail-routing.ts";
import { HEADER_MESSAGE_ID } from "../mail/mail-rows.ts";
import { itemStateSql, stateRow, todoSql } from "../mail/mail-state-sql.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import {
  type SearchOutcome,
  searchOutcomes,
  type SearchState,
  searchStates,
} from "../shared/search-values.ts";

/** D1 binds at most 100 parameters per statement. */
const D1_BOUND_PARAMETERS = 100;

/**
 * The most parameters a caller binds besides the parsed filters. search_emails binds at
 * most 32 in its archive collapse (two snapshots, archive source, 20 for labels, two key
 * lists, three for the cursor, three for the walk's last row, limit), 28 in its archive
 * walk (snapshot, archive source twice, 20 for labels, four for the cursor, limit) and 7
 * in its sent statement (principal, snapshot, four for the cursor, limit), and
 * search_mail_content 4 in its sent statement (phrase, principal, cursor, limit) and 3 in
 * its archive statement. Kept at 33 so `MAX_SEARCH_FILTERS` stays 33.
 */
const CALLER_BOUND_PARAMETERS = 33;

/**
 * Each filter binds at most two values: a from:, to: or subject: value with uppercase
 * non-ASCII, in the archive and the sent statement alike, and after: or before: in the
 * archive walk, which also bounds the walk by it, and rfc822msgid: (two forms). in:,
 * is:, outcome: and -outcome: bind none.
 */
export const MAX_SEARCH_FILTERS = Math.floor((D1_BOUND_PARAMETERS - CALLER_BOUND_PARAMETERS) / 2);

/**
 * Joins filters as a balanced AND tree. A flat `a AND b AND c` chain nests one level per
 * filter, and D1 rejects expression trees deeper than 100 next to the callers' own clauses.
 */
function balancedAnd(clauses: string[]): string {
  if (clauses.length === 1) return clauses[0]!;
  const middle = Math.ceil(clauses.length / 2);
  return `(${balancedAnd(clauses.slice(0, middle))} AND ${balancedAnd(clauses.slice(middle))})`;
}

type SearchFilter =
  | { kind: "text"; field: "from" | "to" | "subject"; needles: string[] }
  | { kind: "date"; operator: "after" | "before"; value: string }
  | { kind: "attachment" }
  | { kind: "mailbox"; label: "INBOX" | "SENT" }
  | { kind: "state"; values: readonly SearchState[] }
  | { kind: "outcome"; values: readonly SearchOutcome[]; negated: boolean }
  /** `is:spam` (true) and `-is:spam` (false): the decision's spam flag (ADR 0021). */
  | { kind: "spam"; value: boolean }
  | { kind: "message_id"; ids: string[] };

const MAILBOXES: Record<string, "INBOX" | "SENT"> = { inbox: "INBOX", sent: "SENT" };

/** `in:` is accepted only where sent mail is searched: search_emails, search_email_ids
 * and search_mail_content. */
export function parseSearchFilters(query: string, mailbox: boolean): SearchFilter[] {
  if (query.length > 1000) throw new MailReadError("query_too_long");
  const tokens = query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  if (tokens.join(" ").replaceAll(" ", "") !== query.replace(/\s/g, ""))
    throw new MailReadError("unsupported_query");
  if (tokens.length > MAX_SEARCH_FILTERS) throw new MailReadError("query_too_long");
  return tokens.map((token): SearchFilter => {
    // The negated operators: mail whose decision is not marked as spam, and live mail
    // whose routing result is not the one named. Like is:, a value may be quoted and in
    // any case.
    if (/^-is:(?:[Ss][Pp][Aa][Mm]|"[Ss][Pp][Aa][Mm]")$/.test(token))
      return { kind: "spam", value: false };
    const negated = token.startsWith("-outcome:");
    const match = /^(from|to|subject|after|before|has|in|is|outcome|rfc822msgid):(.+)$/.exec(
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
      if (value !== "attachment") throw new MailReadError("unsupported_query");
      return { kind: "attachment" };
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
    if (operator === "after" || operator === "before") {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        Number.isNaN(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value
      )
        throw new MailReadError("invalid_search_date");
      return { kind: "date", operator, value };
    }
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
 * A done original counts as to do while another live copy of the same message (copy
 * grouping, docs/copy-grouping.md) is, so `is:done` and `is:todo` never both list it.
 * Copies are linked as collapsed reads link them: current identity rows written for the
 * catalog's SHA-256 of a present original.
 */
const OTHER_COPY_TODO_SQL = `EXISTS(SELECT 1 FROM mail_identity a
    JOIN mail_identity b ON b.group_id=a.group_id AND b.raw_key<>a.raw_key
      AND b.identity_version='${IDENTITY_VERSION}' AND b.status='complete'
    JOIN archive_sources s2 ON s2.raw_key=b.raw_key AND s2.source_kind='email_routing'
      AND s2.raw_state='present' AND s2.raw_sha256=b.raw_sha256
    WHERE a.raw_key=s.raw_key AND a.identity_version='${IDENTITY_VERSION}' AND a.status='complete'
      AND s.raw_state='present' AND a.raw_sha256=s.raw_sha256 AND ${todoSql("s2")})`;

function stateSql(values: readonly SearchState[], kind: "mail" | "sms") {
  const any = values
    .map((value) =>
      kind === "mail" && value === "done"
        ? `(${stateRow("s", "done")} AND NOT ${OTHER_COPY_TODO_SQL})`
        : itemStateSql("s", value),
    )
    .join(" OR ");
  return kind === "mail" ? `(+s.source_kind='email_routing' AND (${any}))` : `(${any})`;
}

/** A live original `s` whose routing decision for its current bytes is marked as spam
 * (`routing_dispatch_jobs.spam`, ADR 0021 decision 4). Bound values: none. */
const SPAM_SQL = `(+s.source_kind='email_routing' AND EXISTS(SELECT 1 FROM routing_dispatch_jobs j
    WHERE j.raw_key=s.raw_key AND j.source_sha256=s.raw_sha256 AND j.spam=1))`;

/** Test the routing result once, even for several choices. Only the constants returned
 * by searchOutcomes reach SQL. Missing results count as `none`, so `-outcome:notified`
 * still matches items without a decision. Imported mail never has a live outcome. */
function outcomeSql(filter: Extract<SearchFilter, { kind: "outcome" }>, kind: "mail" | "sms") {
  const values = filter.values.map((value) => `'${value}'`).join(",");
  const match = `COALESCE(${outcomeResultSql("s")},'none') ${filter.negated ? "NOT IN" : "IN"} (${values})`;
  return kind === "mail" ? `(+s.source_kind='email_routing' AND ${match})` : match;
}

/** An SMS row `s` whose routing decision for its bytes is marked as spam. */
const SMS_SPAM_SQL = `EXISTS(SELECT 1 FROM routing_dispatch_jobs j2
    WHERE j2.raw_key=s.raw_key AND j2.source_sha256=s.raw_sha256 AND j2.spam=1)`;

/**
 * The web list's own reading of a query (docs/web-client.md, "One screen"): when every
 * operator of it selects live items by their own records (`is:<state>`, `is:spam`,
 * `outcome:`, `-outcome:`), the list reads it with the clauses the search tools use, over
 * live mail (`s` of `listLiveMail`) and SMS (`s` of `listSmsRows`), so it keeps its order
 * of both and pages both ways. Null for any other query, which the search reads.
 * Bound values: none.
 */
export function listFilterSql(
  query: string,
): { mail: string[]; sms: string[]; showsProcessing: boolean } | null {
  let filters: SearchFilter[];
  try {
    filters = parseSearchFilters(query, false);
  } catch {
    return null;
  }
  const mail: string[] = [];
  const sms: string[] = [];
  let showsProcessing = true;
  for (const filter of filters)
    if (filter.kind === "state") {
      mail.push(stateSql(filter.values, "mail"));
      sms.push(stateSql(filter.values, "sms"));
      if (!filter.values.includes("new")) showsProcessing = false;
    } else if (filter.kind === "outcome") {
      mail.push(outcomeSql(filter, "mail"));
      sms.push(outcomeSql(filter, "sms"));
      const allowsNone = filter.negated
        ? !filter.values.includes("none")
        : filter.values.includes("none") || filter.values.includes("pending");
      if (!allowsNone) showsProcessing = false;
    } else if (filter.kind === "spam" && filter.value) {
      mail.push(SPAM_SQL);
      sms.push(SMS_SPAM_SQL);
      showsProcessing = false;
    } else return null;
  return mail.length === 0
    ? { mail, sms, showsProcessing }
    : { mail: [balancedAnd(mail)], sms: [balancedAnd(sms)], showsProcessing };
}

/** Clauses over archive_sources `s`, mail_extractions `e` and gmail_messages `g`. */
export function archiveFilterSql(filters: SearchFilter[]) {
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
    else if (filter.kind === "state") clauses.push(stateSql(filter.values, "mail"));
    else if (filter.kind === "outcome") clauses.push(outcomeSql(filter, "mail"));
    else if (filter.kind === "spam") clauses.push(filter.value ? SPAM_SQL : `NOT ${SPAM_SQL}`);
    else if (filter.kind === "message_id") {
      // The expression must match the index in migrations/0020_thread_lookup.sql.
      clauses.push(
        `s.raw_key IN (SELECT raw_key FROM mail_extractions WHERE extractor_version='mime-v1' AND ${HEADER_MESSAGE_ID} IN (?,?))`,
      );
      values.push(...filter.ids);
    } else if (filter.kind === "date") {
      clauses.push(`s.received_at ${filter.operator === "after" ? ">=" : "<"} ?`);
      values.push(`${filter.value}T00:00:00.000Z`);
    } else {
      clauses.push(
        containsAny(
          `LOWER(COALESCE(json_extract(e.metadata_json, '$.${filter.field}'),''))`,
          filter.needles,
        ),
      );
      values.push(...filter.needles);
    }
  }
  return { clauses: clauses.length ? [balancedAnd(clauses)] : [], values };
}

/**
 * Clauses over outbound_operations `o`, or null when the filters exclude fumi-sent mail.
 * to: matches To and Cc recipients; Bcc is never searched. An operation whose subject
 * and attachment count are not projected yet matches no subject: or has:attachment.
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
    } else if (filter.kind === "state" || filter.kind === "outcome" || filter.kind === "message_id")
      // Sent records have no mail state or routing outcome, and their Message-ID is not
      // stored.
      return null;
    else if (filter.kind === "attachment") clauses.push("o.attachment_count>0");
    else if (filter.kind === "date") {
      clauses.push(`o.created_at ${filter.operator === "after" ? ">=" : "<"} ?`);
      values.push(Date.parse(`${filter.value}T00:00:00.000Z`));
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

/**
 * Search filters of search_mail_content: clauses over the archive, and over this
 * principal's operations `o`, or null when the filters exclude fumi-sent mail (in:inbox).
 */
export function parseContentSearch(query: string) {
  const filters = parseSearchFilters(query, true);
  return { archive: archiveFilterSql(filters), sent: sentFilterSql(filters) };
}
