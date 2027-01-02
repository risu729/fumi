// A mail as the web client's lists show it, from its item of the list table or, for mail
// that has none there or is looked up by ID, from the tables that own the values.
import * as v from "valibot";
import {
  SIGN_IN_LINK_COLUMNS,
  signInLinkJoin,
  type SignInLinkRow,
  signInLinkView,
} from "../extraction/sign-in-link-view.ts";
import { mailOutcome } from "./mail-outcome.ts";
import { ROUTING_COLUMNS, ROUTING_JOINS, routingRecord, type RoutingRow } from "./mail-routing.ts";
import {
  type Attachment,
  externalId,
  MAIL_COLUMNS,
  MAIL_JOINS,
  mailMetadata,
  mailSummary,
  requireRead,
  shownParts,
} from "./mail-rows.ts";
import { listNoteSql, listStateSql } from "./mail-state-sql.ts";
import { bimiLogoPath, bimiLogoSql } from "../security/bimi-view.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import {
  CURRENT_EXTRACTION_SQL,
  inboundMessageId,
  MAIL_SOURCE_SQL,
  SMS_MANIFEST,
  type MailReadEnvironment,
} from "../shared/mail-record.ts";
import type { MailOutcome } from "../shared/mail-facts.ts";
import type { MailPrincipal } from "../shared/principal.ts";

/**
 * What the web client shows beside a mail: the preview and verification code of its
 * current extraction, and the routing dispatch's record. Only the classification is
 * read from a lane's payload, never the mail fields it grants. The job counts only when
 * it was decided for the bytes held now. Mail that is not live has none of these rows.
 */
export const WEB_COLUMNS = `pv.preview AS list_preview,pv.code_value AS list_code_value,
       pv.code_display AS list_code_display,pv.code_expires_at AS list_code_expires_at,
       pv.code_lifetime_stated AS list_code_lifetime_stated,${ROUTING_COLUMNS},${SIGN_IN_LINK_COLUMNS},
       ${listStateSql("s", "s.source_kind='email_routing'")} AS list_state,
       CASE WHEN s.source_kind='email_routing' THEN ${listNoteSql("s")} END AS list_note,
       ${bimiLogoSql("s")} AS list_logo`;

export const WEB_JOINS = `LEFT JOIN mail_previews pv ON pv.raw_key=s.raw_key
       AND CASE WHEN s.source_kind='sms' THEN pv.manifest_key='${SMS_MANIFEST}'
         ELSE pv.manifest_key=e.manifest_key AND ${CURRENT_EXTRACTION_SQL} END
     ${ROUTING_JOINS}
     ${signInLinkJoin("s")}`;

export type WebRow = RoutingRow & {
  list_preview: string | null;
  list_code_value: string | null;
  list_code_display: string | null;
  list_code_expires_at: number | null;
  list_code_lifetime_stated: number | null;
  list_state: "new" | "kept" | "done" | null;
  list_note: string | null;
  list_logo: string | null;
} & SignInLinkRow;

/**
 * The attachments a reader sees as files: the extraction's parts but the body's own
 * text parts and the images the HTML shows from a `Content-ID` without a file name.
 */
function filesOf(row: WebRow) {
  if (!row.attachments_json) return [];
  return shownParts(row, JSON.parse(row.attachments_json) as Attachment[]).filter(
    (entry) =>
      entry.representation !== "mime-body-text-part" &&
      !(entry.filename === null && entry.contentId && entry.mimeType.startsWith("image/")),
  );
}

const LIST_ROW_LIMITS = {
  /** IDs of one read, each bound to one statement.
   * Platform: D1 binds at most 100 values to one. From: a page (`PAGE_LIMITS.rows`). */
  ids: 50,
  /** Names of a mail's files a search row carries. Choice: the row shows one line of them. */
  fileNames: 5,
} as const;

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

