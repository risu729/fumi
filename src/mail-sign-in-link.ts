/**
 * The sign-in links the owner's web client shows beside a live mail
 * ([sign-in links](../docs/sign-in-links.md#in-the-web-client), ADR 0014 amendment of
 * 2026-12-11). One short-lived `mail_sign_in_links` row per live mail whose subject
 * passes the sign-in gate and that has a link the mail page can show.
 *
 * - The mail list shows the one link the strict rule offers, only when fumi's own DKIM
 *   check verifies the From domain on the original that was routed and the signed `To`
 *   holds the address the mail was delivered to (a genuine sign-in mail for another
 *   account, forwarded to the owner with its signature intact, gets no button).
 * - The mail page shows the looser candidates with their warnings and the verified
 *   domain, or says that fumi verified none.
 * - Until the lifetime the mail states (at most 24 hours), or 30 minutes after receipt
 *   when it states none; then, when it stated one, for 15 more minutes as expired.
 *
 * Only the row's status leaves this module: links never enter Workflow step state or
 * logs.
 */
import { authenticatedDomain, resolveTxtOverHttps } from "./dkim.ts";
import type { ResolveTxt } from "./dkim.ts";
import { htmlToText } from "./html-text.ts";
import { LINK_LIFETIME_MAX_MINUTES, linkLifetimeMinutes } from "./link-expiry.ts";
import { CURRENT_EXTRACTION_SQL } from "./mail-read.ts";
import { readSignInLinks, signInSubject } from "./sign-in-link.ts";
import { readSignInPart, routedOriginal, SIGN_IN_DKIM_TIMEOUT_MS } from "./sign-in-offer.ts";
import { SIGN_IN_LINK_DEFAULT_MINUTES, SIGN_IN_LINK_EXPIRED_MS } from "./sign-in-link-view.ts";

interface SignInLinkEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
  /** The Gmail address fumi forwards to: the recipient of mail Gmail relays back. */
  FORWARD_TO?: string;
}

/** The DKIM check's answer, and whether a lookup failed or timed out: then it is tried
 * again rather than stored as "not verified". */
export interface DomainCheck {
  domain: string | null;
  temporary: boolean;
}

export interface SignInLinkOptions {
  now?: number;
  resolveTxt?: ResolveTxt;
  /** Replaces the DKIM check of the routed original, for tests. */
  checkDomain?: () => Promise<DomainCheck>;
}

interface Source {
  raw_key: string;
  raw_sha256: string;
  received_at: string;
  subject: string | null;
  to_json: string | null;
  body_text_key: string | null;
  body_html_key: string | null;
  envelope_to: string | null;
  forward_reason: string | null;
  stored_sha256: string | null;
  dkim_pending: number | null;
}

/** The DKIM check, telling a failed or slow key lookup from a signature that fails. */
export async function checkDomain(
  original: () => Promise<ReadableStream<Uint8Array> | Uint8Array | null>,
  options: SignInLinkOptions = {},
): Promise<DomainCheck> {
  const raw = await original();
  if (!raw) return { domain: null, temporary: false };
  const resolve = options.resolveTxt ?? resolveTxtOverHttps;
  let failed = false;
  // Registered before the check's own timer of the same length, so it fires first.
  let late = false;
  const timer = setTimeout(() => {
    late = true;
  }, SIGN_IN_DKIM_TIMEOUT_MS);
  const domain = await authenticatedDomain(raw, {
    resolveTxt: async (name) => {
      try {
        return await resolve(name);
      } catch (error) {
        failed = true;
        throw error;
      }
    },
    ...(options.now === undefined ? {} : { now: options.now }),
    timeoutMs: SIGN_IN_DKIM_TIMEOUT_MS,
  }).finally(() => clearTimeout(timer));
  if (domain !== null) return { domain, temporary: false };
  return { domain, temporary: failed || late };
}

/** The addresses of a parsed `To` (postal-mime's shape, groups included), lower case. */
function toAddresses(json: string | null): string[] {
  if (!json) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const found: string[] = [];
  const add = (entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return;
    const { address, group } = entry as { address?: unknown; group?: unknown };
    if (typeof address === "string" && address !== "") found.push(address.toLowerCase());
    if (Array.isArray(group)) for (const member of group) add(member);
  };
  for (const entry of parsed) add(entry);
  return found;
}

/** The address the mail was delivered to: the envelope recipient, or for mail Gmail
 * relayed back, the Gmail address fumi forwards to. */
function deliveredTo(source: Source, forwardTo: string | undefined): string | null {
  const address =
    source.forward_reason === "gmail_relay" ? (forwardTo ?? null) : source.envelope_to;
  return address ? address.trim().toLowerCase() : null;
}

/**
 * The Workflow step beside the preview: builds the row of one live mail. Returns only a
 * status. Throws when a part, the original or a DKIM key lookup could not be read, so
 * that the step is tried again.
 */
