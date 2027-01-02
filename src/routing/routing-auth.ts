// The `authDomain` rule input (ADR 0017 item 9): the From domain when Cloudflare's
// verdict at receipt authenticates it, read by the same function as owners'
// `authenticatedDomain` (src/security/dkim.ts), so rules and owners agree. Empty when it does not.
// An SMS has none. Each original is read once; the result is kept in
// `routing_auth_domains` (migration 0049) for its bytes, with the DMARC result and spam
// score Cloudflare recorded (ADR 0021 decision 1, migration 0053), and what a match may know
// of its code and sign-in links (migration 0095) and whether it answers mail sent from fumi
// (migration 0099).
import * as v from "valibot";
import { signInFacts } from "../extraction/sign-in-reading.ts";
import type { SignInFacts, SignInReading } from "../extraction/sign-in-reading.ts";
import { senderAuthentication, senderSignals } from "../security/dkim.ts";
import { replyLinkIds } from "../shared/message-ids.ts";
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
 * The sender signals of a live original with these bytes. Throws
 * `AuthDomainUnavailableError` when the original is missing, has other bytes or cannot
 * be read, instead of answering "not authenticated": an empty value could change which
 * rule matches.
 */
export async function routingSignals(
  env: RoutingAuthEnvironment,
  rawKey: string,
  rawSha256: string,
  now = Date.now(),
  /** The original, when the caller has it in memory. */
  original?: Uint8Array,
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
    const raw = original ?? (await routedOriginal(env.MAIL_ARCHIVE, rawKey, rawSha256));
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
      spam_score=excluded.spam_score,checked_at=excluded.checked_at,
      has_code=CASE WHEN raw_sha256=excluded.raw_sha256 THEN has_code END,
      answers_sent_mail=CASE WHEN raw_sha256=excluded.raw_sha256 THEN answers_sent_mail END`)
    .bind(rawKey, rawSha256, signals.authDomain, signals.dmarc, signals.spamScore, now)
    .run();
  return signals;
}

/**
 * What a match may know of the code and sign-in links of a live mail with these bytes.
 * They are read once and stored, so that every pass decides on the same answer. Throws
 * `AuthDomainUnavailableError` like {@link routingSignals}, also when the body cannot be
 * read now.
 */
export async function routingSignIn(
  env: RoutingAuthEnvironment,
  rawKey: string,
  rawSha256: string,
  message: {
    /** `null` when the stored body is missing, which no later read changes. */
    reading: () => Promise<SignInReading | null>;
    original?: Uint8Array;
  },
  now = Date.now(),
): Promise<SignInFacts> {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const stored = await db
    .prepare(`SELECT has_code,has_sign_in_link,sign_in_link_host FROM routing_auth_domains
    WHERE raw_key=? AND raw_sha256=? AND has_code IS NOT NULL`)
    .bind(rawKey, rawSha256)
    .first<{ has_code: number; has_sign_in_link: number; sign_in_link_host: string }>();
  if (stored)
    return {
      hasCode: stored.has_code === 1,
      hasSignInLink: stored.has_sign_in_link === 1,
      signInLinkHost: stored.sign_in_link_host,
    };
  const { authDomain } = await routingSignals(env, rawKey, rawSha256, now, message.original);
  let facts: SignInFacts;
  try {
    const reading = await message.reading();
    let sender = null;
    if (authDomain && reading?.links.links.length) {
      const raw = message.original ?? (await routedOriginal(env.MAIL_ARCHIVE, rawKey, rawSha256));
      if (!raw) throw new AuthDomainUnavailableError();
      sender = await senderAuthentication(raw);
    }
    facts = signInFacts(reading, sender);
  } catch {
    // Without the cause: it can hold mail content.
    throw new AuthDomainUnavailableError();
  }
  await db
    .prepare(`UPDATE routing_auth_domains SET has_code=?,has_sign_in_link=?,sign_in_link_host=?
      WHERE raw_key=? AND raw_sha256=?`)
    .bind(
      Number(facts.hasCode),
      Number(facts.hasSignInLink),
      facts.signInLinkHost,
      rawKey,
      rawSha256,
    )
    .run();
  return facts;
}

const replyHeadersSchema = v.object({
  messageId: v.optional(v.unknown()),
  inReplyTo: v.optional(v.unknown()),
  references: v.optional(v.unknown()),
});

/** The IDs a mail names as earlier mail, from its extraction's stored metadata. */
export function repliedIds(metadataJson: string): string[] {
  try {
    return replyLinkIds(v.parse(replyHeadersSchema, JSON.parse(metadataJson)));
  } catch {
    return [];
  }
}

/**
 * Whether a live mail with these bytes answers one sent from fumi: it names the Message-ID
 * of that mail, and its `authDomain` is the domain of one of its recipients. Anyone who has
 * seen the ID can name it, so the domain is asked for too. An answer to received mail does
 * not count: a sender can name their own earlier mail.
 *
 * Found once and stored, like {@link routingSignIn}, so an automatic answer that is routed
 * before fumi has recorded the ID of its own send stays false. Throws `AuthDomainUnavailableError`
 * when the sender of such a mail cannot be read.
 */
export async function routingAnswersSentMail(
  env: RoutingAuthEnvironment,
  rawKey: string,
  rawSha256: string,
  replied: readonly string[],
  now = Date.now(),
): Promise<boolean> {
  if (!replied.length) return false;
  const { authDomain } = await routingSignals(env, rawKey, rawSha256, now);
  if (!authDomain) return false;
  const db = env.MAIL_CATALOG;
  const [, stored] = await db.batch<{ answers_sent_mail: number }>([
    db
      .prepare(`UPDATE routing_auth_domains SET answers_sent_mail=EXISTS(
        SELECT 1 FROM outbound_operations o
        JOIN outbound_recipients r ON r.operation_id=o.operation_id
        WHERE o.provider_message_id IN (SELECT value FROM json_each(?))
        AND lower(substr(r.address,instr(r.address,'@')+1))=auth_domain)
        WHERE raw_key=? AND raw_sha256=? AND answers_sent_mail IS NULL`)
      .bind(JSON.stringify(replied), rawKey, rawSha256),
    db
      .prepare(
        "SELECT answers_sent_mail FROM routing_auth_domains WHERE raw_key=? AND raw_sha256=?",
      )
      .bind(rawKey, rawSha256),
  ]);
  const row = stored!.results[0];
  // The row above was just read or written: other bytes have replaced it.
  if (!row) throw new AuthDomainUnavailableError();
  return row.answers_sent_mail === 1;
}
