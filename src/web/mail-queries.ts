// The web client's own reads of the mail catalog: its live list and its mail page.
import { htmlToText } from "../extraction/html-text.ts";
import {
  extractReservations,
  mayStateReservations,
  type Reservation,
  RESERVATION_LIMITS,
} from "../extraction/reservation.ts";
import {
  readMailSignInCandidates,
  SIGN_IN_LINK_COLUMNS,
  signInLinkJoin,
} from "../extraction/sign-in-link-view.ts";
import {
  itemOrder,
  itemsFrom,
  type ListedMail,
  listedMail,
  type ListedSms,
  listedSms,
  type ListPosition,
  WEB_COLUMNS,
  WEB_JOINS,
  webFields,
  type WebRow,
} from "../mail/mail-list-rows.ts";
import { listedStateSql } from "../mail/mail-state-sql.ts";
import { mailBimi, mailSmime } from "../mail/mail-read.ts";
import { imagePart, MAIL_PAGE_LIMITS, pdfPart } from "../mail/mail-resources.ts";
import {
  type Attachment,
  extractionCurrent,
  MAIL_COLUMNS,
  MAIL_JOINS,
  mailMetadata,
  mailRow,
  mailSummary,
  requireRead,
  shownParts,
  sourceRow,
} from "../mail/mail-rows.ts";
import { senderAuthentication } from "../security/dkim.ts";
import { readMailAuth } from "../security/mail-auth.ts";
import type { MailReadEnvironment } from "../shared/mail-record.ts";
import { objectPrefix } from "../shared/object-prefix.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import type { MailListKind } from "./web-context.ts";

const PROCESSING_COUNT_LIMITS = {
  /** Maximum newest live rows checked when counting mail currently awaiting MIME extraction.
   * Measured 2027-01-02: 15 mails came in the busiest minute, and one takes 5 s. */
  rows: 20,
} as const;

/**
 * Bounded count of recent live mail currently awaiting MIME extraction (no extraction row,
 * no header identity row, and no terminal failed `mime-v1` job). Walks at most
 * `PROCESSING_COUNT_LIMITS.rows` newest live items so catalog reads stay O(1)
 * (https://github.com/risu729/fumi/issues/803). An item whose values were never computed
 * (`extracting` null) arrived this moment and counts as one.
 */
