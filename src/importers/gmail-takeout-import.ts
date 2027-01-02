// Google Takeout transport for the historical Gmail backfill (ADR 0004).
//
// A run reads one account's Takeout mbox objects from the TAKEOUT_ARCHIVE bucket as one
// ordered byte stream and feeds each entry to the same archive path as the other imports.
// The checkpoint is the stream offset of the next unprocessed entry, and it advances only
// in the same D1 batch that records that entry's outcome.

import * as v from "valibot";
import type { ScanCheckpoint } from "../catalog/catalog.ts";
import {
  gmailNamespace,
  parseGmailProvenance,
  takeoutLabelsFit,
  takeoutObjectKey,
} from "../catalog/gmail-provenance.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { digestChunks, ImportError, type RawStream, receiptFits } from "./archive-original.ts";
import { gmailIngestId, storeGmailSource } from "./gmail-archive-store.ts";
import {
  MboxrdUnescaper,
  TAKEOUT_READ_LIMITS,
  TakeoutMboxError,
  TakeoutMboxSplitter,
  type TakeoutItem,
  type TakeoutLarge,
  unescapeMboxrd,
} from "./gmail-takeout-mbox.ts";
import {
  type ChunkResult,
  configParts,
  type ImportEnvironment,
  type Importer,
  type ImportRun,
  type Outcome,
  withRun,
} from "./import-run.ts";

const configSchema = v.strictObject({
  runId: v.custom<string>(gmailNamespace),
  accountNamespace: v.custom<string>(gmailNamespace),
  /** The account's mbox objects in stream order, with their exact sizes. */
  objects: v.pipe(
    v.array(
      v.strictObject({
        key: v.custom<string>(takeoutObjectKey),
        size: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
      }),
    ),
    v.minLength(1),
    v.maxLength(64),
    v.check((objects) => new Set(objects.map(({ key }) => key)).size === objects.length),
    v.check((objects) => Number.isSafeInteger(totalSize(objects))),
  ),
  onConflict: configParts.onConflict,
  /**
   * A Gmail message ID starts with the receipt time in milliseconds (`id >> 20`), and
   * the From_ date is that time in whole seconds. An entry that disagrees stops the run,
   * because mail body text can imitate an entry boundary. Set false only after review.
   */
  checkIdDate: v.optional(v.boolean(), true),
  attempt: configParts.attempt,
  /** Stream offsets of entries. */
  skip: configParts.skip(0),
});
export type TakeoutConfig = v.InferOutput<typeof configSchema>;

const totalSize = (objects: readonly { size: number }[]) =>
  objects.reduce((sum, { size }) => sum + size, 0);

export const TAKEOUT: Importer<TakeoutConfig> = {
  name: "takeout",
  event: "gmail_takeout",
  secret: "GMAIL_TAKEOUT_CONFIG",
  workflow: "GMAIL_TAKEOUT",
  table: "gmail_takeout_runs",
  sizeColumn: "total_bytes",
  positionColumn: "next_offset",
  stopColumn: "stop_offset",
  schema: configSchema,
  source: ({ objects }) => objects,
  size: ({ objects }) => totalSize(objects),
  failureCodes: [
    "takeout_offset_mismatch",
    "takeout_object_missing",
    "takeout_object_size_mismatch",
    "takeout_offset_outside_objects",
    "gmail_identity_conflict",
    "gmail_source_conflict",
    "gmail_receipt_conflict",
    "gmail_catalog_busy",
  ],
  runChunk: runTakeoutChunk,
};

export const TAKEOUT_CHUNK_LIMITS = {
  /** Entries processed per chunk, which is one step of the Workflow.
   * From: 0.6 to 1.1 s for an entry (docs/gmail-import.md), so two of the step's 15
   * minutes. */
  entries: 100,
  /** Stream bytes one chunk reads, after its first entry.
   * From: 16 reads of `TAKEOUT_READ_LIMITS.readBytes`. */
  bytes: 128 * 1024 * 1024,
} as const;

