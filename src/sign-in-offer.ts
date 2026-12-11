/**
 * The `signIn` and `authenticatedDomain` offer fields of an exclusive owner offer
 * ([ADR 0014](../docs/adr/0014-offer-sign-in-codes-and-links-to-pateat.md), decisions
 * 5, 7 and 8; [routing dispatch](../docs/routing-dispatch.md#sign-in-offers)).
 *
 * `signIn` is `{codes, links}`: the verification code the web client shows (ADR 0011),
 * for mail and SMS, and the sign-in links of a mail (`sign-in-link.ts`).
 * `authenticatedDomain` is the From domain when fumi itself verifies an aligned DKIM
 * signature of the original (`dkim.ts`), and `null` otherwise.
 *
 * An owner granted `signIn` is offered a source only when `signIn` has a code or a link.
 * Links are offered only to an owner granted `authenticatedDomain` too, and only when it
 * is not `null`. The DKIM check runs only for an owner granted `authenticatedDomain` that
 * will be offered the source. Nothing here is logged: codes and links are secrets.
 */
import { authenticatedDomain, resolveTxtOverHttps } from "./dkim.ts";
import type { ResolveTxt } from "./dkim.ts";
import { htmlToText } from "./html-text.ts";
import { extractSignInLinks, SIGN_IN_LINK_LIMITS } from "./sign-in-link.ts";
import type { SignInLink } from "./sign-in-link.ts";
import { extractVerificationCode } from "./verification-code.ts";
import type { VerificationCode } from "./verification-code.ts";

export interface SignInOffer {
  /** At most one, in the extractor's `{value, display}` shape. */
  codes: VerificationCode[];
  /** At most three, mail only. */
  links: SignInLink[];
}

export interface SignInBody {
  text: string | null;
  html: string | null;
  /** False when a part was too large to read whole: no link is offered then, since
   * what was left unread could refuse one. */
  complete: boolean;
}

export interface SignInSource {
  channel: "mail" | "sms";
  subject: string;
  /** The body parts, read only when the owner is granted `signIn`. `null` when they
   * cannot be read: no code or link is offered then. */
  body(): Promise<SignInBody | null>;
  /** The original bytes, read only for the DKIM check. `null` for an SMS or when the
   * stored original is not the one routed. */
  original(): Promise<Uint8Array | ReadableStream<Uint8Array> | null>;
}

export interface SignInGrants {
  signIn: boolean;
  authenticatedDomain: boolean;
}

export interface SignInFieldOptions {
  resolveTxt?: ResolveTxt;
  now?: number;
}

/** The whole DKIM check, key lookups and body read included. An owner offer at ingress
 * has twenty seconds from receipt. */
export const SIGN_IN_DKIM_TIMEOUT_MS = 5_000;
/** UTF-8 bytes of a part read for links: the link extractor reads at most 512 Ki
 * characters, and a character takes at most 3 bytes in UTF-8 (4 for a surrogate pair,
 * which is 2 characters). */
export const SIGN_IN_PART_BYTES = SIGN_IN_LINK_LIMITS.bodyCharacters * 3;

/**
 * The granted fields, or `null` when an owner granted `signIn` must not be offered the
 * source because there is no code and no link. A field that is not granted is absent.
 */
export async function signInFields(
  source: SignInSource,
  grants: SignInGrants,
  options: SignInFieldOptions = {},
): Promise<{ signIn?: SignInOffer; authenticatedDomain?: string | null } | null> {
  let codes: VerificationCode[] = [];
  let links: SignInLink[] = [];
  if (grants.signIn) {
    const body = await source.body();
    if (body) {
      // The same text the web client reads a code from: the text part, or for mail with
      // only HTML, its HTML as text (src/mail-preview.ts).
      const code = extractVerificationCode(
        source.subject,
        body.text ?? (body.html === null ? "" : htmlToText(body.html)),
      );
      if (code) codes = [code];
      // A link is only worth reading for an owner that can check it against a verified
      // sender domain.
      if (source.channel === "mail" && grants.authenticatedDomain && body.complete)
        links = extractSignInLinks(source.subject, { text: body.text, html: body.html });
    }
    if (!codes.length && !links.length) return null;
  }
  const fields: { signIn?: SignInOffer; authenticatedDomain?: string | null } = {};
  if (grants.authenticatedDomain) {
    const domain = source.channel === "mail" ? await verifiedDomain(source, options) : null;
    fields.authenticatedDomain = domain;
    if (domain === null) links = [];
  }
  if (grants.signIn) {
    if (!codes.length && !links.length) return null;
    fields.signIn = { codes, links };
  }
  return fields;
}

async function verifiedDomain(source: SignInSource, options: SignInFieldOptions) {
  let original: Awaited<ReturnType<SignInSource["original"]>>;
  try {
    original = await source.original();
  } catch {
    return null;
  }
  if (!original) return null;
  return authenticatedDomain(original, {
    resolveTxt: options.resolveTxt ?? resolveTxtOverHttps,
    ...(options.now === undefined ? {} : { now: options.now }),
    timeoutMs: SIGN_IN_DKIM_TIMEOUT_MS,
  });
}

/** A stored body part, at most SIGN_IN_PART_BYTES of it; `null` when the mail has no
 * such part and `undefined` when the stored object is missing. */
export async function readSignInPart(
  bucket: R2Bucket,
  key: string | null,
): Promise<{ value: string; whole: boolean } | null | undefined> {
  if (!key) return null;
  let object: R2ObjectBody | null;
  try {
    object = await bucket.get(key, { range: { offset: 0, length: SIGN_IN_PART_BYTES } });
  } catch (error) {
    // A range on an empty object can be refused as unsatisfiable: an empty part is "".
    if ((await bucket.head(key))?.size === 0) return { value: "", whole: true };
    throw error;
  }
  if (!object) return undefined;
  const whole = object.size <= SIGN_IN_PART_BYTES;
  const value = new TextDecoder().decode(await object.arrayBuffer());
  return { value: whole ? value : value.replace(/\uFFFD+$/u, ""), whole };
}

/** The original's bytes when the stored object's SHA-256 is `sha256`, the one routed;
 * `null` when it is missing or another. */
export async function routedOriginal(
  bucket: R2Bucket,
  rawKey: string,
  sha256: string,
): Promise<ReadableStream<Uint8Array> | null> {
  const object = await bucket.get(rawKey);
  if (!object) return null;
  const stored = object.checksums.sha256
    ? Array.from(new Uint8Array(object.checksums.sha256), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
    : null;
  if (stored !== sha256) {
    await Promise.race([object.body.cancel().catch(() => undefined), Promise.resolve()]);
    return null;
  }
  return object.body;
}
