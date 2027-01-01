// A mail as the web client's lists show it.
import {
  SIGN_IN_LINK_COLUMNS,
  SIGN_IN_LINK_JOIN,
  type SignInLinkRow,
  signInLinkView,
} from "../extraction/sign-in-link-view.ts";
import { ROUTING_COLUMNS, ROUTING_JOINS, routingRecord, type RoutingRow } from "./mail-routing.ts";
import {
  type Attachment,
  externalId,
  MAIL_COLUMNS,
  MAIL_JOINS,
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
  type MailReadEnvironment,
} from "../shared/mail-record.ts";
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

export const WEB_JOINS = `LEFT JOIN mail_previews pv ON pv.raw_key=e.raw_key AND pv.manifest_key=e.manifest_key
       AND ${CURRENT_EXTRACTION_SQL}
     ${ROUTING_JOINS}
     ${SIGN_IN_LINK_JOIN}`;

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

/** Names of a mail's files a search row carries; the row shows one line of them. */
const ROW_FILE_NAMES = 5;

export function webFields(row: WebRow) {
  const files = filesOf(row);
  return {
    preview: row.list_preview,
    files: files.length,
    file_names: files.slice(0, ROW_FILE_NAMES).map((entry) => entry.filename),
    // Both or neither (a check of `mail_previews`). The web client applies the expiry
    // (docs/verification-codes.md#expiry, `codeView`).
    code:
      row.list_code_value === null || row.list_code_display === null
        ? null
        : {
            value: row.list_code_value,
            display: row.list_code_display,
            expires_at: row.list_code_expires_at,
            stated: row.list_code_lifetime_stated === 1,
          },
    // The one sign-in link the list shows (docs/sign-in-links.md#in-the-web-client).
    sign_in_link: signInLinkView(row),
    routing: routingRecord(row),
    state: row.list_state,
    note: row.list_note,
    logo: row.list_logo && bimiLogoPath(row.list_logo),
    envelope_from: row.envelope_from,
  };
}

export const webRow = (row: WebRow) => ({ ...mailSummary(row), ...webFields(row) });

/**
 * A place in the list: the time and ID of a row. The list holds SMS too, and where a
 * mail and an SMS share a time the mail comes first (newest first), so a place at an SMS
 * has no mail ID (`null`): it lies below every mail of its time.
 */
export interface ListPosition {
  time: string;
  id: string | null;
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
  // D1 binds at most 100 values to one statement.
  if (ids.length > 50) throw new MailReadError("invalid_limit");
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
