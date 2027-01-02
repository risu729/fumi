/**
 * The `signIn` and `authenticatedDomain` offer fields of an exclusive owner offer
 * ([ADR 0014](../../docs/adr/0014-offer-sign-in-codes-and-links-to-pateat.md), decisions
 * 5, 7 and 8; [routing dispatch](../../docs/routing-dispatch.md#sign-in-offers)).
 *
 * `signIn` is `{codes, links}`: the verification code the web client shows (ADR 0011),
 * for mail and SMS, and the sign-in links of a mail (`sign-in-link.ts`).
 * `authenticatedDomain` is the From domain when Cloudflare's verdict at receipt
 * authenticates it (`dkim.ts`, ADR 0014 amendment of 2026-12-12), and `null` otherwise.
 *
 * An owner granted `signIn` is offered a source only when `signIn` has a code or a link,
 * or, with both lists empty, when a mail's subject names a one-time code: the code may be
 * a picture the extractor cannot read (ADR 0014 amendment of 2026-12-30).
 * Links are offered only to an owner granted `authenticatedDomain` too, only when it is
 * not `null`, and only when the passing signatures sign what a link reader relies on
 * (`signed`). The check reads the original's header only for an owner granted
 * `authenticatedDomain` that will be offered the source. Nothing here is logged: codes
 * and links are secrets.
 */
import { senderAuthentication } from "../security/dkim.ts";
import type { SenderAuthentication } from "../security/dkim.ts";
import { SIGN_IN_LINK_LIMITS } from "../extraction/sign-in-link.ts";
import type { SignInLink } from "../extraction/sign-in-link.ts";
import { readSignIn } from "../extraction/sign-in-reading.ts";
import type { SignInReading } from "../extraction/sign-in-reading.ts";
import type { VerificationCode } from "../extraction/verification-code.ts";

export interface SignInOffer {
  /** At most one, in the extractor's `{value, display}` shape. */
  codes: VerificationCode[];
  /** At most three, mail only. */
  links: SignInLink[];
}

export interface SignInSource {
  channel: "mail" | "sms";
  /** What fumi read in the message, asked only when the owner is granted `signIn`. `null`
   * when its body cannot be read. */
  reading(): Promise<SignInReading | null>;
  /** The original bytes, read only for the sender check. `null` for an SMS or when the
   * stored original is not the one routed. */
  original(): Promise<Uint8Array | ReadableStream<Uint8Array> | null>;
}

export interface SignInGrants {
  signIn: boolean;
  authenticatedDomain: boolean;
  /** The plugin's match reads `hasCode` or a field like it, so it has chosen itself: a
   * message without a code or link is offered to it too, with empty lists. */
  chosen?: boolean;
  /** An original that cannot be read throws, where it otherwise counts as an unauthenticated
   * sender, whose links are left out. */
  mustReadSender?: boolean;
}

/** UTF-8 bytes of a part read for links: the link extractor reads at most 512 Ki
 * characters, and a character takes at most 3 bytes in UTF-8 (4 for a surrogate pair,
 * which is 2 characters). */
export const SIGN_IN_PART_BYTES = SIGN_IN_LINK_LIMITS.bodyCharacters * 3;

/**
 * The granted fields, or `null` when an owner granted `signIn` must not be offered the
 * source because there is no code and no link, and no subject that names a code. A field
 * that is not granted is absent.
 */
export async function signInFields(
  source: SignInSource,
  grants: SignInGrants,
): Promise<{ signIn?: SignInOffer; authenticatedDomain?: string | null } | null> {
  const reading = grants.signIn ? await source.reading() : null;
  // A body that cannot be read is not offered as one without a code.
  if (grants.signIn && !reading) return null;
  const codes = reading?.code ? [reading.code] : [];
  // A link is offered only to an owner that can check it against a verified sender domain.
  let links = grants.authenticatedDomain ? (reading?.links.links ?? []) : [];
  const offered = () =>
    !grants.signIn ||
    grants.chosen === true ||
    codes.length > 0 ||
    links.length > 0 ||
    // Offered even when neither a code nor a link is found.
    reading?.namesCode === true;
  if (!offered()) return null;
  const fields: { signIn?: SignInOffer; authenticatedDomain?: string | null } = {};
  if (grants.authenticatedDomain) {
    const sender =
      source.channel === "mail" ? await authenticated(source, grants.mustReadSender) : null;
    fields.authenticatedDomain = sender?.domain ?? null;
    if (!sender?.signed) links = [];
  }
  if (!offered()) return null;
  if (grants.signIn) fields.signIn = { codes, links };
  return fields;
}

/** The sender check of the routed original; `null` when it cannot be read and need not be. */
async function authenticated(
  source: SignInSource,
  mustRead = false,
): Promise<SenderAuthentication | null> {
  try {
    const original = await source.original();
    if (original) return await senderAuthentication(original);
  } catch {
    // Without the cause: it can hold mail content.
  }
  if (mustRead) throw new Error("Original unavailable");
  return null;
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

/** What fumi reads in a stored mail; `null` when a stored part is missing. */
export async function storedSignIn(
  bucket: R2Bucket,
  mail: { subject: string; textKey: string | null; htmlKey: string | null },
): Promise<SignInReading | null> {
  const [text, html] = await Promise.all([
    readSignInPart(bucket, mail.textKey),
    readSignInPart(bucket, mail.htmlKey),
  ]);
  if (text === undefined || html === undefined) return null;
  return readSignIn({
    channel: "mail",
    subject: mail.subject,
    text: text?.value ?? null,
    html: html?.value ?? null,
    complete: (text?.whole ?? true) && (html?.whole ?? true),
  });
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
