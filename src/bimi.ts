// The BIMI check of a live mail (ADR 0018, docs/bimi.md): whether its sender's logo shows
// in the web client, decided on arrival from Cloudflare's own `Authentication-Results`,
// the raw From field, DNS (DMARC, the BIMI record) and the mark certificate or logo the
// record names, and kept as it held then. No routing, classifier or owner decision reads
// the result.

import type * as pkijs from "pkijs";
import {
  type CertificateFailure,
  type CertificateSummary,
  type CheckedCrl,
  type Revocation,
  BIMI_PEM_MAX_BYTES,
  BIMI_SVG_MAX_BYTES,
  certificateSha256,
  checkMarkCertificate,
  checkRevocation,
  pemBlocks,
  readCrl,
} from "./bimi-certificate.ts";
import type { BimiRoot } from "./bimi-roots.ts";
import { type DmarcFacts, dmarcFacts, discoverBimi } from "./bimi-dns.ts";
import { type LogoFailure, checkTinyPs, renderLogo } from "./bimi-logo.ts";
import { type ResolveTxt, createDohResolver, singleFromDomain } from "./dkim.ts";
import { type LinkFetchResult, fetchLinkFile } from "./link-fetch.ts";
import { checkBimiUrl } from "./link-policy.ts";
import { MAIL_AUTH_HEADER_BYTES, cloudflareAuth } from "./mail-auth.ts";

export interface BimiEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}

export interface BimiRuntime {
  resolveTxt: ResolveTxt;
  fetch: typeof fetch;
  now: () => number;
  /** Trusted mark certificate roots; the pinned ones by default. Tests give their own. */
  roots?: readonly Pick<BimiRoot, "name" | "pem">[];
}

/** A domain's DNS and fetch results are reused this long. */
export const BIMI_DOMAIN_TTL_MS = 24 * 60 * 60 * 1000;
/** After a temporary failure, the domain is asked again after this long. */
export const BIMI_RETRY_MS = 10 * 60 * 1000;
/** A CRL is at most this large. */
const CRL_MAX_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const FETCH_REDIRECTS = 5;
/** Sent with every BIMI fetch: two certificate hosts refuse a request without one. */
export const BIMI_USER_AGENT = "fumi-bimi/1 (+https://github.com/risu729/fumi)";
/** Mails the scheduled pass checks or retries at once. */
export const BIMI_REPAIR_LIMIT = 5;
/** Live mails received before the check started that one scheduled pass checks. */
export const BIMI_BACKFILL_LIMIT = 40;
/** A temporary failure is retried for this long after receipt. */
const BIMI_REPAIR_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

export type BimiResult =
  | "vmc"
  | "cmc"
  | "self_asserted"
  | "forwarded"
  | "no_authentication"
  | "from_unusable"
  | "dmarc_not_pass"
  | "not_aligned"
  | "dmarc_not_enforced"
  | "no_record"
  | "declined"
  | "ambiguous_record"
  | "no_logo"
  | "certificate_revoked"
  | LogoFailure
  | "logo_unavailable"
  | "check_failed";

/** What one From domain's DNS and fetches gave, cached for a day. */
interface DomainResult {
  result: BimiResult;
  dmarc: DmarcFacts | null;
  recordDomain: string | null;
  certificateSha256: string | null;
  certificateFailure: CertificateFailure | "certificate_unavailable" | null;
  logoSha256: string | null;
  revocation: Revocation | null;
  revocationCheckedAt: string | null;
}

class Temporary extends Error {}

/** The production runtime: DNS over HTTPS (cached in the isolate) and the global fetch. */
let resolver: ResolveTxt | null = null;
export function bimiRuntime(): BimiRuntime {
  resolver ??= createDohResolver();
  return { resolveTxt: resolver, fetch: (input, init) => fetch(input, init), now: Date.now };
}

