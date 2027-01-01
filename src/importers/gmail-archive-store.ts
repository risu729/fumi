import { commitSource, readCheckpoint, type ScanCheckpoint } from "../catalog/catalog.ts";
import {
  type GmailProvenance,
  gmailRawMatches,
  parseGmailProvenance,
} from "../catalog/gmail-provenance.ts";

export interface GmailArchiveEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}

export class GmailImportError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** The fumi ingest ID of a Gmail message: one per account and message ID, across transports. */
export async function gmailIngestId(namespace: string, id: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(JSON.stringify(["gmail-import-v1", namespace, id])),
    ),
  );
  digest[6] = ((digest[6] ?? 0) & 15) | 64;
  digest[8] = ((digest[8] ?? 0) & 63) | 128;
  const value = hex(digest.buffer);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

/**
 * A raw message too large to hold in memory: its exact size, and a pass over its bytes
 * that can be started again. Imports have no size limit of their own (only live capture
 * has Email Routing's 25 MiB), so a transport streams what it cannot buffer.
 */
export type GmailRawStream = { size: number; chunks: () => AsyncIterable<Uint8Array> };

/**
 * Streams a raw message into one conditional put. R2 checks the length and the SHA-256
 * in `options`, so bytes that changed since they were hashed are never stored.
 */
export async function putStream(
  bucket: R2Bucket,
  key: string,
  source: GmailRawStream,
  options: R2PutOptions,
): Promise<R2Object | null> {
  const { readable, writable } = new FixedLengthStream(source.size);
  const writer = writable.getWriter();
  // Settles to the source's error, or null: handled from the start, so a source that fails
  // while the put is in flight is never an unhandled rejection.
  const pumped = (async () => {
    try {
      for await (const chunk of source.chunks()) await writer.write(chunk);
      await writer.close();
      return null;
    } catch (error) {
      await writer.abort(error).catch(() => undefined);
      return error instanceof Error ? error : new Error(String(error));
    }
  })();
  let stored: R2Object | null;
  try {
    stored = await bucket.put(key, readable, options);
  } catch (error) {
    await writer.abort(error).catch(() => undefined);
    // The source's own error explains a put that failed because the body was aborted.
    throw (await pumped) ?? error;
  }
  // A put whose condition failed may return without reading the body.
  if (!stored) await writer.abort(new Error("put precondition failed")).catch(() => undefined);
  const failure = await pumped;
  if (stored && failure) throw failure;
  return stored;
}

/**
 * What a caller already knows when it stores a source, to save catalog reads.
 *
 * - `absent`: the caller read `gmail_messages` for this account and message ID in the
 *   same run and found no row, so the previous-key check is skipped.
 * - `checkpoint`: an `archive_scan` row shared by the caller's consecutive stores. The
 *   commit fences on `revision >= checkpoint.revision` and on no newer observation of
 *   this raw key, so an older revision stays valid for a key the reconciler has not seen;
 *   a refused commit reads the row again and replaces the shared value.
 */
export interface GmailStoreContext {
  absent?: boolean;
  checkpoint?: { value?: ScanCheckpoint };
}

/**
 * Writes one Gmail-derived source: raw object and receipt with conditional writes, then
 * the catalog row and provider provenance in one fenced commit. Returns the raw key.
 */
