// The BIMI check of a live mail (ADR 0018, docs/bimi.md): whether its sender's logo shows
// in the web client, decided on arrival from Cloudflare's own `Authentication-Results`,
// the raw From field, DNS (DMARC, the BIMI record) and the mark certificate or logo the
// record names, and kept as it held then. No routing, classifier or owner decision reads
// the result.

import { SENDER_CHECK_LIMITS } from "./sender-check-limits.ts";
import type * as pkijs from "pkijs";
import {
  type CertificateFailure,
  type CertificateSummary,
  type CheckedCrl,
  type Revocation,
  BIMI_CERTIFICATE_LIMITS,
  certificateSha256,
  checkMarkCertificate,
  checkRevocation,
  pemBlocks,
  readCrl,
} from "./bimi-certificate.ts";
import type { BimiRoot } from "./bimi-roots.ts";
import { type DmarcFacts, dmarcFacts, discoverBimi } from "./bimi-dns.ts";
import { bimiLogoKey } from "./bimi-view.ts";
import { type LogoFailure, checkTinyPs, renderLogo } from "./bimi-logo.ts";
import { type ResolveTxt, createDohResolver, singleFromDomain } from "./dkim.ts";
import { type LinkFetchResult, fetchLinkFile } from "../extraction/link-fetch.ts";
import { checkBimiUrl } from "../extraction/link-policy.ts";
import { MAIL_AUTH_LIMITS, cloudflareAuth } from "./mail-auth.ts";
import { logStageError } from "../shared/error-summary.ts";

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

export const BIMI_LIMITS = {
  /** A domain's DNS and fetch results are reused this long.
   * Choice: a changed logo shows the next day, and a sender sees one request a day. */
  domainTtlMs: 24 * 60 * 60 * 1000,
  /** A CRL. It is kept as one list of serial numbers in one D1 value.
   * Platform: such a value has at most 2 MB, and the list takes about as many bytes as the CRL.
   * Measured 2027-01-02: 339 entries at most, some 12 KB. */
  crlBytes: 1024 * 1024,
  /** One fetch: a record's logo, its certificate, or a CRL.
   * Measured 2027-01-02: hosts of certificates answer within 1 s at the 99th percentile. */
  fetchMs: 10_000,
  /** The least time a fetch is started with. Choice: a shorter one would fail the domain. */
  fetchLeastMs: 1_000,
  /** One domain's fetches all end by then. From: the Workflow step allows a minute. */
  domainMs: 40_000,
  /** Live mails received before the check started that one scheduled pass checks.
   * Choice: they wait for nothing, and another pass follows while any are left. */
  backfill: 20,
  /** The scheduled pass leaves fresher mail to its own Workflow step.
   * From: above the tries of that step, two of a minute each. */
  repairAgeMs: 10 * 60 * 1000,
} as const;
/** Sent with every BIMI fetch: two certificate hosts refuse a request without one. */
export const BIMI_USER_AGENT = "fumi-bimi/1 (+https://github.com/risu729/fumi)";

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

/** Whether a check found a logo: all that the mail list shows of it, so a list is told only
 * of such a result (#777). `null` is a mail that was not checked. */
export const bimiHasLogo = (result: BimiResult | null): boolean =>
  result === "vmc" || result === "cmc" || result === "self_asserted";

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

