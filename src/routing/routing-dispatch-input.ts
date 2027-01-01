// The fields of a source that an owner was granted, read for its offer.
import * as v from "valibot";
import { htmlToText } from "../extraction/html-text.ts";
import { DispatchDecodeError, dispatchDigest, readDispatchBytes } from "./plugin-offer.ts";
import { readSignInPart, routedOriginal, signInFields } from "./sign-in-offer.ts";
import type { OfferField } from "./routing-dispatch-config.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type { RoutingDispatchEnvironment } from "./routing-dispatch-transport.ts";
import type { SignInSource } from "./sign-in-offer.ts";

const encoder = new TextEncoder();
/** The most text an owner granted `text` receives, for mail and SMS alike. */
const GRANTED_TEXT_BYTES = 16 * 1024;

/** Largest stored HTML part read for a granted text of mail without a text part, as
 * the classifier reads such mail. */
export const GRANTED_HTML_BYTES = 512 * 1024;

/** A granted text that this extraction cannot supply, whatever later passes do: neither
 * a text part within 16 KiB nor an HTML part whose text fits (see {@link grantedMailText}),
 * or a stored part or manifest that is missing or does not match. A
 * failed R2 read, a timeout or a missing envelope throws an ordinary error instead and
 * is retried. */
export class GrantUnavailableError extends Error {}

/** A stored derivative read for a granted text: bytes that are not UTF-8 do not change
 * on a later read, so they are a {@link GrantUnavailableError}; a deadline, a stall or an
 * R2 error is retried. */
async function readGrantedBytes(body: ReadableStream<Uint8Array>, limit: number) {
  try {
    return await readDispatchBytes(body, limit, 5000);
  } catch (error) {
    if (error instanceof DispatchDecodeError)
      throw new GrantUnavailableError("Granted text unavailable");
    throw error;
  }
}

/** The granted input of an owner or notification offer, or `null` when an owner
 * granted `signIn` must not be offered the source: it has no code, no sign-in link and
 * no subject that names a code (ADR 0014 decision 8 and its amendment of 2026-12-30).
 * Throws {@link GrantUnavailableError} when a granted field cannot be built for this
 * source. */
export async function projectedInput(
  env: RoutingDispatchEnvironment,
  item: RoutingDispatchSource,
  fields: readonly OfferField[],
): Promise<Record<string, unknown> | null> {
  const input: Record<string, unknown> = {};
  for (const field of fields) {
    if (field === "envelope") {
      // The receipt can still arrive after the raw object, so this is retried.
      if (!item.envelope || !item.receivedAt) throw new Error("Trusted envelope unavailable");
      input[field] = { ...item.envelope, receivedAt: item.receivedAt };
    } else if (field === "channel") input[field] = item.metadata.channel ?? "mail";
    else if (field !== "text" && field !== "signIn" && field !== "authenticatedDomain")
      input[field] = item.metadata[field];
  }
  if (fields.includes("signIn") || fields.includes("authenticatedDomain")) {
    const material = signInSource(env, item);
    const granted = {
      signIn: fields.includes("signIn"),
      authenticatedDomain: fields.includes("authenticatedDomain"),
    };
    const signIn = material
      ? await signInFields(material, granted)
      : granted.signIn
        ? null
        : { authenticatedDomain: null };
    if (!signIn) return null;
    Object.assign(input, signIn);
  }
  if (fields.includes("text") && item.basis === "sms") {
    // Bounded like a mail text part; the ingest endpoint takes at most 16 KiB anyway.
    const text = item.sms?.text;
    if (typeof text !== "string" || encoder.encode(text).byteLength > GRANTED_TEXT_BYTES)
      throw new GrantUnavailableError("Granted text unavailable");
    input["text"] = text;
  } else if (fields.includes("text") && item.basis === "ingress") {
    // Decoded from the original bytes whose SHA-256 the source fence checks; bounded to
    // the 16 KiB a granted text may have.
    if (typeof item.ingressText !== "string")
      throw new GrantUnavailableError("Granted text unavailable");
    input["text"] = item.ingressText;
  } else if (fields.includes("text")) {
    input["text"] = await grantedMailText(env, item);
  }
  return input;
}

/** The granted `text` of mail whose only body is HTML: the text a reader sees, within
 * the bound of a granted text. Throws {@link GrantUnavailableError} when it is longer
 * or cannot be converted. */
export function grantedHtmlText(html: string): string {
  let text: string;
  try {
    text = htmlToText(html);
  } catch {
    throw new GrantUnavailableError("Granted text unavailable");
  }
  if (encoder.encode(text).byteLength > GRANTED_TEXT_BYTES)
    throw new GrantUnavailableError("Granted text unavailable");
  return text;
}

