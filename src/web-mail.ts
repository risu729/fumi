// Mail for the web client's screens (ADR 0013, docs/web-client.md): the functions the
// Worker binds to the request's principal and hands to the server functions.
import * as v from "valibot";
import { CURRENT_EXTRACTION_SQL, listLiveMail, type MailReadEnvironment } from "./mail-read.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";
import type { MailListResult, MailListRow, WebMail } from "./web-context.ts";

export const WEB_MAIL_LIMITS = {
  /** Rows of one page of the list. */
  rows: 50,
  /** Characters of a page position; the ones the list gives out are far shorter. */
  pageCharacters: 400,
} as const;

// Extraction metadata is JSON built from the mail's headers: every field is checked
// before it reaches a screen.
const text = v.fallback(v.nullable(v.string()), null);
// The header fields of the identity row (ADR 0007) carry an address without a name.
const address = v.fallback(
  v.nullable(v.object({ name: v.optional(text, null), address: text })),
  null,
);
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

// A position in the list: the time and ID of the last row of the page before, as
// base64url JSON. It is the caller's text (the address bar), so it is checked.
const positionSchema = v.strictTuple([
  v.pipe(v.string(), v.maxLength(64)),
  v.pipe(v.string(), v.regex(/^mail_[a-zA-Z0-9-]{1,128}$/)),
]);
const base64url = {
  encode: (value: string) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(value)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", ""),
  decode: (value: string) =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (character) =>
        character.charCodeAt(0),
      ),
    ),
};
function position(page: string): { time: string; id: string } | null {
  if (page.length > WEB_MAIL_LIMITS.pageCharacters || !/^[A-Za-z0-9_-]+$/.test(page)) return null;
  try {
    const [time, id] = v.parse(positionSchema, JSON.parse(base64url.decode(page)));
    return { time, id };
  } catch {
    return null;
  }
}

async function list(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  page: string | null,
  timeZone: string,
  now: () => number,
): Promise<MailListResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  const before = page === null ? null : position(page);
  if (page !== null && !before) return { status: "page_gone" };
  // One more than a page shows, to know whether older mail exists.
  const found = await listLiveMail(env, principal, { limit: WEB_MAIL_LIMITS.rows + 1, before });
  const mails = found.slice(0, WEB_MAIL_LIMITS.rows);
  const preview = await previews(
    env,
    mails.map((mail) => mail.id),
  );
  const rows = mails.map((mail): MailListRow => {
    const metadata = v.parse(metadataSchema, mail.metadata);
    const to = metadata.to.flatMap((entry) => (entry?.address ? [entry.address] : []));
    return {
      id: mail.id,
      receivedAt: mail.received_at,
      from: metadata.from?.name || metadata.from?.address || null,
      to: to[0] === undefined ? null : { address: to[0], others: to.length - 1 },
      subject: metadata.subject,
      preview: preview.get(mail.id) ?? null,
    };
  });
  const last = mails.at(-1);
  return {
    status: "ready",
    rows,
    older:
      found.length > mails.length && last
        ? base64url.encode(JSON.stringify([last.received_at ?? "", last.id]))
        : null,
    now: now(),
    timeZone,
  };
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
  return {
    async list(page) {
      try {
        return await list(env, principal, page, timeZone, now);
      } catch (error) {
        // A thrown error would reach the browser with its message, which can quote the
        // catalog's rows or SQL. The screen gets a state instead, and the log the name.
        console.error(
          JSON.stringify({
            event: "web_mail_list_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
  };
}
