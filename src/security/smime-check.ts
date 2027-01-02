// The S/MIME check of an archived mail (ADR 0024, docs/smime.md), live or imported: run
// by a step of the enrichment Workflow and by the scheduled pass, kept in `mail_smime` as it held
// when checked. CRLs are fetched under the BIMI fetch policy and kept in D1 until their
// nextUpdate. No routing, classifier or owner decision reads the result.

import * as pkijs from "pkijs";
import {
  canSignCrls,
  certificateSha256,
  completeCrl,
  parseCrl,
  pemBlocks,
} from "./bimi-certificate.ts";
import { type LinkFetchResult, fetchLinkFile } from "../extraction/link-fetch.ts";
import { checkBimiUrl } from "../extraction/link-policy.ts";
import { SIGNATURE_PART } from "./smime-view.ts";
import { type CrlEntry, type CrlLookup, type SmimeResult, checkSmime } from "./smime.ts";
import type { SmimeRoot } from "./smime-roots.ts";

export interface SmimeEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}

export interface SmimeRuntime {
  fetch: typeof fetch;
  now: () => number;
  /** Mozilla's Email roots by default; tests give their own. */
  roots?: readonly SmimeRoot[];
}

export type SmimeRecordResult = SmimeResult | "check_failed";

/** Sent with every CRL fetch. */
export const SMIME_USER_AGENT = "fumi-smime/1 (+https://github.com/risu729/fumi)";
/** A CRL is at most this large (GlobalSign's S/MIME CA list was 674 KB on 2026-12-18). */
const CRL_MAX_BYTES = 4 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const FETCH_REDIRECTS = 5;
/** Entries written per statement: one JSON parameter stays well under D1's 2 MB value. */
const CRL_ENTRIES_PER_STATEMENT = 4000;
/** Checks of one mail at most, retries of a temporary failure included. */
export const SMIME_MAX_ATTEMPTS = 5;
/** Live mail the scheduled pass checks or retries at once. */
export const SMIME_REPAIR_LIMIT = 5;
/** Mail received before the check started that one scheduled pass checks. */
export const SMIME_BACKFILL_LIMIT = 30;
/** A temporary failure is retried for this long after receipt. */
const SMIME_REPAIR_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
/** And not sooner than this after the last attempt. */
const SMIME_RETRY_MS = 10 * 60 * 1000;
/** The scheduled pass leaves fresher mail to its own workflow step. */
const SMIME_REPAIR_MIN_AGE_MS = 10 * 60 * 1000;
/** The scheduled pass starts no further mail after this long. */
const SMIME_PASS_BUDGET_MS = 90_000;
/** How long a CRL past its nextUpdate is kept before the pass drops it. */
const SMIME_CRL_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** An original larger than MIME extraction reads is not read here either. */
const RAW_MAX_BYTES = 25 * 1024 * 1024;
const ISSUING_DISTRIBUTION_POINT = "2.5.29.28";

/** The production runtime: the global fetch. */
export function smimeRuntime(): SmimeRuntime {
  return { fetch: (input, init) => fetch(input, init), now: Date.now };
}

interface Attachment {
  mimeType?: unknown;
  sha256?: unknown;
}