const hex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** A fetch under the BIMI policy; network trouble and 5xx are temporary, others final. */
async function fetchBimi(
  runtime: BimiRuntime,
  url: string,
  maxBytes: number,
  allowHttp = false,
): Promise<Uint8Array | null> {
  const result: LinkFetchResult = await fetchLinkFile(url, {
    fetch: runtime.fetch,
    now: runtime.now,
    limits: { maxBytes, timeoutMs: FETCH_TIMEOUT_MS, maxRedirects: FETCH_REDIRECTS },
    userAgent: BIMI_USER_AGENT,
    check: (next) => checkBimiUrl(next, { allowHttp }),
  });
  if (result.ok) return result.bytes;
  if (
    result.outcome === "network_error" ||
    result.outcome === "timeout" ||
    /^http_(?:5\d\d|429|408)$/.test(result.outcome)
  )
    throw new Temporary();
  return null;
}

/** A CRL of `address` signed by `issuer`, from D1 while fresh, else fetched and kept. */
function crlReader(env: BimiEnvironment, runtime: BimiRuntime) {
  return async (address: string, issuer: pkijs.Certificate): Promise<CheckedCrl | null> => {
    const issuerSha = await certificateSha256(issuer);
    const nowIso = new Date(runtime.now()).toISOString();
    const kept = await env.MAIL_CATALOG.prepare(
      "SELECT serials_json,this_update,next_update FROM bimi_crls WHERE url=? AND issuer_sha256=? AND next_update>?",
    )
      .bind(address, issuerSha, nowIso)
      .first<{ serials_json: string; this_update: string; next_update: string }>();
    if (kept)
      return {
        issuer: issuerSha,
        serials: JSON.parse(kept.serials_json) as string[],
        thisUpdate: kept.this_update,
        nextUpdate: kept.next_update,
      };
    let bytes: Uint8Array | null;
    try {
      bytes = await fetchBimi(runtime, address, CRL_MAX_BYTES, true);
    } catch {
      return null;
    }
    const crl = bytes && (await readCrl(bytes, issuer));
    if (!crl) return null;
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO bimi_crls (url,issuer_sha256,serials_json,this_update,next_update,fetched_at)
       VALUES (?,?,?,?,?,?) ON CONFLICT (url,issuer_sha256) DO UPDATE SET
       serials_json=excluded.serials_json,this_update=excluded.this_update,
       next_update=excluded.next_update,fetched_at=excluded.fetched_at`,
    )
      .bind(
        address,
        issuerSha,
        JSON.stringify(crl.serials),
        crl.thisUpdate,
        crl.nextUpdate,
        runtime.now(),
      )
      .run();
    return crl;
  };
}

/** Checks, draws and stores a logo; its PNG's SHA-256, or the failure. */
async function storeLogo(
  env: BimiEnvironment,
  runtime: BimiRuntime,
  svg: Uint8Array,
): Promise<{ sha256: string } | { failure: LogoFailure }> {
  const checked = checkTinyPs(svg);
  if (!checked.ok) return { failure: checked.reason };
  const png = await renderLogo(checked.svg);
  if (!png) return { failure: "logo_render" };
  const sha256 = hex(await crypto.subtle.digest("SHA-256", png));
  await env.MAIL_CATALOG.prepare(
    "INSERT INTO bimi_logos (sha256,png,created_at) VALUES (?,?,?) ON CONFLICT (sha256) DO NOTHING",
  )
    .bind(sha256, png, runtime.now())
    .run();
  return { sha256 };
}

async function storeCertificate(
  env: BimiEnvironment,
  runtime: BimiRuntime,
  sha256: string,
  pem: string,
  summary: CertificateSummary | null,
) {
  await env.MAIL_CATALOG.prepare(
    "INSERT INTO bimi_certificates (sha256,pem,summary_json,created_at) VALUES (?,?,?,?) ON CONFLICT (sha256) DO NOTHING",
  )
    .bind(sha256, pem, summary ? JSON.stringify(summary) : null, runtime.now())
    .run();
}

/** The DER SHA-256 of a PEM's first certificate, or of the PEM text when it has none. */
async function pemSha256(pem: string) {
  const first = pemBlocks(pem)[0];
  return hex(await crypto.subtle.digest("SHA-256", first ?? new TextEncoder().encode(pem)));
}

/** DNS and fetches for one From domain whose mail passed the per-mail checks. */
async function checkDomain(
  env: BimiEnvironment,
  runtime: BimiRuntime,
  fromDomain: string,
  dmarc: DmarcFacts,
): Promise<DomainResult> {
  const base: DomainResult = {
    result: "no_record",
    dmarc,
    recordDomain: null,
    certificateSha256: null,
    certificateFailure: null,
    logoSha256: null,
    revocation: null,
    revocationCheckedAt: null,
  };
  if (!dmarc.enforced) return { ...base, result: "dmarc_not_enforced" };
  const discovery = await discoverBimi(runtime.resolveTxt, fromDomain, dmarc.organizationalDomain);
  if (discovery.kind === "none") return base;
  if (discovery.kind === "declined")
    return { ...base, result: "declined", recordDomain: discovery.domain };
  if (discovery.kind === "ambiguous")
    return { ...base, result: "ambiguous_record", recordDomain: discovery.domain };
  const { record } = discovery;
  const result: DomainResult = { ...base, recordDomain: record.domain };
  const now = new Date(runtime.now());

  if (record.a !== "") {
    const bytes = await fetchBimi(runtime, record.a, BIMI_PEM_MAX_BYTES);
    if (!bytes) result.certificateFailure = "certificate_unavailable";
    else {
      const pem = new TextDecoder().decode(bytes);
      const checked = await checkMarkCertificate(
        pem,
        [fromDomain, record.domain, dmarc.organizationalDomain],
        now,
        runtime.roots,
      );
      result.certificateSha256 = await pemSha256(pem);
      await storeCertificate(
        env,
        runtime,
        result.certificateSha256,
        pem,
        checked.ok ? checked.certificate.summary : null,
      );
      if (!checked.ok) result.certificateFailure = checked.reason;
      else {
        const revocation = await checkRevocation(
          checked.certificate.path,
          now,
          crlReader(env, runtime),
        );
        result.revocation = revocation.revocation;
        result.revocationCheckedAt = revocation.checkedAt;
        // Its issuer withdrew the mark: no logo, not even the record's own.
        if (revocation.revocation === "revoked")
          return { ...result, result: "certificate_revoked" };
        const logo = await storeLogo(env, runtime, checked.certificate.svg);
        if ("failure" in logo) return { ...result, result: logo.failure };
        return { ...result, result: checked.certificate.summary.kind, logoSha256: logo.sha256 };
      }
    }
  }

  // No certificate, or one that failed: the record's own logo, self-asserted (owner,
  // 2026-12-12 04:29 UTC).
  if (record.l === "") return { ...result, result: "no_logo" };
  const svg = await fetchBimi(runtime, record.l, BIMI_SVG_MAX_BYTES);
  if (!svg) return { ...result, result: "logo_unavailable" };
  const logo = await storeLogo(env, runtime, svg);
  if ("failure" in logo) return { ...result, result: logo.failure };
  return { ...result, result: "self_asserted", logoSha256: logo.sha256 };
}

/** The cached result of a From domain, or a fresh one (kept for a day, or ten minutes). */
async function domainResult(
  env: BimiEnvironment,
  runtime: BimiRuntime,
  fromDomain: string,
  dmarc: DmarcFacts,
): Promise<DomainResult> {
  const now = runtime.now();
  const cached = await env.MAIL_CATALOG.prepare(
    "SELECT result_json FROM bimi_domains WHERE from_domain=? AND expires_at>?",
  )
    .bind(fromDomain, now)
    .first<{ result_json: string }>();
  if (cached) return JSON.parse(cached.result_json) as DomainResult;
  const fresh = await checkDomain(env, runtime, fromDomain, dmarc);
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO bimi_domains (from_domain,result_json,expires_at) VALUES (?,?,?)
     ON CONFLICT (from_domain) DO UPDATE SET result_json=excluded.result_json,expires_at=excluded.expires_at`,
  )
    .bind(fromDomain, JSON.stringify(fresh), now + BIMI_DOMAIN_TTL_MS)
    .run();
  return fresh;
}