/** One domain check's deadline, and whether a part of it failed only for now. */
interface CheckContext {
  deadline: number;
  temporary: boolean;
}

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
  context: CheckContext,
  url: string,
  maxBytes: number,
  allowHttp = false,
): Promise<Uint8Array | null> {
  const timeoutMs = Math.min(BIMI_LIMITS.fetchMs, context.deadline - runtime.now());
  if (timeoutMs < BIMI_LIMITS.fetchLeastMs) throw new Temporary();
  const result: LinkFetchResult = await fetchLinkFile(url, {
    fetch: runtime.fetch,
    now: runtime.now,
    limits: { maxBytes, timeoutMs },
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
function crlReader(env: BimiEnvironment, runtime: BimiRuntime, context: CheckContext) {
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
      bytes = await fetchBimi(runtime, context, address, BIMI_LIMITS.crlBytes, true);
    } catch {
      // Unchecked for now: the domain's result is kept ten minutes, not a day.
      context.temporary = true;
      return null;
    }
    const crl = bytes && (await readCrl(bytes, issuer, new Date(runtime.now())));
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

/** Checks, draws and stores a logo in R2, before any row names it; its PNG's SHA-256, or
 * the failure. */
async function storeLogo(
  env: BimiEnvironment,
  svg: Uint8Array,
): Promise<{ sha256: string } | { failure: LogoFailure }> {
  const checked = checkTinyPs(svg);
  if (!checked.ok) return { failure: checked.reason };
  const png = await renderLogo(checked.svg);
  if (!png) return { failure: "logo_render" };
  const sha256 = hex(await crypto.subtle.digest("SHA-256", png));
  // R2 refuses bytes of another hash, and keeps an object that is already there.
  await env.MAIL_ARCHIVE.put(bimiLogoKey(sha256), png, {
    sha256,
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "image/png" },
  });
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
    // A failing copy of a leaf (another PEM, a broken chain) never hides the summary of
    // a passing one: only a passing read fills a row kept without one.
    `INSERT INTO bimi_certificates (sha256,pem,summary_json,created_at) VALUES (?,?,?,?)
     ON CONFLICT (sha256) DO UPDATE SET pem=excluded.pem,summary_json=excluded.summary_json
     WHERE bimi_certificates.summary_json IS NULL AND excluded.summary_json IS NOT NULL`,
  )
    .bind(sha256, pem, summary ? JSON.stringify(summary) : null, runtime.now())
    .run();
}

/** The DER SHA-256 of a PEM's first certificate, or of the PEM text when it has none. */
async function pemSha256(pem: string) {
  let first: Uint8Array | undefined;
  try {
    first = pemBlocks(pem)[0];
  } catch {
    // Not base64: the text itself.
  }
  return hex(await crypto.subtle.digest("SHA-256", first ?? new TextEncoder().encode(pem)));
}

/** DNS and fetches for one From domain whose mail passed the per-mail checks. */
async function checkDomain(
  env: BimiEnvironment,
  runtime: BimiRuntime,
  context: CheckContext,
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
    const bytes = await fetchBimi(runtime, context, record.a, BIMI_CERTIFICATE_LIMITS.pemBytes);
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
          crlReader(env, runtime, context),
        );
        result.revocation = revocation.revocation;
        result.revocationCheckedAt = revocation.checkedAt;
        // Its issuer withdrew the mark: no logo, not even the record's own.
        if (revocation.revocation === "revoked")
          return { ...result, result: "certificate_revoked" };
        const logo = await storeLogo(env, checked.certificate.svg);
        if ("failure" in logo) return { ...result, result: logo.failure };
        return { ...result, result: checked.certificate.summary.kind, logoSha256: logo.sha256 };
      }
    }
  }

  // No certificate, or one that failed: the record's own logo, self-asserted (owner,
  // 2026-12-12 04:29 UTC).
  if (record.l === "") return { ...result, result: "no_logo" };
  const svg = await fetchBimi(runtime, context, record.l, BIMI_CERTIFICATE_LIMITS.svgBytes);
  if (!svg) return { ...result, result: "logo_unavailable" };
  const logo = await storeLogo(env, svg);
  if ("failure" in logo) return { ...result, result: logo.failure };
  return { ...result, result: "self_asserted", logoSha256: logo.sha256 };
}

/**
 * The cached result of a From domain, or a fresh one: kept for a day, or ten minutes when
 * a part failed for now (a CRL) or the whole check did (then `check_failed`).
 */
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
  const context: CheckContext = { deadline: now + BIMI_LIMITS.domainMs, temporary: false };
  let fresh: DomainResult;
  try {
    fresh = await checkDomain(env, runtime, context, fromDomain, dmarc);
  } catch (error) {
    await keepDomain(env, fromDomain, failedDomain(dmarc), now + SENDER_CHECK_LIMITS.retryMs);
    throw error;
  }
  await keepDomain(
    env,
    fromDomain,
    fresh,
    now + (context.temporary ? SENDER_CHECK_LIMITS.retryMs : BIMI_LIMITS.domainTtlMs),
  );
  return fresh;
}

const failedDomain = (dmarc: DmarcFacts | null): DomainResult => ({
  result: "check_failed",
  dmarc,
  recordDomain: null,
  certificateSha256: null,
  certificateFailure: null,
  logoSha256: null,
  revocation: null,
  revocationCheckedAt: null,
});

