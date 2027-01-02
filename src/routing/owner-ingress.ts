// Exclusive owner offers at receipt (ADR 0012), made by src/ingress/receipt-runner.ts. Mail content stays untrusted
// data: it is matched by the adopted CEL rules and passed only as granted fields.
import type { ParsedOnce } from "../extraction/mime-extraction.ts";
import { signInFacts } from "../extraction/sign-in-reading.ts";
import { senderSignals } from "../security/dkim.ts";
import { replyLinkIds } from "../shared/message-ids.ts";
import { priorityGroups } from "./owner-round.ts";
import { earlyOwnerMatches, offerOwnerAtIngress } from "./routing-dispatch-ingress.ts";
import { GRANTED_HTML_BYTES, grantedHtmlText } from "./routing-dispatch-input.ts";
import { addressList, boundedAddress, boundedRecipients } from "./routing-dispatch-source.ts";
import type { IngressOwnerResult } from "./routing-dispatch-ingress.ts";
import type { RoutingDispatchRuntime } from "./routing-dispatch-transport.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import { allNeeds, fieldNeeds } from "./routing-fields.ts";
import type { RoutingMetadata } from "./routing.ts";

export const INGRESS_OWNER_LIMITS = {
  /** Larger originals wait for the MIME Workflow.
   * Measured 2027-01-02: 70 of 4,401 live mails are larger. A one-time code mail is a few KiB. */
  rawBytes: 256 * 1024,
  /** The text an owner offer may carry.
   * From: a text grant from the extraction (`GRANTED_TEXT_BYTES`). */
  textBytes: 16 * 1024,
  /** No offer starts later than this after receipt: the Workflow makes it then.
   * Measured 2027-01-02: 548 mails took 5 s to process on average, and one 21 s. */
  windowMs: 20_000,
  /** The MIME Workflow is requested at the latest this long after the catalog commit
   * starts, and the message is decoded for its owner within the same time.
   * Measured 2027-01-02: 194 mails were in the catalog 2.6 s after receipt at most. */
  prepareMs: 5_000,
} as const;

export type PreparedOwnerOffer =
  | {
      status: "ready";
      config: DispatchConfiguration;
      metadata: RoutingMetadata;
      text: string | null;
      /** Its code and links and the original bytes, for `signIn` and
       * `authenticatedDomain`. */
      mail: { signIn: ParsedOnce["signIn"]; raw: Uint8Array };
    }
  | {
      status: "skipped";
      reason: "oversize" | "no_owner" | "invalid_mime" | "reply" | "no_match" | "text_unavailable";
    };

const encoder = new TextEncoder();

/**
 * Decides from the original bytes in memory whether an exclusive owner would be offered
 * this message. The caller catalogues it, so that the offer can be fenced on its row.
 * It never throws for mail content: anything it cannot read leaves the message to the
 * MIME Workflow, which offers it as before.
 */
export async function prepareOwnerOffer(
  configuration: Promise<DispatchConfiguration | null>,
  original: ParsedOnce,
): Promise<PreparedOwnerOffer> {
  // Checked before any parsing, so a large message costs nothing here.
  if (original.bytes.byteLength > INGRESS_OWNER_LIMITS.rawBytes)
    return { status: "skipped", reason: "oversize" };
  const config = await configuration;
  if (!config?.stored.enabled || config.owners.length === 0)
    return { status: "skipped", reason: "no_owner" };
  let mail: Awaited<ReturnType<ParsedOnce["parsed"]>>["mail"];
  try {
    // Parsed as the extraction parses it, and only once for both: the offer holds the same
    // text, and no owner is offered mail whose extraction is blocked as unreadable.
    ({ mail } = await original.parsed());
  } catch {
    return { status: "skipped", reason: "invalid_mime" };
  }
  const metadata: RoutingMetadata = {
    subject: mail.subject ?? "",
    from: boundedAddress(mail.from?.address),
    to: boundedRecipients(addressList(mail.to ?? [])),
    hasAttachments: mail.attachments.length > 0,
  };
  // What an owner's match or offer names beside the headers, from the bytes in memory.
  const needs = allNeeds(
    config.router.needs.exclusive,
    ...config.owners.map((owner) => fieldNeeds(owner.offerFields)),
  );
  if (needs.sender || needs.signIn) {
    const sender = await senderSignals(original.bytes);
    metadata.authDomain = sender.domain ?? "";
    metadata.dmarc = sender.dmarc;
    if (needs.signIn) Object.assign(metadata, signInFacts(await original.signIn(), sender));
    // Whether it answers mail sent from fumi is read in D1, by the Workflow.
    if (needs.reply && sender.domain && replyLinkIds(mail).length)
      return { status: "skipped", reason: "reply" };
  }
  const matches = earlyOwnerMatches(config, metadata);
  if (matches?.length === 0) return { status: "skipped", reason: "no_match" };
  // As for a text grant from the extraction: the text part, or for mail without one the
  // text a reader of its HTML part sees.
  let text: string | null = null;
  if (mail.text !== undefined)
    text =
      encoder.encode(mail.text).byteLength <= INGRESS_OWNER_LIMITS.textBytes ? mail.text : null;
  // The extracted pass reads at most 512 KiB of HTML; decoding can make a 256 KiB
  // original larger than that.
  else if (mail.html !== undefined && encoder.encode(mail.html).byteLength <= GRANTED_HTML_BYTES)
    try {
      text = grantedHtmlText(mail.html);
    } catch {
      text = null;
    }
  // An offer without every granted field would be refused by the owner for good under
  // the operation ID the Workflow uses too, so it is left to the Workflow.
  const first = matches ? priorityGroups(matches)[0]! : [];
  if (
    text === null &&
    first.length &&
    first.every(({ owner }) => owner.offerFields.includes("text"))
  )
    return { status: "skipped", reason: "text_unavailable" };
  return {
    status: "ready",
    config,
    metadata,
    text,
    mail: { signIn: original.signIn, raw: original.bytes },
  };
}

export async function offerPreparedOwner(
  env: Env,
  prepared: Extract<PreparedOwnerOffer, { status: "ready" }>,
  source: { rawKey: string; rawSha256: string; receivedAt: string; catalogued?: Promise<void> },
  runtime: RoutingDispatchRuntime = {},
): Promise<IngressOwnerResult> {
  return offerOwnerAtIngress(
    env,
    {
      config: prepared.config,
      rawKey: source.rawKey,
      rawSha256: source.rawSha256,
      metadata: prepared.metadata,
      text: prepared.text,
      mail: prepared.mail,
      deadline: Date.parse(source.receivedAt) + INGRESS_OWNER_LIMITS.windowMs,
      ...(source.catalogued ? { catalogued: source.catalogued } : {}),
    },
    runtime,
  );
}