/** The granted `text` of an extracted mail: its text part, or for mail without one the
 * text a reader of its HTML part sees ({@link htmlToText}, as the classifier reads such
 * mail). Either is read only as the extraction's manifest describes it. Throws
 * {@link GrantUnavailableError} when it cannot be built: no part, a part or derived text
 * over its bound, or a manifest or part that does not match. */
async function grantedMailText(env: RoutingDispatchEnvironment, item: RoutingDispatchSource) {
  const part = item.bodyTextKey
    ? ({ kind: "text", key: item.bodyTextKey, limit: GRANTED_TEXT_BYTES } as const)
    : item.bodyHtmlKey
      ? ({ kind: "html", key: item.bodyHtmlKey, limit: GRANTED_HTML_BYTES } as const)
      : null;
  if (!part) throw new GrantUnavailableError("Granted text unavailable");
  const manifestObject = await env.MAIL_ARCHIVE.get(item.manifestKey);
  if (!manifestObject || manifestObject.size > 128 * 1024) {
    if (manifestObject)
      await Promise.race([manifestObject.body.cancel().catch(() => undefined), Promise.resolve()]);
    throw new GrantUnavailableError("Granted text unavailable");
  }
  const reference = v.object({
    key: v.literal(part.key),
    sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
    size: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(part.limit)),
  });
  const referenceSchema = v.object({
    rawSha256: v.literal(item.rawSha256),
    // The HTML part is read only when the manifest records no text part.
    body:
      part.kind === "text"
        ? v.object({ text: reference })
        : v.object({ text: v.null(), html: reference }),
  });
  const manifestText = await readGrantedBytes(manifestObject.body, 128 * 1024);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestText) as unknown;
  } catch {
    throw new GrantUnavailableError("Granted text unavailable");
  }
  const parsed = v.safeParse(referenceSchema, parsedJson);
  // No part within its bound, or a manifest that does not describe this source.
  if (!parsed.success) throw new GrantUnavailableError("Granted text unavailable");
  const body = parsed.output.body;
  const expected = part.kind === "html" && "html" in body ? body.html : body.text;
  if (!expected) throw new GrantUnavailableError("Granted text unavailable");
  const object = await env.MAIL_ARCHIVE.get(part.key);
  if (!object || object.size !== expected.size) {
    if (object)
      await Promise.race([object.body.cancel().catch(() => undefined), Promise.resolve()]);
    throw new GrantUnavailableError("Granted text unavailable");
  }
  const value = await readGrantedBytes(object.body, part.limit);
  if ((await dispatchDigest(value)) !== expected.sha256)
    throw new GrantUnavailableError("Granted text unavailable");
  if (part.kind === "text") return value;
  return grantedHtmlText(value);
}

/** What the `signIn` and `authenticatedDomain` fields read: the stored text and HTML
 * parts and the original of a complete extraction, the parts and bytes decoded at
 * ingress, or an SMS's text. A failed source has none. */
function signInSource(
  env: RoutingDispatchEnvironment,
  item: RoutingDispatchSource,
): SignInSource | null {
  if (item.basis === "sms") {
    const text = item.sms?.text ?? null;
    return {
      channel: "sms",
      subject: "",
      body: async () => (text === null ? null : { text, html: null, complete: true }),
      original: async () => null,
    };
  }
  if (item.basis === "ingress") {
    const mail = item.ingressMail;
    if (!mail) return null;
    return {
      channel: "mail",
      subject: item.metadata.subject,
      // Decoded whole from at most 256 KiB of original bytes.
      body: async () => ({ text: mail.text, html: mail.html, complete: true }),
      original: async () => mail.raw,
    };
  }
  if (item.basis !== "mime") return null;
  return {
    channel: "mail",
    subject: item.metadata.subject,
    body: async () => {
      const [text, html] = await Promise.all([
        readSignInPart(env.MAIL_ARCHIVE, item.bodyTextKey),
        readSignInPart(env.MAIL_ARCHIVE, item.bodyHtmlKey),
      ]);
      if (text === undefined || html === undefined) return null;
      return {
        text: text?.value ?? null,
        html: html?.value ?? null,
        complete: (text?.whole ?? true) && (html?.whole ?? true),
      };
    },
    // Only the original whose SHA-256 the source fence checks is read.
    original: () => routedOriginal(env.MAIL_ARCHIVE, item.rawKey, item.rawSha256),
  };
}