export async function buildMailSignInLink(
  env: SignInLinkEnvironment,
  rawKey: string,
  options: SignInLinkOptions = {},
): Promise<{ status: string }> {
  const now = options.now ?? Date.now();
  const source = await env.MAIL_CATALOG.prepare(`SELECT s.raw_key,s.raw_sha256,s.received_at,
      json_extract(e.metadata_json,'$.subject') AS subject,
      json_extract(e.metadata_json,'$.to') AS to_json,e.body_text_key,e.body_html_key,
      CASE WHEN json_valid(s.receipt_snapshot)
        AND json_type(s.receipt_snapshot,'$.envelope.to')='text'
        THEN json_extract(s.receipt_snapshot,'$.envelope.to') END AS envelope_to,
      CASE WHEN json_valid(s.receipt_snapshot)
        THEN json_extract(s.receipt_snapshot,'$.forward.reason') END AS forward_reason,
      l.raw_sha256 AS stored_sha256,l.dkim_pending
    FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
    LEFT JOIN mail_sign_in_links l ON l.raw_key=s.raw_key
    WHERE s.raw_key=? AND s.source_kind='email_routing' AND e.extractor_version='mime-v1'
      AND e.status='complete' AND ${CURRENT_EXTRACTION_SQL} AND e.raw_sha256=s.raw_sha256`)
    .bind(rawKey)
    .first<Source>();
  if (!source) return { status: "skipped" };
  if (source.stored_sha256 === source.raw_sha256 && source.dkim_pending !== 1)
    return { status: "current" };
  const received = Date.parse(source.received_at);
  // Nothing of a mail older than the longest lifetime is ever shown.
  if (
    !Number.isFinite(received) ||
    now >= received + LINK_LIFETIME_MAX_MINUTES * 60_000 + SIGN_IN_LINK_EXPIRED_MS
  )
    return { status: "expired" };
  const subject = source.subject ?? "";
  if (!signInSubject(subject)) return { status: "none" };
  const [text, html] = await Promise.all([
    readSignInPart(env.MAIL_ARCHIVE, source.body_text_key),
    readSignInPart(env.MAIL_ARCHIVE, source.body_html_key),
  ]);
  if (text === undefined || html === undefined) throw new Error("A body part is missing");
  // What was left unread could hold a warning word: such a mail shows no link.
  if (!(text?.whole ?? true) || !(html?.whole ?? true)) return { status: "incomplete" };
  const reading = readSignInLinks(subject, {
    text: text?.value ?? null,
    html: html?.value ?? null,
  });
  if (reading.candidates.length === 0) return { status: "none" };
  const stated = linkLifetimeMinutes(text?.value ?? (html === null ? "" : htmlToText(html.value)));
  const expiresAt = received + (stated ?? SIGN_IN_LINK_DEFAULT_MINUTES) * 60_000;
  if (now >= expiresAt + (stated === null ? 0 : SIGN_IN_LINK_EXPIRED_MS))
    return { status: "expired" };
  const check = await (options.checkDomain?.() ??
    checkDomain(
      () => routedOriginal(env.MAIL_ARCHIVE, source.raw_key, source.raw_sha256),
      options,
    ));
  // With a verified signature, `h=` signs every `To` field, so the parsed `To` is signed.
  const recipient = deliveredTo(source, env.FORWARD_TO);
  const addressed = recipient !== null && toAddresses(source.to_json).includes(recipient);
  const [only] = reading.links;
  const link =
    !check.temporary && reading.links.length === 1 && only && check.domain !== null && addressed
      ? only
      : null;
  // `offered` marks only the list's link: a strict link the list does not show (sender
  // not verified, mail not addressed to the owner) is a candidate like the others.
  const candidates = reading.candidates.map((candidate) => ({
    ...candidate,
    offered: candidate.url === link?.url,
  }));
  const hosts = candidates.map(({ host, label, words }) => ({ host, label, words }));
  // A mail already past its lifetime keeps only what the expired line shows.
  const live = now < expiresAt;
  await env.MAIL_CATALOG.prepare(`INSERT INTO mail_sign_in_links
    (raw_key,raw_sha256,link_url,link_host,domain,addressed,candidates_json,hosts_json,
      cross_device,expires_at,lifetime_stated,dkim_pending,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(raw_key) DO UPDATE SET raw_sha256=excluded.raw_sha256,
      link_url=excluded.link_url,link_host=excluded.link_host,domain=excluded.domain,
      addressed=excluded.addressed,candidates_json=excluded.candidates_json,
      hosts_json=excluded.hosts_json,cross_device=excluded.cross_device,
      expires_at=excluded.expires_at,lifetime_stated=excluded.lifetime_stated,
      dkim_pending=excluded.dkim_pending,updated_at=excluded.updated_at`)
    .bind(
      source.raw_key,
      source.raw_sha256,
      live ? (link?.url ?? null) : null,
      link?.host ?? null,
      check.domain,
      addressed ? 1 : 0,
      live ? JSON.stringify(candidates) : null,
      JSON.stringify(hosts),
      reading.crossDevice,
      expiresAt,
      stated === null ? 0 : 1,
      check.temporary ? 1 : 0,
      now,
    )
    .run();
  // The page shows the candidates as unverified meanwhile; the step is tried again.
  if (check.temporary) throw new Error("The DKIM check could not finish");
  return { status: link ? "link" : "candidates" };
}

/**
 * Scheduled: clears the URLs of expired rows and deletes the rows no reader shows any
 * more. Returns the counts.
 */
export async function scrubMailSignInLinks(
  env: Pick<SignInLinkEnvironment, "MAIL_CATALOG">,
  now = Date.now(),
) {
  const [cleared, deleted] = await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(`UPDATE mail_sign_in_links SET link_url=NULL,candidates_json=NULL
      WHERE expires_at<=? AND (link_url IS NOT NULL OR candidates_json IS NOT NULL)`).bind(now),
    env.MAIL_CATALOG.prepare(`DELETE FROM mail_sign_in_links
      WHERE expires_at+CASE WHEN lifetime_stated=1 THEN ? ELSE 0 END<=?`).bind(
      SIGN_IN_LINK_EXPIRED_MS,
      now,
    ),
  ]);
  return { cleared: cleared?.meta.changes ?? 0, deleted: deleted?.meta.changes ?? 0 };
}