/** A CRL, decoded and checked against its issuer; null when it does not check. */
export async function readSmimeCrl(
  bytes: Uint8Array,
  issuer: pkijs.Certificate,
  now: Date,
  address: string,
): Promise<{
  thisUpdate: string;
  nextUpdate: string;
  entries: [string, string, number | null][];
} | null> {
  try {
    const text = new TextDecoder().decode(bytes.subarray(0, 64));
    const der = text.includes("-----BEGIN X509 CRL-----")
      ? pemBlocks(new TextDecoder().decode(bytes), "X509 CRL")[0]
      : bytes;
    if (!der) return null;
    const { crl, entries: read } = parseCrl(der);
    if (!crl.issuer.isEqual(issuer.subject) || !canSignCrls(issuer)) return null;
    if (!(await crl.verify({ issuerCertificate: issuer }))) return null;
    if (!crl.nextUpdate || crl.thisUpdate.value > now || crl.nextUpdate.value <= now) return null;
    if (!completeCrl(crl)) return null;
    // A list fetched over plain HTTP could be another of the CA's partitioned lists,
    // validly signed: one naming its addresses must name this one (RFC 5280 6.3.3 b.2.i).
    const point = crl.crlExtensions?.extensions.find(
      (item) => item.extnID === ISSUING_DISTRIBUTION_POINT,
    )?.parsedValue as pkijs.IssuingDistributionPoint | undefined;
    if (point?.distributionPoint !== undefined) {
      const names = Array.isArray(point.distributionPoint) ? point.distributionPoint : [];
      if (!names.some((name) => name.type === 6 && name.value === address)) return null;
    }
    const entries: [string, string, number | null][] = [];
    for (const entry of read()) {
      if (entry.critical) return null;
      entries.push([entry.serial, entry.revokedAt.toISOString(), entry.reason]);
    }
    return {
      thisUpdate: crl.thisUpdate.value.toISOString(),
      nextUpdate: crl.nextUpdate.value.toISOString(),
      entries,
    };
  } catch {
    return null;
  }
}

/** A CRL of `address` signed by `issuer`, from D1 while current, else fetched and kept. */
function crlLookup(env: SmimeEnvironment, runtime: SmimeRuntime): CrlLookup {
  const read = new Map<string, Awaited<ReturnType<CrlLookup>>>();
  return async (address, issuer) => {
    const issuerSha = await certificateSha256(issuer);
    const key = `${issuerSha} ${address}`;
    const seen = read.get(key);
    if (seen) return seen;
    const now = new Date(runtime.now());
    const entry = (id: number) => async (serial: string) =>
      (await env.MAIL_CATALOG.prepare(
        "SELECT revoked_at AS revokedAt,reason FROM smime_crl_entries WHERE crl_id=? AND serial=?",
      )
        .bind(id, serial)
        .first<CrlEntry>()) ?? null;
    const kept = await env.MAIL_CATALOG.prepare(
      "SELECT id,this_update FROM smime_crls WHERE url=? AND issuer_sha256=? AND next_update>?",
    )
      .bind(address, issuerSha, now.toISOString())
      .first<{ id: number; this_update: string }>();
    if (kept) {
      const found = { thisUpdate: kept.this_update, entry: entry(kept.id) };
      read.set(key, found);
      return found;
    }
    const timeoutMs = FETCH_TIMEOUT_MS;
    const fetched: LinkFetchResult = await fetchLinkFile(address, {
      fetch: runtime.fetch,
      now: runtime.now,
      limits: { maxBytes: CRL_MAX_BYTES, timeoutMs, maxRedirects: FETCH_REDIRECTS },
      userAgent: SMIME_USER_AGENT,
      check: (next) => checkBimiUrl(next, { allowHttp: true }),
    });
    if (!fetched.ok) {
      const temporary =
        fetched.outcome === "network_error" ||
        fetched.outcome === "timeout" ||
        /^http_(?:5\d\d|429|408)$/.test(fetched.outcome);
      // Not remembered: a later certificate of this mail may name the same list, and the
      // retry is the scheduled pass's.
      return { temporary };
    }
    const crl = await readSmimeCrl(fetched.bytes, issuer, now, address);
    if (!crl) {
      const failed = { temporary: false };
      read.set(key, failed);
      return failed;
    }
    const id = `(SELECT id FROM smime_crls WHERE url=?1 AND issuer_sha256=?2)`;
    const statements = [
      env.MAIL_CATALOG.prepare(
        `INSERT INTO smime_crls (url,issuer_sha256,this_update,next_update,fetched_at)
         VALUES (?,?,?,?,?) ON CONFLICT (url,issuer_sha256) DO UPDATE SET
         this_update=excluded.this_update,next_update=excluded.next_update,
         fetched_at=excluded.fetched_at`,
      ).bind(address, issuerSha, crl.thisUpdate, crl.nextUpdate, runtime.now()),
      env.MAIL_CATALOG.prepare(`DELETE FROM smime_crl_entries WHERE crl_id=${id}`).bind(
        address,
        issuerSha,
      ),
    ];
    for (let start = 0; start < crl.entries.length; start += CRL_ENTRIES_PER_STATEMENT)
      statements.push(
        env.MAIL_CATALOG.prepare(
          `INSERT OR IGNORE INTO smime_crl_entries (crl_id,serial,revoked_at,reason)
           SELECT ${id},json_extract(value,'$[0]'),json_extract(value,'$[1]'),
             json_extract(value,'$[2]') FROM json_each(?3)`,
        ).bind(
          address,
          issuerSha,
          JSON.stringify(crl.entries.slice(start, start + CRL_ENTRIES_PER_STATEMENT)),
        ),
      );
    // One transaction: a list is never kept with only some of its entries.
    await env.MAIL_CATALOG.batch(statements);
    const row = await env.MAIL_CATALOG.prepare(
      "SELECT id FROM smime_crls WHERE url=? AND issuer_sha256=?",
    )
      .bind(address, issuerSha)
      .first<{ id: number }>();
    if (!row) return { temporary: true };
    const found = { thisUpdate: crl.thisUpdate, entry: entry(row.id) };
    read.set(key, found);
    return found;
  };
}

