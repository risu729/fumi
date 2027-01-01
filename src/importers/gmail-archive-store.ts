import {
  type GmailProvenance,
  gmailRawMatches,
  parseGmailProvenance,
} from "../catalog/gmail-provenance.ts";
import {
  type ArchiveEnvironment,
  ImportError,
  type OriginalFormat,
  type RawStream,
  splitRawKey,
  type StoreContext,
  storeOriginal,
} from "./archive-original.ts";

/** The fumi ingest ID of a Gmail message: one per account and message ID, across transports. */
export async function gmailIngestId(namespace: string, id: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(["gmail-import-v1", namespace, id])),
    ),
  );
  digest[6] = ((digest[6] ?? 0) & 15) | 64;
  digest[8] = ((digest[8] ?? 0) & 63) | 128;
  const value = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

const receivedAt = (p: GmailProvenance) => new Date(Number(p.internalDate)).toISOString();

const GMAIL_ORIGINAL: OriginalFormat<GmailProvenance> = {
  code: "gmail",
  receiptTooLarge: "gmail_receipt_conflict",
  parse: parseGmailProvenance,
  receivedAt,
  metadata: (p, ingestId) => ({
    schemaVersion: "1",
    sourceKind: "gmail",
    ingestId,
    receivedAt: receivedAt(p),
    sha256: p.rawSha256,
    gmailNamespace: p.accountNamespace,
    gmailMessageId: p.messageId,
    eventNotifications: "0",
  }),
  rawMatches: gmailRawMatches,
  sameMessage: (stored, proposed) =>
    stored.schemaVersion === proposed.schemaVersion &&
    stored.accountNamespace === proposed.accountNamespace &&
    stored.messageId === proposed.messageId &&
    stored.internalDate === proposed.internalDate,
  observation: (gmail) => ({ gmail }),
};

/** Stores one Gmail-derived original (see `storeOriginal`). Returns the raw key. */
export async function storeGmailSource(
  env: ArchiveEnvironment,
  proposed: GmailProvenance,
  bytes: Uint8Array | RawStream,
  known: StoreContext = {},
): Promise<string> {
  if (!parseGmailProvenance(proposed)) throw new ImportError("gmail_invalid_provenance");
  const size = bytes instanceof Uint8Array ? bytes.byteLength : bytes.size;
  if (size !== proposed.rawSize) throw new ImportError("gmail_invalid_provenance");
  const { accountNamespace, messageId, rawKey } = proposed;
  if (splitRawKey(rawKey).ingestId !== (await gmailIngestId(accountNamespace, messageId)))
    throw new ImportError("gmail_identity_conflict");
  if (!known.absent) {
    const previousKey = await env.MAIL_CATALOG.prepare(
      "SELECT raw_key FROM gmail_messages WHERE account_namespace=? AND message_id=?",
    )
      .bind(accountNamespace, messageId)
      .first<string>("raw_key");
    if (previousKey !== null && previousKey !== rawKey)
      throw new ImportError("gmail_identity_conflict");
  }
  await storeOriginal(env, GMAIL_ORIGINAL, proposed, bytes, known.checkpoint);
  return rawKey;
}