/** What a list row shows of a mail, as the columns of `mail_list_items` hold it. */
export interface ListedValues {
  received_at: string | null;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  /** The first To address, and how many follow it. */
  to_address: string | null;
  to_others: number | null;
  envelope_from: string | null;
  preview: string | null;
  file_count: number | null;
  code_value: string | null;
  code_display: string | null;
  code_expires_at: number | null;
  code_lifetime_stated: number | null;
  /** `mailOutcome`, one column for each of its fields but the label. */
  outcome: MailOutcome["result"] | null;
  outcome_by: MailOutcome["by"];
  outcome_rule: string | null;
  outcome_category: string | null;
  outcome_owner: string | null;
  outcome_reason: string | null;
  spam: 0 | 1;
  note: string | null;
  logo_sha256: string | null;
}

/** A lone surrogate, which SQLite would not give back as it was. */
const wellFormed = (value: string | null) => value?.toWellFormed() ?? null;

/** Those values from the tables that own them. */
export function listedValues(row: WebRow): ListedValues {
  const metadata = v.parse(listedMetadata, mailMetadata(row).metadata);
  const to = metadata.to.flatMap((entry) => (entry?.address ? [entry.address] : []));
  const record = routingRecord(row);
  const outcome = record && mailOutcome(record);
  return {
    received_at: row.received_at,
    subject: wellFormed(metadata.subject),
    from_name: wellFormed(metadata.from?.name ?? null),
    from_address: wellFormed(metadata.from?.address ?? null),
    to_address: wellFormed(to[0] ?? null),
    to_others: to.length === 0 ? null : to.length - 1,
    envelope_from: wellFormed(row.envelope_from),
    preview: row.list_preview,
    file_count: filesOf(row).length,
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
    note: row.list_note,
    logo_sha256: row.list_logo,
  };
}

/** The columns that hold an item's outcome. */
export type OutcomeValues = Pick<
  ListedValues,
  | "outcome"
  | "outcome_by"
  | "outcome_rule"
  | "outcome_category"
  | "outcome_owner"
  | "outcome_reason"
  | "spam"
>;

/** The outcome those columns hold, without the label of its rule (`labelled`). */
export const listedOutcome = (row: OutcomeValues): MailOutcome | null =>
  row.outcome && {
    result: row.outcome,
    by: row.outcome_by,
    rule: row.outcome_rule,
    label: null,
    category: row.outcome_category,
    owner: row.outcome_owner,
    reason: row.outcome_reason,
    spam: row.spam === 1,
  };

/**
 * The stored code of a mail: both fields or neither (a check of `mail_previews`). The web
 * client applies the expiry (docs/verification-codes.md#expiry, `codeView`).
 */
const storedCode = (
  value: string | null,
  display: string | null,
  expiresAt: number | null,
  stated: number | null,
) =>
  value === null || display === null
    ? null
    : { value, display, expires_at: expiresAt, stated: stated === 1 };

/** A mail as a list row shows it. */
export function listedMail(
  values: ListedValues &
    SignInLinkRow & { external_id: string; list_state: "new" | "kept" | "done" | null },
) {
  return {
    id: inboundMessageId(values.external_id),
    received_at: values.received_at,
    from: { name: values.from_name, address: values.from_address },
    to:
      values.to_address === null
        ? null
        : { address: values.to_address, others: values.to_others ?? 0 },
    subject: values.subject,
    envelope_from: values.envelope_from,
    preview: values.preview,
    files: values.file_count ?? 0,
    code: storedCode(
      values.code_value,
      values.code_display,
      values.code_expires_at,
      values.code_lifetime_stated,
    ),
    // The one sign-in link the list shows (docs/sign-in-links.md#in-the-web-client), read
    // from its own row at every request: the list table never holds its URL.
    sign_in_link: signInLinkView(values),
    outcome: listedOutcome(values),
    state: values.list_state,
    note: values.note,
    logo: values.logo_sha256 && bimiLogoPath(values.logo_sha256),
  };
}

export type ListedMail = ReturnType<typeof listedMail>;

