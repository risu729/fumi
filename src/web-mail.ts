// Mail for the web client's screens (ADR 0013, docs/web-client.md): the functions the
// Worker binds to the request's principal and hands to the server functions.
import * as v from "valibot";
import {
  CURRENT_EXTRACTION_SQL,
  MailReadError,
  searchMail,
  type MailReadEnvironment,
} from "./mail-read.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";
import type { MailListResult, MailListRow, WebMail } from "./web-context.ts";

export const WEB_MAIL_LIMITS = {
  /** Rows of one page of the list. */
  rows: 50,
  /** Characters of a page position; the ones the list gives out are far shorter. */
  pageCharacters: 2000,
} as const;

// Extraction metadata is JSON built from the mail's headers: every field is checked
// before it reaches a screen.
const text = v.fallback(v.nullable(v.string()), null);
const address = v.fallback(v.nullable(v.object({ name: text, address: text })), null);
const metadataSchema = v.fallback(
  v.object({
    subject: text,
    from: address,
    to: v.fallback(v.array(address), []),
  }),
  { subject: null, from: null, to: [] },
);

/** The previews of live mail by message ID, only from rows of the current extraction. */
async function previews(env: MailReadEnvironment, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const { results } = await env.MAIL_CATALOG.prepare(
    // The unary `+` keeps SQLite on the external_id index instead of reading every
    // source of the kind.
    `SELECT s.external_id,p.preview FROM archive_sources s
     CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.extractor_version='mime-v1'
     CROSS JOIN mail_previews p ON p.raw_key=e.raw_key AND p.manifest_key=e.manifest_key
     WHERE s.external_id IN (SELECT value FROM json_each(?)) AND +s.source_kind='email_routing'
       AND ${CURRENT_EXTRACTION_SQL} AND p.preview IS NOT NULL`,
  )
    .bind(JSON.stringify(ids.map((id) => id.slice("mail_".length))))
    .all<{ external_id: string; preview: string }>();
  return new Map(results.map((row) => [`mail_${row.external_id}`, row.preview]));
}

async function list(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  page: string | null,
  timeZone: string,
  now: () => number,
): Promise<MailListResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  if (page !== null && (page === "" || page.length > WEB_MAIL_LIMITS.pageCharacters))
    return { status: "page_gone" };
  let found: Awaited<ReturnType<typeof searchMail>>;
  try {
    // Live mail, one row per original: two deliveries of one message to two addresses
    // are two rows, each with its own To address.
    found = await searchMail(env, principal, {
      archive_source: "email_routing",
      expand_copies: true,
      max_results: WEB_MAIL_LIMITS.rows,
      ...(page === null ? {} : { next_page_token: page }),
    });
  } catch (error) {
    // A position from the address bar that this list never gave out.
    if (
      error instanceof MailReadError &&
      (error.code === "invalid_page_token" || error.code === "page_query_mismatch")
    )
      return { status: "page_gone" };
    throw error;
  }
  const preview = await previews(
    env,
    found.emails.map((mail) => mail.id),
  );
  const rows = found.emails.map((mail): MailListRow => {
    const metadata = v.parse(metadataSchema, "metadata" in mail ? mail.metadata : null);
    const to = metadata.to.flatMap((entry) => (entry?.address ? [entry.address] : []));
    return {
      id: mail.id,
      receivedAt: "received_at" in mail ? mail.received_at : null,
      from: metadata.from?.name || metadata.from?.address || null,
      to: to[0] === undefined ? null : { address: to[0], others: to.length - 1 },
      subject: metadata.subject,
      preview: preview.get(mail.id) ?? null,
    };
  });
  return { status: "ready", rows, older: found.next_page_token, now: now(), timeZone };
}

/** The time zone to show times in: the one Cloudflare derives for the request, or UTC. */
export function requestTimeZone(request: Request): string {
  const zone = (request.cf as { timezone?: unknown } | undefined)?.timezone;
  if (typeof zone !== "string") return "UTC";
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

/** The functions the web client's server code gets for this request's principal. */
export function webMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  timeZone: string,
  now: () => number = Date.now,
): WebMail {
  return { list: (page) => list(env, principal, page, timeZone, now) };
}