export async function countProcessingLiveMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
): Promise<number> {
  requireRead(principal);
  const row = await env.MAIL_CATALOG.prepare(
    `SELECT COUNT(*) AS count FROM (
       SELECT li.extracting FROM mail_list_items li INDEXED BY mail_list_items_order
       WHERE li.source_kind='email_routing'
       ORDER BY ${itemOrder("DESC")} LIMIT ?
     ) WHERE extracting IS NOT 0`,
  )
    .bind(PROCESSING_COUNT_LIMITS.rows)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/**
 * Live mail (`email_routing` originals) and SMS newest first, one row per original, for the
 * web client's list, in one statement. `before` is the place of the last row of the page
 * before.
 *
 * It reads `mail_list_items` alone (docs/archive-catalog.md, "The list table"), and the
 * sign-in link of each row it returns. `searchMail` returns the same mail for
 * `archive_source: "email_routing"` with `expand_copies: true`, but looks up every row's
 * copy group first, and this list, which shows no copies, is read again once a minute.
 * The caller brings the items up to date first (`freshMailListItems`).
 */
export async function listItems(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: {
    limit: number;
    /** Leaves out the other kind. */
    kind?: MailListKind;
    before?: ListPosition | null;
    /**
     * Rows newer than this position instead, the nearest first, read upwards from it;
     * returned newest first as every page is.
     */
    after?: ListPosition | null;
    /** Only the items this clause selects (`listFilterSql`); it binds nothing. */
    where?: string | null;
  },
): Promise<({ mail: ListedMail } | { sms: ListedSms })[]> {
  requireRead(principal);
  const { kind = "all", before, after, where } = args;
  const direction = before || !after ? "DESC" : "ASC";
  const place = before ?? after;
  const from = place && itemsFrom(place, direction);
  const clauses = [
    "li.extracting=0",
    // SMS are few among the mail, so their own index finds them soonest. Mail is most of
    // every index, so the filter's index or the one of time serves it (`+`).
    ...(kind === "all"
      ? []
      : [kind === "sms" ? "li.source_kind='sms'" : "+li.source_kind='email_routing'"]),
    ...(from ? [from.clause] : []),
    // Where no index of one state or outcome applies, the walk skips the other rows, one
    // row read each.
    ...(where ? [where] : []),
  ];
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT li.*,${listedStateSql("li")} AS list_state,${SIGN_IN_LINK_COLUMNS}
     FROM mail_list_items li ${kind === "sms" ? "INDEXED BY mail_list_items_order" : ""} ${signInLinkJoin("li")}
     WHERE ${clauses.join(" AND ")}
     ORDER BY ${itemOrder(direction)} LIMIT ?`,
  )
    .bind(...(from?.values ?? []), args.limit)
    .all<Parameters<typeof listedMail>[0] & { source_kind: string }>();
  const rows = results.map((row) =>
    row.source_kind === "sms" ? { sms: listedSms(row) } : { mail: listedMail(row) },
  );
  return direction === "ASC" ? rows.reverse() : rows;
}

/**
 * One mail for the web client's mail page: the list's fields, the attachments' names
 * and the body as text. `body.from` says where the text came from: the mail's text
 * part, or its HTML part read as text when it has no text part. `body` is null while
 * no current extraction exists or its stored part is missing. Body text parts beyond the
 * extractor's budget are kept beside the attachments (`mime-body-text-part`): they are
 * no attachments here, and `body.omitted` counts them.
 */
export async function readMailPage(env: MailReadEnvironment, principal: MailPrincipal, id: string) {
  requireRead(principal);
  const row = await sourceRow<WebRow>(
    env,
    `SELECT ${MAIL_COLUMNS},${WEB_COLUMNS} FROM archive_sources s ${MAIL_JOINS} ${WEB_JOINS}`,
    id,
  );
  const entries = row.attachments_json ? (JSON.parse(row.attachments_json) as Attachment[]) : [];
  const textParts = entries.filter((entry) => entry.representation === "mime-body-text-part");
  const attachments = shownParts(row, entries)
    .filter((entry) => !textParts.includes(entry))
    .map((entry) => ({
      // Only the current extraction's parts can be downloaded.
      index: extractionCurrent(row) ? entry.index : null,
      /** The page can show it as an image (`/inline/<index>`). */
      image: extractionCurrent(row) && imagePart(entry),
      /** The page can draw it as a PDF (`/pdf/<index>`). */
      pdf: extractionCurrent(row) && pdfPart(entry),
      filename: entry.filename,
      mime_type: entry.mimeType,
      size: entry.size,
    }));
  type Body = { text: string; from: "text" | "html"; truncated: boolean; omitted: number };
  let body: Body | null = null;
  if (extractionCurrent(row)) {
    const omitted = textParts.length;
    if (row.body_text_key) {
      const part = await objectPrefix(
        env.MAIL_ARCHIVE,
        row.body_text_key,
        MAIL_PAGE_LIMITS.textBytes,
      );
      body = part && { ...part, from: "text", omitted };
    } else if (row.body_html_key) {
      const part = await objectPrefix(
        env.MAIL_ARCHIVE,
        row.body_html_key,
        MAIL_PAGE_LIMITS.htmlBytes,
      );
      body = part && {
        text: htmlToText(part.text),
        from: "html",
        truncated: part.truncated,
        omitted,
      };
    } else body = { text: "", from: "text", truncated: false, omitted };
  }
  const html = extractionCurrent(row) && row.body_html_key !== null;
  // The looser sign-in links of the mail page, with their warnings.
  const signIn = await readMailSignInCandidates(env, row.raw_key);
  return {
    ...mailSummary(row),
    ...webFields(row),
    attachments,
    body,
    html,
    sign_in: signIn,
    envelope_to: row.envelope_to,
    relayed: row.forward_reason === "gmail_relay",
  };
}

/**
 * Who sent one mail, for the web client's sender details: its header fields, the SMTP
 * envelope sender and Cloudflare's record at receipt (null for imported mail). `relayed`:
 * Gmail forwarded the mail to fumi, so the envelope, the server and the verdict are of
 * that delivery, not the sender's own.
 */
export async function readMailSender(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
) {
  requireRead(principal);
  const row = await mailRow(env, id);
  const [authentication, bimi, smime] = await Promise.all([
    readMailAuth(env.MAIL_ARCHIVE, row),
    mailBimi(env, row),
    mailSmime(env, row),
  ]);
  return {
    ...mailMetadata(row),
    /** fumi received it itself (Email Routing), not from an import. */
    live: row.source_kind === "email_routing",
    envelope_from: row.envelope_from,
    envelope_to: row.envelope_to,
    relayed: row.forward_reason === "gmail_relay",
    authentication,
    bimi,
    smime,
  };
}

/**
 * The reservations a live mail's HTML states about itself (docs/reservations.md), for the
 * mail page. Only when Cloudflare's verdict at receipt authenticated the From domain: the
 * block shows a flight or an event as fumi's own words would, so mail whose sender is not
 * known shows none, and imported mail has no verdict. The caller leaves out spam. A time
 * the mail states in UTC for a place fumi does not know is given in `timeZone`.
 */
export async function readMailReservations(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  timeZone: string,
): Promise<Reservation[]> {
  requireRead(principal);
  const row = await mailRow(env, id);
  if (row.source_kind !== "email_routing" || !extractionCurrent(row) || !row.body_html_key)
    return [];
  const html = await objectPrefix(
    env.MAIL_ARCHIVE,
    row.body_html_key,
    RESERVATION_LIMITS.htmlBytes,
  );
  if (!html || !mayStateReservations(html.text)) return [];
  // The original is read only for the few mails that can state one, and the data of a
  // sender not authenticated is not parsed.
  const original = await env.MAIL_ARCHIVE.get(row.raw_key);
  const sender = original && (await senderAuthentication(original.body));
  return sender?.domain ? extractReservations(html.text, timeZone) : [];
}
