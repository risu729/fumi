// How every bulk import stores one original (ADR 0004, ADR 0006): the raw object and its
// receipt with conditional writes, then the catalog row in one fenced commit.

import {
  commitSource,
  readCheckpoint,
  type ScanCheckpoint,
  type SourceObservation,
} from "../catalog/catalog.ts";
import { ARCHIVE_LIMITS } from "../catalog/limits.ts";

export interface ArchiveEnvironment {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}

/** A fixed code only: causes can hold SQL parameters, object keys or folder names. */
export class ImportError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const encoder = new TextEncoder();

/**
 * A raw message too large to hold in memory: its exact size, and a pass over its bytes
 * that can be started again. Imports have no size limit of their own (only live capture
 * has Email Routing's 25 MiB), so a transport streams what it cannot buffer.
 */
export interface RawStream {
  size: number;
  chunks: () => AsyncIterable<Uint8Array>;
}

/** The SHA-256 and size of a streamed message, in one pass over it. */
export async function digestChunks(chunks: RawStream["chunks"]) {
  const digest = new crypto.DigestStream("SHA-256");
  const writer = digest.getWriter();
  let size = 0;
  for await (const chunk of chunks()) {
    size += chunk.byteLength;
    await writer.write(chunk);
  }
  await writer.close();
  const sha256 = Array.from(new Uint8Array(await digest.digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return { sha256, size };
}

/**
 * Streams a raw message into one conditional put. R2 checks the length and the SHA-256
 * in `options`, so bytes that changed since they were hashed are never stored.
 */
async function putStream(
  bucket: R2Bucket,
  key: string,
  source: RawStream,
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

/** What the receipts of every import have. */
interface Provenance {
  rawKey: string;
  rawSize: number;
  rawSha256: string;
}

/** What differs between the originals of two kinds of import. */
export interface OriginalFormat<P extends Provenance> {
  /** Starts the error codes: `gmail` gives `gmail_source_conflict`. */
  code: string;
  /** The code of a receipt larger than the catalog reads. */
  receiptTooLarge: string;
  parse: (value: unknown) => P | null;
  receivedAt: (provenance: P) => string;
  metadata: (provenance: P, ingestId: string) => Record<string, string>;
  /** Whether a stored raw object is this original. */
  rawMatches: (raw: R2Object, provenance: P) => boolean;
  /** Whether a stored receipt is for the same message of the same account. */
  sameMessage: (stored: P, proposed: P) => boolean;
  observation: (provenance: P) => Pick<SourceObservation, "gmail" | "pst">;
}

/**
 * What a caller already knows when it stores a source, to save catalog reads.
 *
 * - `absent`: the caller looked up this message's row in the same run and found none, so
 *   the previous-key check is skipped.
 * - `checkpoint`: an `archive_scan` row shared by the caller's consecutive stores. The
 *   commit fences on `revision >= checkpoint.revision` and on no newer observation of
 *   this raw key, so an older revision stays valid for a key the catalog has not seen;
 *   a refused commit reads the row again and replaces the shared value.
 */
export interface StoreContext {
  absent?: boolean;
  checkpoint?: { value?: ScanCheckpoint };
}

/** `ingest/2026-01-02/<ingest ID>/raw.eml` gives its prefix and the ingest ID. */
export function splitRawKey(rawKey: string) {
  const prefix = rawKey.slice(0, -"/raw.eml".length);
  return { prefix, ingestId: prefix.slice(prefix.lastIndexOf("/") + 1) };
}

/** Whether a receipt fits what the catalog reads; a larger one is never stored. */
export const receiptFits = (provenance: unknown) =>
  encoder.encode(JSON.stringify(provenance)).byteLength <= ARCHIVE_LIMITS.receiptBytes;

/** Writes the raw object, or finds the same one already there. */
async function storeRaw<P extends Provenance>(
  bucket: R2Bucket,
  format: OriginalFormat<P>,
  proposed: P,
  bytes: Uint8Array | RawStream,
) {
  const { rawKey, rawSha256 } = proposed;
  const conflict = () => new ImportError(`${format.code}_source_conflict`);
  // A buffered original goes straight to a conditional put; a refused put is compared
  // below. A streamed one is checked first, so a replay never streams it only to be refused.
  if (!(bytes instanceof Uint8Array)) {
    const existing = await bucket.head(rawKey);
    if (existing) {
      if (!format.rawMatches(existing, proposed)) throw conflict();
      return;
    }
  }
  const options = {
    sha256: rawSha256,
    onlyIf: { etagDoesNotMatch: "*" },
    customMetadata: format.metadata(proposed, splitRawKey(rawKey).ingestId),
  };
  const stored =
    bytes instanceof Uint8Array
      ? await bucket.put(rawKey, bytes, options)
      : await putStream(bucket, rawKey, bytes, options);
  if (stored) return;
  const raced = await bucket.head(rawKey);
  if (!raced || !format.rawMatches(raced, proposed)) throw conflict();
}

/** Writes the receipt, or returns the one an earlier run wrote for the same original. */
async function storeReceipt<P extends Provenance>(
  bucket: R2Bucket,
  format: OriginalFormat<P>,
  proposed: P,
  receiptKey: string,
): Promise<P> {
  const stored = await bucket.put(receiptKey, encoder.encode(JSON.stringify(proposed)), {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/json" },
  });
  // A receipt this call wrote holds exactly `proposed`; only an existing one is read back.
  if (stored) return proposed;
  const conflict = () => new ImportError(`${format.code}_receipt_conflict`);
  const receipt = await bucket.get(receiptKey);
  if (!receipt || receipt.size > ARCHIVE_LIMITS.receiptBytes) {
    await receipt?.body.cancel();
    throw conflict();
  }
  // A read error is retried by the step; only a receipt that does not parse conflicts.
  const text = await receipt.text();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw conflict();
  }
  const provenance = format.parse(value);
  if (
    !provenance ||
    provenance.rawKey !== proposed.rawKey ||
    provenance.rawSha256 !== proposed.rawSha256 ||
    provenance.rawSize !== proposed.rawSize ||
    !format.sameMessage(provenance, proposed)
  )
    throw conflict();
  return provenance;
}

/**
 * Stores one original. Its caller has checked `proposed` and its identity. Returns the
 * committed provenance: `proposed`, or the receipt an earlier run wrote for this message.
 */
export async function storeOriginal<P extends Provenance>(
  env: ArchiveEnvironment,
  format: OriginalFormat<P>,
  proposed: P,
  bytes: Uint8Array | RawStream,
  shared: StoreContext["checkpoint"],
): Promise<P> {
  if (!receiptFits(proposed)) throw new ImportError(format.receiptTooLarge);
  const { prefix, ingestId } = splitRawKey(proposed.rawKey);
  const receiptKey = `${prefix}/receipt.json`;
  await storeRaw(env.MAIL_ARCHIVE, format, proposed, bytes);
  const provenance = await storeReceipt(env.MAIL_ARCHIVE, format, proposed, receiptKey);
  const session = env.MAIL_CATALOG.withSession("first-primary");
  for (let attempt = 0; attempt < 5; attempt++) {
    // A checkpoint read earlier in the caller's run is still a valid fence (see
    // StoreContext); after a refused commit it is read again.
    const checkpoint =
      (attempt === 0 ? shared?.value : undefined) ??
      // oxlint-disable-next-line no-await-in-loop -- Retry only bounded observation CAS conflicts with other observations.
      (await readCheckpoint(session));
    if (shared) shared.value = checkpoint;
    // oxlint-disable-next-line no-await-in-loop -- Catalog and provenance commit in one fenced transaction.
    const result = await commitSource(
      session,
      checkpoint,
      {
        ingestId,
        rawKey: proposed.rawKey,
        receiptKey,
        receivedAt: format.receivedAt(provenance),
        snapshot: null,
        forward: null,
        rawState: "present",
        receiptState: "valid",
        rawSize: proposed.rawSize,
        rawSha256: proposed.rawSha256,
        notifyEvents: false,
        ...format.observation(provenance),
      },
      [],
    );
    if (result.committed && result.indexed === 1) return provenance;
  }
  throw new ImportError(`${format.code}_catalog_busy`);
}