export async function storeGmailSource(
  env: GmailArchiveEnvironment,
  proposed: GmailProvenance,
  bytes: Uint8Array | GmailRawStream,
  known: GmailStoreContext = {},
): Promise<string> {
  // The commit below uses `proposed` itself when this call writes the receipt.
  if (!parseGmailProvenance(proposed)) throw new GmailImportError("gmail_invalid_provenance");
  const size = bytes instanceof Uint8Array ? bytes.byteLength : bytes.size;
  const id = proposed.messageId;
  const { rawKey, rawSha256 } = proposed;
  const prefix = rawKey.slice(0, -"/raw.eml".length);
  const ingestId = prefix.slice(prefix.lastIndexOf("/") + 1);
  if (ingestId !== (await gmailIngestId(proposed.accountNamespace, id)))
    throw new GmailImportError("gmail_identity_conflict");
  const receivedAt = new Date(Number(proposed.internalDate)).toISOString();
  if (!known.absent) {
    const previousKey = await env.MAIL_CATALOG.prepare(
      "SELECT raw_key FROM gmail_messages WHERE account_namespace=? AND message_id=?",
    )
      .bind(proposed.accountNamespace, proposed.messageId)
      .first<{ raw_key: string }>();
    if (previousKey && previousKey.raw_key !== rawKey)
      throw new GmailImportError("gmail_identity_conflict");
  }
  const receiptKey = `${prefix}/receipt.json`;
  const receiptBytes = encoder.encode(JSON.stringify(proposed));
  // The reconciler reads at most this much of a receipt; never store a larger one.
  if (receiptBytes.byteLength > 16 * 1024) throw new GmailImportError("gmail_receipt_conflict");
  // A buffered original goes straight to a conditional put; a refused put is compared
  // below. A streamed one is checked first, so a replay never streams it only to be refused.
  const existing = bytes instanceof Uint8Array ? null : await env.MAIL_ARCHIVE.head(rawKey);
  if (existing && !gmailRawMatches(existing, proposed))
    throw new GmailImportError("gmail_source_conflict");
  if (!existing) {
    const options = {
      sha256: rawSha256,
      onlyIf: { etagDoesNotMatch: "*" },
      customMetadata: {
        schemaVersion: "1",
        sourceKind: "gmail",
        ingestId,
        receivedAt,
        sha256: rawSha256,
        gmailNamespace: proposed.accountNamespace,
        gmailMessageId: id,
        eventNotifications: "0",
      },
    };
    const stored =
      bytes instanceof Uint8Array
        ? await env.MAIL_ARCHIVE.put(rawKey, bytes, options)
        : await putStream(env.MAIL_ARCHIVE, rawKey, bytes, options);
    if (!stored) {
      const raced = await env.MAIL_ARCHIVE.head(rawKey);
      if (!raced || !gmailRawMatches(raced, proposed))
        throw new GmailImportError("gmail_source_conflict");
    }
  }
  const storedReceipt = await env.MAIL_ARCHIVE.put(receiptKey, receiptBytes, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/json" },
  });
  // A receipt this call wrote holds exactly `proposed`; only an existing one is read back.
  let provenance: GmailProvenance | null = proposed;
  if (!storedReceipt) {
    const receipt = await env.MAIL_ARCHIVE.get(receiptKey);
    if (!receipt || receipt.size > 16 * 1024) {
      await receipt?.body.cancel();
      throw new GmailImportError("gmail_receipt_conflict");
    }
    provenance = parseGmailProvenance(await receipt.json());
  }
  if (
    !provenance ||
    provenance.schemaVersion !== proposed.schemaVersion ||
    provenance.rawKey !== rawKey ||
    provenance.rawSha256 !== rawSha256 ||
    provenance.accountNamespace !== proposed.accountNamespace ||
    provenance.messageId !== id ||
    provenance.rawSize !== size ||
    provenance.internalDate !== proposed.internalDate
  )
    throw new GmailImportError("gmail_receipt_conflict");
  const session = env.MAIL_CATALOG.withSession("first-primary");
  for (let attempt = 0; attempt < 5; attempt++) {
    // A checkpoint read earlier in the caller's run is still a valid fence (see
    // GmailStoreContext); after a refused commit it is read again.
    const checkpoint =
      (attempt === 0 ? known.checkpoint?.value : undefined) ??
      // oxlint-disable-next-line no-await-in-loop -- Retry only bounded observation CAS conflicts with the live reconciler.
      (await readCheckpoint(session));
    if (known.checkpoint) known.checkpoint.value = checkpoint;
    // oxlint-disable-next-line no-await-in-loop -- Catalog and provider provenance commit in one fenced transaction.
    const result = await commitSource(
      session,
      checkpoint,
      {
        ingestId,
        rawKey,
        receiptKey,
        receivedAt,
        snapshot: null,
        forward: null,
        rawState: "present",
        receiptState: "valid",
        rawSize: size,
        rawSha256,
        notifyEvents: false,
        gmail: provenance,
      },
      [],
    );
    if (result.committed && result.indexed === 1) return rawKey;
  }
  throw new GmailImportError("gmail_catalog_busy");
}