/** What the mail page shows beside the mail. */
export function webFields(row: WebRow) {
  return {
    preview: row.list_preview,
    code: storedCode(
      row.list_code_value,
      row.list_code_display,
      row.list_code_expires_at,
      row.list_code_lifetime_stated,
    ),
    routing: routingRecord(row),
    logo: row.list_logo && bimiLogoPath(row.list_logo),
    envelope_from: row.envelope_from,
  };
}

const webRow = (row: WebRow) => ({
  ...mailSummary(row),
  file_names: filesOf(row)
    .slice(0, LIST_ROW_LIMITS.fileNames)
    .map((entry) => entry.filename),
  ...listedMail({ ...row, ...listedValues(row) }),
});

/** An SMS as a list row shows it, from its item: who sent it, and the line it came to. */
export const listedSms = (
  values: ListedValues & { external_id: string; list_state: "new" | "kept" | "done" | null },
) => ({
  id: `sms_${values.external_id}`,
  received_at: values.received_at,
  sender: values.from_address,
  line_number: values.to_address,
  preview: values.preview,
  code: storedCode(
    values.code_value,
    values.code_display,
    values.code_expires_at,
    values.code_lifetime_stated,
  ),
  outcome: listedOutcome(values),
  state: values.list_state,
  note: values.note,
});

export type ListedSms = ReturnType<typeof listedSms>;

const ITEM_TIME = "COALESCE(li.received_at,'')";

/**
 * The order of the list, over items `li`: by time, then a mail before an SMS of the same
 * time (newest first), then by ID. It is that of the indexes of `mail_list_items`, and of
 * `newestFirst` in src/web/list-order.ts.
 */
export const itemOrder = (direction: "ASC" | "DESC") =>
  `${ITEM_TIME} ${direction},li.source_kind ${direction === "DESC" ? "ASC" : "DESC"},li.external_id ${direction}`;

/** A place in the list: the time and the ID (`mail_…` or `sms_…`) of a row. */
export interface ListPosition {
  time: string;
  id: string;
}

/**
 * The items below (`DESC`) or above (`ASC`) a place in that order. The first bound on the
 * time lets the walk start in the index; the second places it among rows of the same time.
 */
export function itemsFrom(place: ListPosition, direction: "ASC" | "DESC") {
  const [further, later] = direction === "DESC" ? ["<", ">"] : [">", "<"];
  const kind = place.id.startsWith("sms_") ? "sms" : "email_routing";
  const id = place.id.slice(place.id.indexOf("_") + 1);
  return {
    clause: `${ITEM_TIME}${further}=? AND (${ITEM_TIME}${further}? OR li.source_kind${later}?
       OR (li.source_kind=? AND li.external_id${further}?))`,
    values: [place.time, place.time, kind, kind, id],
  };
}

/**
 * The list's fields of the given mails, live or imported, for the web client's search
 * results, in one read. An ID that names no mail, or two sources, is left out.
 */
export async function readMailRows(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  ids: string[],
) {
  requireRead(principal);
  if (ids.length > LIST_ROW_LIMITS.ids) throw new MailReadError("invalid_limit");
  if (ids.length === 0) return new Map<string, ReturnType<typeof webRow>>();
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT ${MAIL_COLUMNS},${WEB_COLUMNS} FROM archive_sources s ${MAIL_JOINS} ${WEB_JOINS}
     WHERE s.external_id IN (${ids.map(() => "?").join(",")}) AND ${MAIL_SOURCE_SQL}`,
  )
    .bind(...ids.map(externalId))
    .all<WebRow>();
  const rows = new Map<string, ReturnType<typeof webRow> | null>();
  for (const row of results) {
    const id = inboundMessageId(row.external_id);
    // As sourceRow: never pick one of two sources that share the ID.
    rows.set(id, rows.has(id) ? null : webRow(row));
  }
  return new Map([...rows].flatMap(([id, row]) => (row === null ? [] : [[id, row] as const])));
}
