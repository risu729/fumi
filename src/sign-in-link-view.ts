/**
 * What the web client shows of a `mail_sign_in_links` row (src/mail-sign-in-link.ts
 * writes them) at a given time. Readers apply the expiry themselves, so nothing waits
 * for the scheduled pass that clears and deletes the rows.
 */
import type { SignInCandidate } from "./sign-in-link.ts";

import { DEFAULT_LIFETIME_MINUTES, EXPIRED_SHOWN_MS, expiryPhase } from "./expiry.ts";

/** Minutes a link is taken to be valid when the mail states no lifetime (owner,
 * 2026-12-11 16:20 UTC). */
export const SIGN_IN_LINK_DEFAULT_MINUTES = DEFAULT_LIFETIME_MINUTES;
/** How long an expired link stays as an expired line, whether or not the mail stated its
 * lifetime (owner, 2026-12-12 05:34 UTC; 15 minutes, stated only, before). */
export const SIGN_IN_LINK_EXPIRED_MS = EXPIRED_SHOWN_MS;

/** The columns of a row the list reads. */
export const SIGN_IN_LINK_COLUMNS = `sl.link_url AS sign_in_url,sl.link_host AS sign_in_host,
       sl.domain AS sign_in_domain,sl.expires_at AS sign_in_expires_at,
       sl.lifetime_stated AS sign_in_lifetime_stated`;
/** Joined on the source, only while the row was read from the bytes held now. */
export const SIGN_IN_LINK_JOIN = `LEFT JOIN mail_sign_in_links sl ON sl.raw_key=s.raw_key
       AND sl.raw_sha256=s.raw_sha256`;
export interface SignInLinkRow {
  sign_in_url: string | null;
  sign_in_host: string | null;
  sign_in_domain: string | null;
  sign_in_expires_at: number | null;
  sign_in_lifetime_stated: number | null;
}

/** What a reader shows of a row at `now`, or `null` when it shows nothing. */
export interface SignInLinkView {
  /** The list's link: its URL while it is valid, `null` once expired. */
  url: string | null;
  host: string;
  domain: string;
  expires_at: string;
  /** The mail states the lifetime; otherwise `expires_at` is receipt plus 30 minutes
   * and the page says the link has likely expired. Either way it is shown as expired
   * for 12 hours after `expires_at`. */
  stated: boolean;
  expired: boolean;
}

/** The list's link of a row, as of `now`. */
export function signInLinkView(row: SignInLinkRow, now = Date.now()): SignInLinkView | null {
  const host = row.sign_in_host;
  const domain = row.sign_in_domain;
  const expiresAt = row.sign_in_expires_at;
  if (host === null || domain === null || expiresAt === null) return null;
  const phase = expiryPhase(expiresAt, now);
  if (phase === "gone") return null;
  const expired = phase === "expired";
  // Re-checked before a page renders it as a link.
  const url = !expired && row.sign_in_url?.startsWith("https://") ? row.sign_in_url : null;
  if (!expired && url === null) return null;
  return {
    url,
    host,
    domain,
    expires_at: new Date(expiresAt).toISOString(),
    stated: row.sign_in_lifetime_stated === 1,
    expired,
  };
}

/** The mail page's sign-in links of a mail, as of `now`. */
export interface SignInCandidatesView {
  /** `url` is `null` once expired. */
  candidates: (Omit<SignInCandidate, "url"> & { url: string | null })[];
  cross_device: string | null;
  /** The From domain fumi's own DKIM check verified, `null` when it verified none. */
  domain: string | null;
  /** The parsed To holds the address the mail was delivered to: when false, the mail
   * may be a genuine sign-in mail for another account, forwarded to the owner. */
  addressed: boolean;
  /** False when the DKIM check could not finish (a key lookup failed or timed out):
   * `domain` is then null without fumi having found the signature wrong. */
  checked: boolean;
  expires_at: string;
  /** The mail states the lifetime; otherwise `expires_at` is receipt plus 30 minutes
   * and the page says the link has likely expired. Either way it is shown as expired
   * for 12 hours after `expires_at`. */
  stated: boolean;
  expired: boolean;
}

/** The mail page's sign-in links of a live mail, as of `now`, or `null`. */
export async function readMailSignInCandidates(
  env: { MAIL_CATALOG: D1Database },
  rawKey: string,
  now = Date.now(),
): Promise<SignInCandidatesView | null> {
  const row =
    await env.MAIL_CATALOG.prepare(`SELECT l.domain,l.addressed,l.dkim_pending,l.candidates_json,l.hosts_json,
      l.cross_device,l.expires_at,l.lifetime_stated FROM mail_sign_in_links l
    JOIN archive_sources s ON s.raw_key=l.raw_key AND s.raw_sha256=l.raw_sha256
    WHERE l.raw_key=?`)
      .bind(rawKey)
      .first<{
        domain: string | null;
        addressed: number;
        dkim_pending: number;
        candidates_json: string | null;
        hosts_json: string;
        cross_device: string | null;
        expires_at: number;
        lifetime_stated: number;
      }>();
  if (!row) return null;
  const phase = expiryPhase(row.expires_at, now);
  if (phase === "gone") return null;
  const expired = phase === "expired";
  let candidates: SignInCandidatesView["candidates"];
  if (expired || row.candidates_json === null) {
    if (!expired) return null;
    const hosts = JSON.parse(row.hosts_json) as Omit<SignInCandidate, "url" | "offered">[];
    candidates = hosts.map((entry) => ({ ...entry, url: null, offered: false }));
  } else {
    candidates = (JSON.parse(row.candidates_json) as SignInCandidate[]).filter((entry) =>
      entry.url.startsWith("https://"),
    );
  }
  return {
    candidates,
    cross_device: row.cross_device,
    domain: row.domain,
    addressed: row.addressed === 1,
    checked: row.dkim_pending !== 1,
    expires_at: new Date(row.expires_at).toISOString(),
    stated: row.lifetime_stated === 1,
    expired,
  };
}
