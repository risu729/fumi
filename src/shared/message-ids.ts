/** The Message-IDs that a mail's headers name. They are untrusted claims by the sender. */

export const MESSAGE_ID_LIMITS = {
  /** IDs kept per mail: every In-Reply-To ID, then the References root and newest IDs.
   * Measured 2027-01-02: 18 mails have as many. The root and the newest place them. */
  replyLinks: 21,
  /** Bytes of one Message-ID. Standard: the longest line of a header (RFC 5322, 2.1.1). */
  idBytes: 998,
} as const;

const encoder = new TextEncoder();

/** Message IDs in a stored, untrusted header value; no whitespace or other controls. */
export function messageIds(value: unknown): string[] {
  return typeof value === "string" ? (value.match(/<[^\s<>\p{Cc}]+@[^\s<>\p{Cc}]+>/gu) ?? []) : [];
}

/**
 * The IDs a mail names as earlier mail: all In-Reply-To IDs (a Zendesk reply names two),
 * then the References IDs from the newest back, keeping the root, at most
 * MESSAGE_ID_LIMITS.replyLinks. The mail's own Message-ID and over-long IDs are left out.
 */
export function replyLinkIds(metadata: {
  messageId?: unknown;
  inReplyTo?: unknown;
  references?: unknown;
}): string[] {
  const own = messageIds(metadata.messageId)[0];
  const usable = (id: string) =>
    id !== own && encoder.encode(id).byteLength <= MESSAGE_ID_LIMITS.idBytes;
  const ids = new Set(messageIds(metadata.inReplyTo).filter(usable));
  const references = messageIds(metadata.references).filter(usable);
  if (references.length && ids.size < MESSAGE_ID_LIMITS.replyLinks) ids.add(references[0]!);
  for (const id of references.slice(1).reverse()) {
    if (ids.size >= MESSAGE_ID_LIMITS.replyLinks) break;
    ids.add(id);
  }
  return [...ids].slice(0, MESSAGE_ID_LIMITS.replyLinks);
}
