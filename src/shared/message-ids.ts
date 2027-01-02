/** The Message-IDs that a mail's headers name. They are untrusted claims by the sender. */

/** IDs kept per mail: every In-Reply-To ID, then the References root and newest IDs. */
export const REPLY_LINK_IDS = 21;
/** Bytes of one Message-ID, as RFC 5322 bounds a header line. */
const MESSAGE_ID_BYTES = 998;

const encoder = new TextEncoder();

/** Message IDs in a stored, untrusted header value; no whitespace or other controls. */
export function messageIds(value: unknown): string[] {
  return typeof value === "string" ? (value.match(/<[^\s<>\p{Cc}]+@[^\s<>\p{Cc}]+>/gu) ?? []) : [];
}

/**
 * The IDs a mail names as earlier mail: all In-Reply-To IDs (a Zendesk reply names two),
 * then the References IDs from the newest back, keeping the root, at most
 * REPLY_LINK_IDS. The mail's own Message-ID and over-long IDs are left out.
 */
export function replyLinkIds(metadata: {
  messageId?: unknown;
  inReplyTo?: unknown;
  references?: unknown;
}): string[] {
  const own = messageIds(metadata.messageId)[0];
  const usable = (id: string) => id !== own && encoder.encode(id).byteLength <= MESSAGE_ID_BYTES;
  const ids = new Set(messageIds(metadata.inReplyTo).filter(usable));
  const references = messageIds(metadata.references).filter(usable);
  if (references.length && ids.size < REPLY_LINK_IDS) ids.add(references[0]!);
  for (const id of references.slice(1).reverse()) {
    if (ids.size >= REPLY_LINK_IDS) break;
    ids.add(id);
  }
  return [...ids].slice(0, REPLY_LINK_IDS);
}
