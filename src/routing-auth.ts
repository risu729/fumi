// The `authDomain` rule input (ADR 0017 item 9): the From domain when Cloudflare's
// verdict at receipt authenticates it, read by the same function as owners'
// `authenticatedDomain` (src/dkim.ts), so rules and owners agree. Empty when it does not.
// An SMS has none. Each original is read once; the result is kept in
// `routing_auth_domains` (migration 0049) for its bytes.
import { senderAuthentication } from "./dkim.ts";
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
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const stored = await db
    .prepare("SELECT auth_domain FROM routing_auth_domains WHERE raw_key=? AND raw_sha256=?")
    .bind(rawKey, rawSha256)
    .first<{ auth_domain: string }>();
  if (stored) return stored.auth_domain;
  let domain: string;
  try {
    const raw = await routedOriginal(env.MAIL_ARCHIVE, rawKey, rawSha256);
    if (!raw) throw new AuthDomainUnavailableError();
    domain = (await senderAuthentication(raw)).domain ?? "";
  } catch (error) {
    if (error instanceof AuthDomainUnavailableError) throw error;
    throw new AuthDomainUnavailableError();
  }
  await db
    .prepare(`INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,checked_at)
    VALUES(?,?,?,?) ON CONFLICT(raw_key) DO UPDATE SET raw_sha256=excluded.raw_sha256,
      auth_domain=excluded.auth_domain,checked_at=excluded.checked_at`)
    .bind(rawKey, rawSha256, domain, now)
    .run();
  return domain;
}