/** Reads the stream from `offset` to `until` (default: its end) in ranged reads. */
async function* readStream(
  bucket: R2Bucket,
  config: TakeoutConfig,
  offset: number,
  until = totalSize(config.objects),
) {
  let start = 0;
  for (const object of config.objects) {
    const end = Math.min(start + object.size, until);
    for (let position = Math.max(offset, start); position < end;) {
      const length = Math.min(TAKEOUT_READ_LIMITS.readBytes, end - position);
      // oxlint-disable-next-line no-await-in-loop -- One bounded range in memory at a time.
      const part = await bucket.get(object.key, { range: { offset: position - start, length } });
      if (!part) throw new ImportError("takeout_object_missing");
      // oxlint-disable-next-line no-await-in-loop -- The splitter consumes each range in order.
      const bytes = new Uint8Array(await part.arrayBuffer());
      if (bytes.byteLength !== length) throw new ImportError("takeout_object_size_mismatch");
      position += length;
      yield { bytes, last: position === totalSize(config.objects) };
    }
    start += object.size;
    if (start >= until) return;
  }
}

/**
 * A message too large to buffer, read from the archive and unescaped in chunks. Each
 * call of `chunks` reads the object again, so a pass holds one read at a time.
 */
function largeRaw(bucket: R2Bucket, config: TakeoutConfig, item: TakeoutLarge) {
  return async function* () {
    const unescaper = new MboxrdUnescaper();
    for await (const { bytes } of readStream(
      bucket,
      config,
      item.rawOffset,
      item.rawOffset + item.size,
    ))
      yield unescaper.push(bytes);
    yield unescaper.end();
  };
}

function objectAt(config: TakeoutConfig, offset: number): string {
  let start = 0;
  for (const object of config.objects) {
    if (offset < start + object.size) return object.key;
    start += object.size;
  }
  throw new ImportError("takeout_offset_outside_objects");
}

interface ItemDetails {
  fromDate: number;
  rawSha256?: string;
  rawKey?: string;
  size?: number;
}

/** The account's stored original of an entry's message, and the entry it came from. */
interface ExistingMessage {
  raw_key: string;
  raw_sha256: string | null;
  raw_state: string | null;
  receipt_state: string | null;
  run_id: string | null;
  entry_offset: number | null;
}

/** One chunk of a run: its entries, in stream order. */
class TakeoutChunk {
  readonly #env: ImportEnvironment;
  readonly #config: TakeoutConfig;
  readonly #run: ImportRun;
  readonly #skip: ReadonlySet<number>;
  /** One catalog checkpoint read serves the chunk's stores (see StoreContext). */
  readonly #catalog: { value?: ScanCheckpoint } = {};

  constructor(env: ImportEnvironment, config: TakeoutConfig, run: ImportRun) {
    this.#env = env;
    this.#config = config;
    this.#run = run;
    this.#skip = new Set(config.skip);
  }