async function keepDomain(
  env: BimiEnvironment,
  fromDomain: string,
  result: DomainResult,
  expiresAt: number,
) {
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO bimi_domains (from_domain,result_json,expires_at) VALUES (?,?,?)
     ON CONFLICT (from_domain) DO UPDATE SET result_json=excluded.result_json,expires_at=excluded.expires_at`,
  )
    .bind(fromDomain, JSON.stringify(result), expiresAt)
    .run();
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
     WHERE s.raw_key=? AND (b.raw_key IS NULL OR (b.result='check_failed' AND b.attempts<?))`,
  )
    .bind(rawKey, SENDER_CHECK_LIMITS.attempts)
    .first<Source>();
  if (!source || source.source_kind !== "email_routing") return null;
  const now = runtime.now();
  // Counted before any work, so a check that never ends (the isolate stopped while
  // drawing, say) still uses up an attempt and a mail is not checked forever.
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO mail_bimi (raw_key,result,checked_at,after_receipt,attempts)
     VALUES (?,'check_failed',?,?,1)
     ON CONFLICT (raw_key) DO UPDATE SET attempts=mail_bimi.attempts+1,checked_at=excluded.checked_at
     WHERE mail_bimi.result='check_failed'`,
  )
    .bind(rawKey, now, source.before_start === 1 ? 1 : 0)
    .run();
  const done = async (row: Parameters<typeof writeMail>[3]) => {
    await writeMail(env, rawKey, now, row, source.before_start === 1);
    return row.result;
  };
  // Cloudflare judged Gmail's delivery, not the sender's.
  if (source.forward_reason === "gmail_relay") return done({ result: "forwarded" });

  const object = await env.MAIL_ARCHIVE.get(rawKey, {
    range: { offset: 0, length: MAIL_AUTH_LIMITS.headerBytes },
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
    // Today's DNS decides, even when the domain's result is cached.
    if (!dmarc?.enforced) return await done({ result: "dmarc_not_enforced", fromDomain, dmarc });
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
  } catch (error) {
    // DNS, a fetch or the store failed for now: kept for the scheduled pass (the domain is
    // asked again after ten minutes, see domainResult). A sender's host that does not answer
    // is no fault of fumi's.
    if (!(error instanceof Temporary)) logStageError("mail_bimi", "deferred", error);
    return done({ result: "check_failed", fromDomain });
  }
}

/** When a check that failed for now may be tried again; null without one. */
export async function bimiRetryAt(db: D1Database, rawKey: string): Promise<number | null> {
  return db
    .prepare(
      `SELECT checked_at+${SENDER_CHECK_LIMITS.retryMs} AS due FROM mail_bimi
        WHERE raw_key=? AND result='check_failed' AND attempts<${SENDER_CHECK_LIMITS.attempts}`,
    )
    .bind(rawKey)
    .first<number>("due");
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
): Promise<{ checked: number; failed: number; backfilled: number; late?: boolean }> {
  const now = runtime.now();
  const retry = `(b.raw_key IS NULL OR (b.result='check_failed' AND b.attempts<${SENDER_CHECK_LIMITS.attempts} AND b.checked_at<?))`;
  // COALESCE(received_at,'') lets archive_sources_search_kind_order serve both reads.
  const recent = await env.MAIL_CATALOG.prepare(
    `SELECT s.raw_key FROM bimi_settings t CROSS JOIN archive_sources s
       LEFT JOIN mail_bimi b ON b.raw_key=s.raw_key
     WHERE t.id=1 AND s.source_kind='email_routing' AND s.raw_state='present'
       AND COALESCE(s.received_at,'')>=MAX(t.started_at,?) AND COALESCE(s.received_at,'')<?
       AND ${retry}
     ORDER BY COALESCE(s.received_at,'') DESC LIMIT ?`,
  )
    .bind(
      new Date(now - SENDER_CHECK_LIMITS.repairWindowMs).toISOString(),
      new Date(now - BIMI_LIMITS.repairAgeMs).toISOString(),
      now - SENDER_CHECK_LIMITS.retryMs,
      SENDER_CHECK_LIMITS.repair,
    )
    .all<{ raw_key: string }>();
  const older = await env.MAIL_CATALOG.prepare(
    `SELECT s.raw_key FROM bimi_settings t CROSS JOIN archive_sources s
       LEFT JOIN mail_bimi b ON b.raw_key=s.raw_key
     WHERE t.id=1 AND t.backfilled_at IS NULL AND s.source_kind='email_routing'
       AND s.raw_state='present' AND COALESCE(s.received_at,'')<t.started_at
       AND ${retry}
     ORDER BY COALESCE(s.received_at,'') DESC LIMIT ?`,
  )
    .bind(now - SENDER_CHECK_LIMITS.retryMs, BIMI_LIMITS.backfill)
    .all<{ raw_key: string }>();
  if (older.results.length === 0)
    await env.MAIL_CATALOG.prepare(
      `UPDATE bimi_settings SET backfilled_at=? WHERE id=1 AND backfilled_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM archive_sources s LEFT JOIN mail_bimi b ON b.raw_key=s.raw_key
           WHERE s.source_kind='email_routing' AND s.raw_state='present'
             AND COALESCE(s.received_at,'')<bimi_settings.started_at
             AND (b.raw_key IS NULL OR (b.result='check_failed' AND b.attempts<?)))`,
    )
      .bind(new Date(now).toISOString(), SENDER_CHECK_LIMITS.attempts)
      .run();
  let checked = 0;
  let failed = 0;
  let backfilled = 0;
  let late = false;
  for (const [index, row] of [...recent.results, ...older.results].entries()) {
    // The rest waits for the next pass.
    if (runtime.now() - now > SENDER_CHECK_LIMITS.passMs) {
      late = true;
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- A few dozen, sharing the domain cache.
    const result = await checkMailBimi(env, row.raw_key, runtime).catch(() => "check_failed");
    if (result === "check_failed") failed++;
    else if (index < recent.results.length) checked++;
    else backfilled++;
  }
  return { checked, failed, backfilled, ...(late && { late }) };
}
