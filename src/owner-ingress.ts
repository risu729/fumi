// Exclusive owner offers from the email handler (ADR 0012). Mail content stays untrusted
// data: it is matched by the adopted CEL rules and passed only as granted fields.
import PostalMime from "postal-mime";
import { readEscapePairs } from "./iso-2022-jp.ts";
import { indexArchiveSource } from "./reconcile.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import {
  addressList,
  boundedAddress,
  boundedRecipients,
  GRANTED_HTML_BYTES,
  grantedHtmlText,
  ingressOwnerMatches,
  offerOwnerAtIngress,
} from "./routing-dispatch.ts";
import type { IngressOwnerResult, RoutingDispatchRuntime } from "./routing-dispatch.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { RoutingMetadata } from "./routing.ts";

export const INGRESS_OWNER_LIMITS = {
  /** Larger originals wait for the MIME Workflow. A one-time code mail is a few KiB. */
  rawBytes: 256 * 1024,
  /** The text an owner offer may carry, as for a text grant from the extraction. */
  textBytes: 16 * 1024,
  /** Headers parsed before giving up, as in MIME extraction. */
  headersBytes: 64 * 1024,
  partCount: 64,
  nestingDepth: 16,
  /** No offer starts later than this after receipt, inside the email event's
   * `waitUntil` lifetime. */
  windowMs: 20_000,
  /** Catalog commits that lose a revision race are tried again this many times. */
  catalogTries: 3,
  /** The MIME Workflow is requested at the latest this long after preparation starts. */
  prepareMs: 5_000,
} as const;

export type PreparedOwnerOffer =
  | {
      status: "ready";
      config: DispatchConfiguration;
      metadata: RoutingMetadata;
      text: string | null;
      /** The decoded parts and the original bytes, for `signIn` and
       * `authenticatedDomain`. */
      mail: { text: string | null; html: string | null; raw: Uint8Array };
    }
  | {
      status: "skipped";
      reason:
        | "oversize"
        | "no_owner"
        | "invalid_mime"
        | "no_match"
        | "text_unavailable"
        | "catalog_unavailable"
        | "late";
    };

const encoder = new TextEncoder();

/**
 * Decides from the original bytes in memory whether an exclusive owner would be offered
 * this message, and if so catalogues it so the offer can be fenced on the catalog row.
 * It never throws for mail content: anything it cannot read leaves the message to the
 * MIME Workflow, which offers it as before.
 */
export async function prepareOwnerOffer(
  env: Env,
  rawKey: string,
  bytes: Uint8Array,
  /** No catalog commit starts after this instant (epoch milliseconds). */
  deadline = Number.POSITIVE_INFINITY,
): Promise<PreparedOwnerOffer> {
  // Checked before any parsing, so a large message costs nothing here.
  if (bytes.byteLength > INGRESS_OWNER_LIMITS.rawBytes)
    return { status: "skipped", reason: "oversize" };
  const config = await loadDispatchConfiguration(env);
  if (!config?.artifact.enabled || config.owners.length === 0)
    return { status: "skipped", reason: "no_owner" };
  // postal-mime tolerates broken mail. Like MIME extraction, refuse input that does not
  // start with a header line, so the owner is not offered mail the Workflow will fail.
  const start = new TextDecoder("latin1").decode(
    bytes.subarray(0, INGRESS_OWNER_LIMITS.headersBytes + 4),
  );
  if (!/^[!-9;-~]+:[^\r\n]*(?:\r?\n|$)/.test(start) || !/\r?\n\r?\n/.test(start))
    return { status: "skipped", reason: "invalid_mime" };
  let mail: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    // Decoded as the extraction decodes it, so the offer holds the same text.
    const parser = readEscapePairs(
      new PostalMime({
        attachmentEncoding: "arraybuffer",
        forceRfc822Attachments: true,
        rfc822Attachments: true,
        maxRfc822NestingDepth: 0,
        maxForwardedAddresses: 64,
        maxNestingDepth: INGRESS_OWNER_LIMITS.nestingDepth,
        maxHeadersSize: INGRESS_OWNER_LIMITS.headersBytes,
        maxPartCount: INGRESS_OWNER_LIMITS.partCount,
      }),
    );
    mail = await parser.parse(bytes);
  } catch {
    return { status: "skipped", reason: "invalid_mime" };
  }
  const metadata: RoutingMetadata = {
    subject: mail.subject ?? "",
    from: boundedAddress(mail.from?.address),
    to: boundedRecipients(addressList(mail.to ?? [])),
    hasAttachments: mail.attachments.length > 0,
  };
  const matches = ingressOwnerMatches(config, metadata);
  if (!matches.length) return { status: "skipped", reason: "no_match" };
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
  if (matches[0]!.owner.offerFields.includes("text") && text === null)
    return { status: "skipped", reason: "text_unavailable" };
  for (let tries = 1; ; tries++) {
    if (Date.now() > deadline) return { status: "skipped", reason: "late" };
    try {
      // oxlint-disable-next-line no-await-in-loop -- A commit that lost a revision race is tried again.
      await indexArchiveSource(env.MAIL_ARCHIVE, env.MAIL_CATALOG, rawKey);
      break;
    } catch {
      if (tries >= INGRESS_OWNER_LIMITS.catalogTries)
        return { status: "skipped", reason: "catalog_unavailable" };
    }
  }
  return {
    status: "ready",
    config,
    metadata,
    text,
    mail: { text: mail.text ?? null, html: mail.html ?? null, raw: bytes },
  };
}

export async function offerPreparedOwner(
  env: Env,
  prepared: Extract<PreparedOwnerOffer, { status: "ready" }>,
  source: { rawKey: string; rawSha256: string; receivedAt: string },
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
    },
    runtime,
  );
}