  /** Records an entry's outcome and moves the checkpoint past it, in one batch. */
  async #record(item: TakeoutItem, outcome: Outcome, details: ItemDetails, labels?: string) {
    const db = this.#env.MAIL_CATALOG;
    const { runId, accountNamespace } = this.#config;
    const held = this.#run.held();
    const fence = `EXISTS(SELECT 1 FROM gmail_takeout_runs WHERE ${held.sql})`;
    const statements = [
      db
        .prepare(
          `INSERT INTO gmail_takeout_items(run_id,entry_offset,message_id,outcome,from_date,raw_size,raw_sha256,raw_key)
          SELECT ?,?,?,?,?,?,?,? WHERE ${fence}
          ON CONFLICT(run_id,entry_offset) DO UPDATE SET outcome=excluded.outcome,raw_sha256=excluded.raw_sha256,
            raw_key=excluded.raw_key`,
        )
        .bind(
          runId,
          item.offset,
          item.messageId,
          outcome,
          details.fromDate,
          details.size ?? null,
          details.rawSha256 ?? null,
          details.rawKey ?? null,
          ...held.args,
        ),
    ];
    // A message another transport stored first gets its Takeout label names here.
    if (labels !== undefined && details.rawKey)
      statements.push(
        db
          .prepare(
            `INSERT INTO gmail_takeout_labels(raw_key,account_namespace,message_id,labels,run_id,entry_offset)
            SELECT ?,?,?,?,?,? WHERE ${fence} ON CONFLICT(raw_key) DO NOTHING`,
          )
          .bind(
            details.rawKey,
            accountNamespace,
            item.messageId,
            labels,
            runId,
            item.offset,
            ...held.args,
          ),
      );
    await this.#run.commit(
      statements,
      db
        .prepare(`UPDATE gmail_takeout_runs SET next_offset=?,lease_until=? WHERE ${held.sql}`)
        .bind(item.end, this.#run.leaseUntil(), ...held.args),
      { offset: item.end, position: item.end },
      outcome === "imported" ? details.rawKey : undefined,
    );
  }

  async #passSkipped(item: TakeoutItem) {
    // A step that timed out may have stored this entry after the run stopped.
    const stored = await this.#env.MAIL_CATALOG.prepare(
      "SELECT raw_key FROM gmail_takeout_labels WHERE run_id=? AND entry_offset=?",
    )
      .bind(this.#config.runId, item.offset)
      .first<string>("raw_key");
    await this.#record(item, stored ? "imported" : "skipped", {
      fromDate: item.fromDate,
      ...(stored ? { rawKey: stored } : {}),
    });
  }

  /**
   * An entry's original bytes and their SHA-256. One unescaped copy at a time: made here,
   * per entry, not for a whole push. A large entry is never held whole: it is hashed in
   * one pass and stored in a second.
   */
  async #original(item: TakeoutItem) {
    if (item.kind === "entry") {
      const raw = unescapeMboxrd(item.raw);
      return { raw, rawSha256: await sha256Hex(raw), size: raw.byteLength };
    }
    const chunks = largeRaw(this.#env.TAKEOUT_ARCHIVE, this.#config, item);
    const { sha256: rawSha256, size } = await digestChunks(chunks);
    return { raw: { size, chunks }, rawSha256, size };
  }

  /** Decides an entry whose message the account already has; the original is kept. */
  async #compare(
    item: TakeoutItem,
    existing: ExistingMessage,
    original: { rawSha256: string; size: number },
  ): Promise<ChunkResult | null> {
    if (existing.raw_state !== "present" || existing.receipt_state !== "valid")
      return this.#run.stop("takeout_existing_source_invalid");
    const { runId, onConflict } = this.#config;
    const rawKey = existing.raw_key;
    const details = { ...original, fromDate: item.fromDate, rawKey };
    const same = existing.raw_sha256 === original.rawSha256;
    // This entry was stored by this run before its outcome was recorded.
    if (existing.run_id === runId && existing.entry_offset === item.offset) {
      if (!same) return this.#run.stop("takeout_raw_conflict");
      await this.#record(item, "imported", details);
      return null;
    }
    if (!same && onConflict === "stop") {
      await this.#env.MAIL_CATALOG.prepare(
        `INSERT INTO gmail_takeout_items(run_id,entry_offset,message_id,outcome,from_date,raw_size,raw_sha256,raw_key)
        VALUES (?,?,?,'conflict',?,?,?,?) ON CONFLICT(run_id,entry_offset) DO NOTHING`,
      )
        .bind(
          runId,
          item.offset,
          item.messageId,
          item.fromDate,
          original.size,
          original.rawSha256,
          rawKey,
        )
        .run();
      return this.#run.stop("takeout_raw_conflict");
    }
    // A conflict's labels describe the differing Takeout copy, not the stored original.
    const labels = same ? item.labels : undefined;
    await this.#record(item, same ? "verified" : "conflict", details, labels);
    return null;
  }

  /** Stores an entry whose message the account does not have yet. */
  async #store(
    item: TakeoutItem,
    original: { raw: Uint8Array | RawStream; rawSha256: string; size: number },
  ): Promise<ChunkResult | null> {
    const { runId, accountNamespace } = this.#config;
    const { raw, rawSha256, size } = original;
    const day = new Date(item.fromDate).toISOString().slice(0, 10);
    const rawKey = `ingest/${day}/${await gmailIngestId(accountNamespace, item.messageId)}/raw.eml`;
    const proposed = parseGmailProvenance({
      schemaVersion: "gmail-takeout-v1",
      accountNamespace,
      messageId: item.messageId,
      threadId: item.threadId,
      internalDate: String(item.fromDate),
      labelIds: [],
      importedAt: new Date().toISOString(),
      rawKey,
      rawSize: size,
      rawSha256,
      takeout: {
        runId,
        objectKey: objectAt(this.#config, item.offset),
        entryOffset: item.offset,
        labels: item.labels,
      },
    });
    if (!proposed) return this.#run.stop("takeout_invalid_provenance");
    if (!receiptFits(proposed)) return this.#run.stop("takeout_receipt_too_large");
    // The caller found no gmail_messages row for this message ID.
    await storeGmailSource(this.#env, proposed, raw, { absent: true, checkpoint: this.#catalog });
    await this.#record(item, "imported", { fromDate: item.fromDate, rawSha256, size, rawKey });
    return null;
  }

  async #handle(item: TakeoutItem): Promise<ChunkResult | null> {
    if (item.offset !== this.#run.offset) throw new ImportError("takeout_offset_mismatch");
    if (this.#skip.has(item.offset)) {
      await this.#passSkipped(item);
      return null;
    }
    if (this.#config.checkIdDate) {
      const lag = Number(BigInt(`0x${item.messageId}`) >> 20n) - item.fromDate;
      if (!(lag >= 0 && lag < 1000)) return this.#run.stop("takeout_id_date_mismatch");
    }
    if (!takeoutLabelsFit(item.labels)) return this.#run.stop("takeout_labels_too_long");
    const original = await this.#original(item);
    const existing = await this.#env.MAIL_CATALOG.prepare(
      `SELECT g.raw_key,s.raw_sha256,s.raw_state,s.receipt_state,l.run_id,l.entry_offset
      FROM gmail_messages g LEFT JOIN archive_sources s ON s.raw_key=g.raw_key
      LEFT JOIN gmail_takeout_labels l ON l.raw_key=g.raw_key
      WHERE g.account_namespace=? AND g.message_id=?`,
    )
      .bind(this.#config.accountNamespace, item.messageId)
      .first<ExistingMessage>();
    if (!existing) return this.#store(item, original);
    return this.#compare(item, existing, { rawSha256: original.rawSha256, size: original.size });
  }

  // The splitter returns the entries before an error and throws it on the next call, so
  // they are handled first and the checkpoint reaches the stop. Every item is handled or
  // dropped before the next push, which may overwrite its raw bytes.
  async #handleAll(items: TakeoutItem[]): Promise<ChunkResult | "limit" | null> {
    for (const item of items) {
      if (this.#run.processed >= TAKEOUT_CHUNK_LIMITS.entries) return "limit";
      // oxlint-disable-next-line no-await-in-loop -- Entries commit in stream order behind one checkpoint.
      const outcome = await this.#handle(item);
      if (outcome) return outcome;
    }
    return null;
  }

  /** Reads and handles entries until the chunk's limits, the end or a stop. */
  async #read(): Promise<ChunkResult | null> {
    const { offset } = this.#run;
    const splitter = new TakeoutMboxSplitter(undefined, offset);
    let read = 0;
    for await (const { bytes, last } of readStream(
      this.#env.TAKEOUT_ARCHIVE,
      this.#config,
      offset,
    )) {
      read += bytes.byteLength;
      let outcome = await this.#handleAll(splitter.push(bytes));
      if (outcome === null && last) outcome = await this.#handleAll(splitter.end());
      if (outcome !== null && outcome !== "limit") return outcome;
      const { processed } = this.#run;
      if (outcome === "limit" || processed >= TAKEOUT_CHUNK_LIMITS.entries) break;
      if (read >= TAKEOUT_CHUNK_LIMITS.bytes && processed > 0) break;
    }
    return null;
  }

  async process(): Promise<ChunkResult> {
    const { objects } = this.#config;
    // A changed or missing object would shift every later offset: check all sizes first.
    const heads = await Promise.all(objects.map(({ key }) => this.#env.TAKEOUT_ARCHIVE.head(key)));
    if (heads.some((head, index) => head?.size !== objects[index]!.size))
      return this.#run.stop("takeout_object_size_mismatch");
    try {
      return (await this.#read()) ?? (await this.#run.finish());
    } catch (error) {
      if (!(error instanceof TakeoutMboxError)) throw error;
      return this.#run.stop(error.code, error.offset);
    }
  }
}

/**
 * Processes up to TAKEOUT_CHUNK_LIMITS.entries entries from the run's checkpoint. The memory
 * held is the splitter's bounded buffer, one read range and at most one unescaped copy
 * of a message: each entry is a view of that buffer, handled before the next push. A
 * large entry adds one more read range and its unescaped copy while it is streamed.
 */
export function runTakeoutChunk(
  env: ImportEnvironment,
  config: TakeoutConfig,
): Promise<ChunkResult> {
  return withRun(env, TAKEOUT, config, (run) => new TakeoutChunk(env, config, run).process());
}
