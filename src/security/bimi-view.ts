// What fumi shows of a mail's BIMI check (ADR 0018 decisions 4 and 5, docs/bimi.md): the
// logo route, and the record of one mail as the web client and `read_messages` show it. The
// check itself is src/security/bimi.ts; this module only reads what that stored, so the web
// client never loads the certificate or SVG code.

import { HttpError } from "../shared/auth.ts";
import type { CertificateSummary } from "./bimi-certificate.ts";
import type { MailBimi } from "../shared/mail-facts.ts";

/** A logo drawn by the check, by its PNG's SHA-256. */
export const bimiLogoPath = (sha256: string) => `/api/web/bimi/${sha256}.png`;

/** Where that PNG is in `MAIL_ARCHIVE`. */
export const bimiLogoKey = (sha256: string) => `derived/bimi-v1/logo/${sha256}.png`;

/** SQL of the logo a mail's row shows, for an archive source aliased `alias`. */
export const bimiLogoSql = (alias: string) =>
  `(SELECT mb.logo_sha256 FROM mail_bimi mb WHERE mb.raw_key=${alias}.raw_key)`;

const BIMI_VIEW_LIMITS = {
  /** Domains of a certificate shown, the first ones; the rest are counted.
   * Choice: what fits beside the logo. */
  domains: 10,
} as const;

/**
 * One logo as an image of fumi's own pages: never rendered as a document, cached for a
 * year (its address is its content's hash).
 */
export async function bimiLogoResponse(
  archive: R2Bucket,
  sha256: string,
  head: boolean,
): Promise<Response> {
  const key = bimiLogoKey(sha256);
  const object = head ? null : await archive.get(key);
  const logo = head ? await archive.head(key) : object;
  if (!logo) throw new HttpError(404, "not_found");
  return new Response(object?.body ?? null, {
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(logo.size),
      "Content-Disposition": "attachment",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "private, max-age=31536000, immutable",
    },
  });
}

interface BimiRow {
  result: string;
  record_domain: string | null;
  certificate_failure: string | null;
  logo_sha256: string | null;
  revocation: "good" | "revoked" | "unchecked" | null;
  checked_at: number;
  after_receipt: number;
  summary_json: string | null;
}

const KINDS = new Set(["vmc", "cmc", "self_asserted"]);

/**
 * The BIMI record of one mail as it was checked, with its certificate's summary only when
 * that certificate counted for this mail (a failing one, such as another domain's
 * certificate or one expired by then, shows none of its facts: the summary is kept per
 * leaf, filled by any passing read); null when the mail has none (imported, not checked
 * yet, or a check still failing for now, which says nothing).
 */
export async function readMailBimi(db: D1Database, rawKey: string): Promise<MailBimi | null> {
  const row = await db
    .prepare(
      `SELECT mb.result,mb.record_domain,mb.certificate_failure,mb.logo_sha256,mb.revocation,
         mb.checked_at,mb.after_receipt,c.summary_json
       FROM mail_bimi mb LEFT JOIN bimi_certificates c
         ON c.sha256=mb.certificate_sha256 AND mb.certificate_failure IS NULL
       WHERE mb.raw_key=? AND mb.result<>'check_failed'`,
    )
    .bind(rawKey)
    .first<BimiRow>();
  if (!row) return null;
  const summary = row.summary_json ? (JSON.parse(row.summary_json) as CertificateSummary) : null;
  return {
    result: row.result,
    kind: KINDS.has(row.result) ? (row.result as MailBimi["kind"]) : null,
    logo: row.logo_sha256 ? bimiLogoPath(row.logo_sha256) : null,
    recordDomain: row.record_domain,
    checkedAt: new Date(row.checked_at).toISOString(),
    afterReceipt: row.after_receipt === 1,
    certificateFailure: row.certificate_failure,
    revocation: row.revocation,
    certificate: summary && {
      kind: summary.kind,
      markType: summary.markType,
      holder: summary.holder,
      country: summary.country,
      trademarkOffice: summary.trademarkOffice,
      trademarkCountry: summary.trademarkCountry,
      trademarkNumber: summary.trademarkNumber,
      priorUseEvidence: summary.priorUseEvidence,
      issuer: summary.issuer,
      root: summary.root,
      notAfter: summary.notAfter,
      domains: summary.domains.slice(0, BIMI_VIEW_LIMITS.domains),
      moreDomains: Math.max(0, summary.domains.length - BIMI_VIEW_LIMITS.domains),
    },
  };
}

/** The record as `read_messages` carries it (ADR 0018 decision 5), in its snake case. */
export function bimiForMcp(bimi: MailBimi | null) {
  if (!bimi) return null;
  const certificate = bimi.certificate;
  return {
    result: bimi.result,
    kind: bimi.kind,
    record_domain: bimi.recordDomain,
    certificate_failure: bimi.certificateFailure,
    holder: certificate?.holder ?? null,
    mark_type: certificate?.markType ?? null,
    trademark:
      certificate && (certificate.trademarkOffice || certificate.trademarkNumber)
        ? {
            office: certificate.trademarkOffice,
            country: certificate.trademarkCountry,
            number: certificate.trademarkNumber,
          }
        : null,
    issuer: certificate?.issuer ?? null,
    not_after: certificate?.notAfter ?? null,
    revocation: bimi.revocation,
    checked_at: bimi.checkedAt,
    after_receipt: bimi.afterReceipt,
  };
}