interface Source {
  received_at: string | null;
  attachments_json: string | null;
  before_start: number;
}

/**
 * Checks one archived mail and keeps the result in `mail_smime`. A mail whose extraction
 * found no PKCS #7 signature part gets no row. A mail already checked is checked again
 * only after a temporary failure (`check_failed`, or a CRL that could not be had), at
 * most {@link SMIME_MAX_ATTEMPTS} times. Returns the result, or null when nothing was
 * checked.
 */
export async function checkMailSmime(
  env: SmimeEnvironment,
  rawKey: string,
  runtime: SmimeRuntime = smimeRuntime(),
  lookup: CrlLookup = crlLookup(env, runtime),
): Promise<SmimeRecordResult | null> {
  const source = await env.MAIL_CATALOG.prepare(
    `SELECT s.received_at,e.attachments_json,
       COALESCE(s.received_at<(SELECT started_at FROM smime_settings WHERE id=1),0) AS before_start
     FROM archive_sources s
       JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.status='complete'
       LEFT JOIN mail_smime m ON m.raw_key=s.raw_key
     WHERE s.raw_key=? AND s.raw_state='present' AND e.attachments_json LIKE ?
       AND (m.raw_key IS NULL OR
         ((m.result='check_failed' OR m.revocation_retry=1) AND m.attempts<?))`,
  )
    .bind(rawKey, SIGNATURE_PART, SMIME_MAX_ATTEMPTS)
    .first<Source>();
  if (!source?.received_at || !source.attachments_json) return null;
  const receivedAt = new Date(source.received_at);
  if (Number.isNaN(receivedAt.getTime())) return null;
  const now = runtime.now();
  const afterReceipt = source.before_start === 1 ? 1 : 0;
  // Counted before any work, so a check that never ends still uses up an attempt. A row
  // that passed but waits for a CRL keeps its result until the new one is written.
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO mail_smime (raw_key,result,checked_at,after_receipt,attempts)
     VALUES (?,'check_failed',?,?,1)
     ON CONFLICT (raw_key) DO UPDATE SET attempts=mail_smime.attempts+1,checked_at=excluded.checked_at`,
  )
    .bind(rawKey, now, afterReceipt)
    .run();

  let result: SmimeRecordResult = "check_failed";
  let check: Awaited<ReturnType<typeof checkSmime>> | null = null;
  try {
    const object = await env.MAIL_ARCHIVE.get(rawKey);
    if (object && object.size <= RAW_MAX_BYTES) {
      const raw = new Uint8Array(await object.arrayBuffer());
      check = await checkSmime(raw, {
        receivedAt,
        now: new Date(now),
        crl: lookup,
        ...(runtime.roots ? { roots: runtime.roots } : {}),
      });
      result = check.result;
      // The part the MIME parser shows must be the one checked: exactly one PKCS #7
      // signature attachment, with these bytes.
      if (check.signatureSha256 && result !== "not_signed") {
        const parts = (JSON.parse(source.attachments_json) as Attachment[]).filter(
          (item) => typeof item.mimeType === "string" && /pkcs7-signature$/i.test(item.mimeType),
        );
        if (parts.length !== 1 || parts[0]!.sha256 !== check.signatureSha256)
          result = "bad_structure";
      }
    }
  } catch {
    result = "check_failed";
  }
  // A failure for now leaves an earlier result (one waiting for a CRL) as it was.
  if (result === "check_failed") return result;
  const revocation = check?.revocation ?? null;
  await env.MAIL_CATALOG.prepare(
    `UPDATE mail_smime SET result=?,signature_sha256=?,signer_json=?,signed_at=?,revocation=?,
       revocation_checked_at=?,revocation_retry=?,key_compromise_later=?,checked_at=?,after_receipt=?
     WHERE raw_key=?`,
  )
    .bind(
      result,
      check?.signatureSha256 ?? null,
      check?.signer ? JSON.stringify(check.signer) : null,
      check?.signedAt ?? null,
      revocation?.state ?? null,
      revocation?.checkedAt ?? null,
      revocation?.retry ? 1 : 0,
      revocation?.keyCompromiseLater ? 1 : 0,
      now,
      afterReceipt,
      rawKey,
    )
    .run();
  return result;
}

/** When a check that failed for now may be tried again; null without one. */
export async function smimeRetryAt(db: D1Database, rawKey: string): Promise<number | null> {
  return db
    .prepare(
      `SELECT checked_at+${SMIME_RETRY_MS} AS due FROM mail_smime WHERE raw_key=?
        AND (result='check_failed' OR revocation_retry=1) AND attempts<${SMIME_MAX_ATTEMPTS}`,
    )
    .bind(rawKey)
    .first<number>("due");
}

/**
 * The scheduled pass: live mail of the last two days that has no record, and any mail
 * whose check failed for now, a few at a time; then mail received before the check
 * started, live or imported (owner, 2026-12-18 16:56 UTC), newest first, recorded as
 * checked after receipt. Only mail whose extraction found a PKCS #7 signature part is
 * read. CRLs a week past their nextUpdate are dropped.
 */
export async function repairMailSmime(
  env: SmimeEnvironment,
  runtime: SmimeRuntime = smimeRuntime(),
): Promise<{ checked: number; failed: number; backfilled: number; late?: boolean }> {
  const now = runtime.now();
  const retry = `(m.raw_key IS NULL OR ((m.result='check_failed' OR m.revocation_retry=1)
    AND m.attempts<${SMIME_MAX_ATTEMPTS} AND m.checked_at<?))`;
  // Any source: imported mail checked on import, or after the backfill, is retried here.
  const retries = await env.MAIL_CATALOG.prepare(
    `SELECT m.raw_key FROM mail_smime m
       JOIN archive_sources s ON s.raw_key=m.raw_key AND s.raw_state='present'
       JOIN mail_extractions e ON e.raw_key=m.raw_key AND e.status='complete'
     WHERE (m.result='check_failed' OR m.revocation_retry=1) AND m.attempts<? AND m.checked_at<?
       AND e.attachments_json LIKE ?
     ORDER BY m.checked_at LIMIT ?`,
  )
    .bind(SMIME_MAX_ATTEMPTS, now - SMIME_RETRY_MS, SIGNATURE_PART, SMIME_REPAIR_LIMIT)
    .all<{ raw_key: string }>();
  const recent = await env.MAIL_CATALOG.prepare(
    `SELECT s.raw_key FROM smime_settings t CROSS JOIN archive_sources s
       JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.status='complete'
       LEFT JOIN mail_smime m ON m.raw_key=s.raw_key
     WHERE t.id=1 AND s.source_kind='email_routing' AND s.raw_state='present'
       AND COALESCE(s.received_at,'')>=MAX(t.started_at,?) AND COALESCE(s.received_at,'')<?
       AND e.attachments_json LIKE ? AND ${retry}
     ORDER BY COALESCE(s.received_at,'') DESC LIMIT ?`,
  )
    .bind(
      new Date(now - SMIME_REPAIR_WINDOW_MS).toISOString(),
      new Date(now - SMIME_REPAIR_MIN_AGE_MS).toISOString(),
      SIGNATURE_PART,
      now - SMIME_RETRY_MS,
      SMIME_REPAIR_LIMIT,
    )
    .all<{ raw_key: string }>();
  const olderSql = `FROM smime_settings t CROSS JOIN archive_sources s
       JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.status='complete'
       LEFT JOIN mail_smime m ON m.raw_key=s.raw_key
     WHERE t.id=1 AND t.backfilled_at IS NULL AND s.raw_state='present'
       AND s.received_at IS NOT NULL AND COALESCE(s.received_at,'')<t.started_at
       AND e.attachments_json LIKE ? AND ${retry}`;
  const older = await env.MAIL_CATALOG.prepare(
    `SELECT s.raw_key ${olderSql} ORDER BY COALESCE(s.received_at,'') DESC LIMIT ?`,
  )
    .bind(SIGNATURE_PART, now - SMIME_RETRY_MS, SMIME_BACKFILL_LIMIT)
    .all<{ raw_key: string }>();
  if (older.results.length === 0)
    await env.MAIL_CATALOG.prepare(
      `UPDATE smime_settings SET backfilled_at=? WHERE id=1 AND backfilled_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM archive_sources s
           JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.status='complete'
           LEFT JOIN mail_smime m ON m.raw_key=s.raw_key
           WHERE s.raw_state='present' AND s.received_at IS NOT NULL
             AND s.received_at<smime_settings.started_at AND e.attachments_json LIKE ?
             AND (m.raw_key IS NULL OR ((m.result='check_failed' OR m.revocation_retry=1)
               AND m.attempts<?)))`,
    )
      .bind(new Date(now).toISOString(), SIGNATURE_PART, SMIME_MAX_ATTEMPTS)
      .run();
  let checked = 0;
  let failed = 0;
  let backfilled = 0;
  let late = false;
  // One pass shares the CRLs it read.
  const lookup = crlLookup(env, runtime);
  // A failed cleanup waits for the next pass; the checks still run.
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      `DELETE FROM smime_crl_entries WHERE crl_id IN (SELECT id FROM smime_crls WHERE next_update<?)`,
    ).bind(new Date(now - SMIME_CRL_KEEP_MS).toISOString()),
    env.MAIL_CATALOG.prepare("DELETE FROM smime_crls WHERE next_update<?").bind(
      new Date(now - SMIME_CRL_KEEP_MS).toISOString(),
    ),
  ]).catch(() => undefined);
  const fresh = [...new Set([...retries.results, ...recent.results].map((row) => row.raw_key))];
  const seen = new Set(fresh);
  const rows = [
    ...fresh,
    ...older.results.map((row) => row.raw_key).filter((key) => !seen.has(key)),
  ];
  for (const [index, rawKey] of rows.entries()) {
    if (runtime.now() - now > SMIME_PASS_BUDGET_MS) {
      late = true;
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- A few dozen, sharing the CRLs read.
    const result = await checkMailSmime(env, rawKey, runtime, lookup).catch(
      () => "check_failed" as const,
    );
    if (result === null) continue;
    if (result === "check_failed") failed++;
    else if (index < fresh.length) checked++;
    else backfilled++;
  }
  return { checked, failed, backfilled, ...(late && { late }) };
}