/** `header.d` or the SPF domain under the From domain's organizational domain. */
const underOrganization = (domain: string | undefined, organizational: string) =>
  domain !== undefined && (domain === organizational || domain.endsWith(`.${organizational}`));

interface Source {
  source_kind: string;
  forward_reason: string | null;
  before_start: number;
}

async function writeMail(
  env: BimiEnvironment,
  rawKey: string,
  now: number,
  row: Partial<DomainResult> & { result: BimiResult; fromDomain?: string | null },
  afterReceipt: boolean,
) {
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO mail_bimi (raw_key,result,from_domain,record_domain,certificate_sha256,
       certificate_failure,logo_sha256,revocation,dmarc_json,checked_at,revocation_checked_at,
       after_receipt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (raw_key) DO UPDATE SET result=excluded.result,from_domain=excluded.from_domain,
       record_domain=excluded.record_domain,certificate_sha256=excluded.certificate_sha256,
       certificate_failure=excluded.certificate_failure,logo_sha256=excluded.logo_sha256,
       revocation=excluded.revocation,dmarc_json=excluded.dmarc_json,checked_at=excluded.checked_at,
       revocation_checked_at=excluded.revocation_checked_at,after_receipt=excluded.after_receipt
     WHERE mail_bimi.result='check_failed'`,
  )
    .bind(
      rawKey,
      row.result,
      row.fromDomain ?? null,
      row.recordDomain ?? null,
      row.certificateSha256 ?? null,
      row.certificateFailure ?? null,
      row.logoSha256 ?? null,
      row.revocation ?? null,
      row.dmarc ? JSON.stringify(row.dmarc) : null,
      now,
      row.revocationCheckedAt ?? null,
      afterReceipt ? 1 : 0,
    )
    .run();
}

/**
 * Checks one live mail and keeps the result in `mail_bimi`. Imported mail is skipped
 * (no row); a mail already checked is not checked again, except a temporary failure.
 * Returns the result, or null when nothing was checked.
 */
export async function checkMailBimi(
  env: BimiEnvironment,
  rawKey: string,
  runtime: BimiRuntime = bimiRuntime(),
): Promise<BimiResult | null> {
  const source = await env.MAIL_CATALOG.prepare(
    `SELECT s.source_kind,CASE WHEN json_valid(s.receipt_snapshot)
       THEN json_extract(s.receipt_snapshot,'$.forward.reason') END AS forward_reason,
       COALESCE(s.received_at<(SELECT started_at FROM bimi_settings WHERE id=1),0) AS before_start
     FROM archive_sources s LEFT JOIN mail_bimi b ON b.raw_key=s.raw_key
     WHERE s.raw_key=? AND (b.raw_key IS NULL OR b.result='check_failed')`,
  )
    .bind(rawKey)
    .first<Source>();
  if (!source || source.source_kind !== "email_routing") return null;
  const now = runtime.now();
  const done = async (row: Parameters<typeof writeMail>[3]) => {
    await writeMail(env, rawKey, now, row, source.before_start === 1);
    return row.result;
  };
  // Cloudflare judged Gmail's delivery, not the sender's.
  if (source.forward_reason === "gmail_relay") return done({ result: "forwarded" });

  const object = await env.MAIL_ARCHIVE.get(rawKey, {
    range: { offset: 0, length: MAIL_AUTH_HEADER_BYTES },
  });
  if (!object) return done({ result: "no_authentication" });
  const bytes = new Uint8Array(await object.arrayBuffer());
  const auth = cloudflareAuth(new TextDecoder().decode(bytes), object.size <= bytes.byteLength);
  if (!auth.found) return done({ result: "no_authentication" });
  const fromDomain = singleFromDomain(bytes);
  if (!fromDomain) return done({ result: "from_unusable" });
  const dmarcPass = auth.results.some(
    (item) =>
      item.method === "dmarc" &&
      item.result === "pass" &&
      item.properties["header.from"] === fromDomain,
  );
  if (!dmarcPass) return done({ result: "dmarc_not_pass", fromDomain });

  try {
    const dmarc = await dmarcFacts(runtime.resolveTxt, fromDomain);
    if (!dmarc) return await done({ result: "dmarc_not_enforced", fromDomain });
    // DMARC relaxed alignment, judged by fumi in Cloudflare's own results: `dmarc=pass`
    // alone can rest on ARC or a local override.
    const organizational = dmarc.organizationalDomain;
    const aligned = auth.results.some(
      (item) =>
        item.result === "pass" &&
        ((item.method === "dkim" &&
          underOrganization(item.properties["header.d"], organizational)) ||
          (item.method === "spf" &&
            underOrganization(item.properties["smtp.mailfrom"], organizational))),
    );
    if (!aligned) return await done({ result: "not_aligned", fromDomain, dmarc });
    const domain = await domainResult(env, runtime, fromDomain, dmarc);
    return await done({ ...domain, dmarc, fromDomain });
  } catch {
    // DNS or a fetch failed for now: kept for the scheduled pass, and the domain is
    // asked again after ten minutes rather than a day.
    await env.MAIL_CATALOG.prepare(
      "UPDATE bimi_domains SET expires_at=MIN(expires_at,?) WHERE from_domain=?",
    )
      .bind(now + BIMI_RETRY_MS, fromDomain)
      .run();
    return done({ result: "check_failed", fromDomain });
  }
}

/**
 * The scheduled pass: live mail received since the check started that has no record and
 * temporary failures of the last two days, a few at a time; then live mail received
 * before the check started, newest first (owner, 2026-12-12 04:42 UTC), recorded as
 * checked after receipt.
 */
export async function repairMailBimi(
  env: BimiEnvironment,
  runtime: BimiRuntime = bimiRuntime(),
): Promise<{ checked: number; failed: number; backfilled: number }> {
  const now = runtime.now();
  // COALESCE(received_at,'') lets archive_sources_search_kind_order serve both reads.
  const recent = await env.MAIL_CATALOG.prepare(
    `SELECT s.raw_key FROM bimi_settings t CROSS JOIN archive_sources s
       LEFT JOIN mail_bimi b ON b.raw_key=s.raw_key
     WHERE t.id=1 AND s.source_kind='email_routing' AND s.raw_state='present'
       AND COALESCE(s.received_at,'')>=MAX(t.started_at,?)
       AND (b.raw_key IS NULL OR (b.result='check_failed' AND b.checked_at<?))
     ORDER BY COALESCE(s.received_at,'') DESC LIMIT ?`,
  )
    .bind(
      new Date(now - BIMI_REPAIR_WINDOW_MS).toISOString(),
      now - BIMI_RETRY_MS,
      BIMI_REPAIR_LIMIT,
    )
    .all<{ raw_key: string }>();
  const older = await env.MAIL_CATALOG.prepare(
    `SELECT s.raw_key FROM bimi_settings t CROSS JOIN archive_sources s
       LEFT JOIN mail_bimi b ON b.raw_key=s.raw_key
     WHERE t.id=1 AND t.backfilled_at IS NULL AND s.source_kind='email_routing'
       AND s.raw_state='present' AND COALESCE(s.received_at,'')<t.started_at
       AND (b.raw_key IS NULL OR (b.result='check_failed' AND b.checked_at<?))
     ORDER BY COALESCE(s.received_at,'') DESC LIMIT ?`,
  )
    .bind(now - BIMI_RETRY_MS, BIMI_BACKFILL_LIMIT)
    .all<{ raw_key: string }>();
  if (older.results.length === 0)
    await env.MAIL_CATALOG.prepare(
      `UPDATE bimi_settings SET backfilled_at=? WHERE id=1 AND backfilled_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM archive_sources s LEFT JOIN mail_bimi b ON b.raw_key=s.raw_key
           WHERE s.source_kind='email_routing' AND s.raw_state='present'
             AND COALESCE(s.received_at,'')<bimi_settings.started_at
             AND (b.raw_key IS NULL OR b.result='check_failed'))`,
    )
      .bind(new Date(now).toISOString())
      .run();
  let checked = 0;
  let failed = 0;
  let backfilled = 0;
  for (const [index, row] of [...recent.results, ...older.results].entries()) {
    // oxlint-disable-next-line no-await-in-loop -- A few dozen, sharing the domain cache.
    const result = await checkMailBimi(env, row.raw_key, runtime).catch(() => "check_failed");
    if (result === "check_failed") failed++;
    else if (index < recent.results.length) checked++;
    else backfilled++;
  }
  return { checked, failed, backfilled };
}
