// The `authDomain` rule input (ADR 0017 item 9): the From domain when Cloudflare's
// verdict at receipt authenticates it, read by the same function as owners'
// `authenticatedDomain` (src/dkim.ts), so rules and owners agree. Empty when it does not.
// An SMS has none. Each original is read once; the result is kept in
// `routing_auth_domains` (migration 0049) for its bytes, with the DMARC result and spam
// score Cloudflare recorded (ADR 0021 decision 1, migration 0053).
import { senderSignals } from "./dkim.ts";
import { routedOriginal } from "./sign-in-offer.ts";

export interface RoutingAuthEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_CATALOG: D1Database;
}

/** The original could not be read, so no rule may be evaluated for it yet. */
export class AuthDomainUnavailableError extends Error {
  constructor() {
    super("Authenticated domain unavailable");
    this.name = "AuthDomainUnavailableError";
  }
}

/** The sender signals routing reads from a live original (ADR 0021 decision 1). */
export interface RoutingSignals {
  /** The authenticated From domain, lowercase punycode, or `""`. */
  authDomain: string;
  /** Cloudflare's DMARC result word, or `""`. */
  dmarc: string;
  /** Cloudflare's spam score, or null. */
  spamScore: number | null;
}

/**
 * The `authDomain` of a live original with these bytes. Throws
 * `AuthDomainUnavailableError` when the original is missing, has other bytes or cannot
 * be read, instead of answering "not authenticated": an empty value could change which
 * rule matches.
 */
export async function routingAuthDomain(
  env: RoutingAuthEnvironment,
  rawKey: string,
  rawSha256: string,
  now = Date.now(),
): Promise<string> {
  return (await routingSignals(env, rawKey, rawSha256, now)).authDomain;
}

/** The sender signals of a live original with these bytes; throws as
 * {@link routingAuthDomain} does. */
export async function routingSignals(
  env: RoutingAuthEnvironment,
  rawKey: string,
  rawSha256: string,
  now = Date.now(),
): Promise<RoutingSignals> {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const stored = await db
    .prepare(`SELECT auth_domain,dmarc,spam_score FROM routing_auth_domains
    WHERE raw_key=? AND raw_sha256=? AND dmarc IS NOT NULL`)
    .bind(rawKey, rawSha256)
    .first<{ auth_domain: string; dmarc: string; spam_score: number | null }>();
  if (stored)
    return { authDomain: stored.auth_domain, dmarc: stored.dmarc, spamScore: stored.spam_score };
  let signals: RoutingSignals;
  try {
    const raw = await routedOriginal(env.MAIL_ARCHIVE, rawKey, rawSha256);
    if (!raw) throw new AuthDomainUnavailableError();
    const read = await senderSignals(raw);
    signals = { authDomain: read.domain ?? "", dmarc: read.dmarc, spamScore: read.spamScore };
  } catch (error) {
    if (error instanceof AuthDomainUnavailableError) throw error;
    throw new AuthDomainUnavailableError();
  }
  await db
    .prepare(`INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,spam_score,
      checked_at) VALUES(?,?,?,?,?,?) ON CONFLICT(raw_key) DO UPDATE SET
      raw_sha256=excluded.raw_sha256,auth_domain=excluded.auth_domain,dmarc=excluded.dmarc,
      spam_score=excluded.spam_score,checked_at=excluded.checked_at`)
    .bind(rawKey, rawSha256, signals.authDomain, signals.dmarc, signals.spamScore, now)
    .run();
  return signals;
}
