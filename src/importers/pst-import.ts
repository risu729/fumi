// Outlook PST transport (ADR 0006, docs/outlook-pst-import.md).
//
// The converter on the owner's computer writes one object per PST mail item and a
// manifest.jsonl line per item into the TAKEOUT_ARCHIVE bucket. A run reads the
// manifest in order and stores every item as its own `mailbox_export` original. The
// checkpoint is the manifest offset and number of the next line, and it advances only
// in the same D1 batch that records that line's outcome.

import * as v from "valibot";
import { validArchiveTime } from "../catalog/archive-key.ts";
import type { ScanCheckpoint } from "../catalog/catalog.ts";
import {
  parsePstProvenance,
  pstIngestId,
  pstNamespace,
  pstObjectKey,
  type PstProvenance,
  pstRunId,
  PST_SCHEMA_VERSION,
} from "../catalog/pst-provenance.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { digestChunks, ImportError, type RawStream, receiptFits } from "./archive-original.ts";
import {
  type ChunkResult,
  configParts,
  type ImportEnvironment,
  type Importer,
  type ImportRun,
  type Outcome,
  type RunRow,
  withRun,
} from "./import-run.ts";
import { TAKEOUT_CHUNK_LIMITS } from "./gmail-takeout-import.ts";
import { TAKEOUT_READ_LIMITS } from "./gmail-takeout-mbox.ts";
import { storePstSource } from "./pst-archive-store.ts";
import {
  lineValue,
  ManifestError,
  type ManifestLine,
  manifestLines,
  parseLine,
  PST_MANIFEST_LIMITS,
} from "./pst-manifest.ts";

const MANIFEST_KEY = /^(outlook-[0-9a-f]{24})\/(\d{4}-\d{2}-\d{2})\/manifest\.jsonl$/;
const configSchema = v.pipe(
  v.strictObject({
    runId: v.custom<string>(pstRunId),
    accountNamespace: v.custom<string>(pstNamespace),
    /** `<namespace>/<export date>/manifest.jsonl` and its exact size. */
    manifest: v.strictObject({
      key: v.custom<string>(pstObjectKey),
      size: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    }),
    /** An item differs by its export, folder, kind, headers or delivery time. */
    onConflict: configParts.onConflict,
    attempt: configParts.attempt,
    /** Manifest lines. */
    skip: configParts.skip(1),
  }),
  v.check(({ accountNamespace, manifest }) => {
    const [, namespace, day = ""] = MANIFEST_KEY.exec(manifest.key) ?? [];
    return namespace === accountNamespace && validArchiveTime(`${day}T00:00:00.000Z`, day);
  }),
);
export type PstConfig = v.InferOutput<typeof configSchema>;

/** storePstSource codes that mean stored objects disagree with the item: a run stops. */
const STORE_CONFLICTS = ["pst_identity_conflict", "pst_source_conflict", "pst_receipt_conflict"];

export const PST: Importer<PstConfig> = {
  name: "pst",
  event: "pst_import",
  secret: "PST_IMPORT_CONFIG",
  workflow: "PST_IMPORT",
  table: "pst_import_runs",
  sizeColumn: "manifest_size",
  positionColumn: "next_line",
  stopColumn: "stop_line",
  schema: configSchema,
  source: ({ manifest }) => manifest,
  size: ({ manifest }) => manifest.size,
  failureCodes: [
    "pst_object_missing",
    "pst_object_size_mismatch",
    ...STORE_CONFLICTS,
    "pst_receipt_too_large",
    "pst_invalid_provenance",
    "pst_catalog_busy",
  ],
  runChunk: runPstChunk,
};

export const PST_LIMITS = {
  /** Items processed per chunk, which is one step of the Workflow.
   * From: half of the Gmail import's entries, as an item may be read twice. */
  chunkItems: 50,
  /** Item bytes one chunk reads.
   * From: the same as for the Gmail import. */
  chunkBytes: TAKEOUT_CHUNK_LIMITS.bytes,
  /** Items up to this size are read whole; larger ones are streamed twice (hash, then store).
   * From: an item is not parsed here, so one and its hash fit beside the rest in 128 MB. */
  bufferBytes: 32 * 1024 * 1024,
  /** One ranged read of a larger one.
   * From: the same as for the Gmail import. */
  readBytes: TAKEOUT_READ_LIMITS.readBytes,
} as const;

/** Ranged reads of one object, so a large item is never held whole. */
function objectChunks(bucket: R2Bucket, key: string, size: number) {
  return async function* () {
    for (let position = 0; position < size;) {
      const length = Math.min(PST_LIMITS.readBytes, size - position);
      // oxlint-disable-next-line no-await-in-loop -- One bounded range in memory at a time.
      const part = await bucket.get(key, { range: { offset: position, length } });
      if (!part) throw new ImportError("pst_object_missing");
      // oxlint-disable-next-line no-await-in-loop -- Ranges are consumed in order.
      const bytes = new Uint8Array(await part.arrayBuffer());
      if (bytes.byteLength !== length) throw new ImportError("pst_object_size_mismatch");
      position += length;
      yield bytes;
    }
  };
}

interface PstRunRow extends RunRow {
  /** The .pst file every manifest line names, set by the first line that is not skipped. */
  export_sha256: string | null;
  manifest_etag: string | null;
}

interface ItemDetails {
  rawKey?: string;
  rawSha256?: string;
  size?: number;
  /** This step committed the original's catalog row, so its processing job is queued. */
  committed?: boolean;
}

/** A stored original, as its catalog row or its receipt describes it. */
interface StoredItem {
  rawKey: string;
  exportSha256: string;
  folder: string;
  itemKind: string;
  headers: string;
  deliveredAt: string;
}

const describe = (p: PstProvenance): StoredItem => ({
  rawKey: p.rawKey,
  exportSha256: p.exportSha256,
  folder: JSON.stringify(p.folder),
  itemKind: p.itemKind,
  headers: p.headers,
  deliveredAt: p.deliveredAt,
});

/** One chunk of a run: its manifest lines, in order. */
class PstChunk {
  readonly #env: ImportEnvironment;
  readonly #config: PstConfig;
  readonly #run: ImportRun<PstRunRow>;
  readonly #limits: { bufferBytes: number; readBytes: number };
  /** `<namespace>/<export date>`. */
  readonly #prefix: string;
  readonly #skip: ReadonlySet<number>;
  readonly #catalog: { value?: ScanCheckpoint } = {};
  #exportSha256: string | null;
  #itemBytes = 0;

  constructor(
    env: ImportEnvironment,
    config: PstConfig,
    run: ImportRun<PstRunRow>,
    limits: { bufferBytes: number; readBytes: number },
  ) {
    this.#env = env;
    this.#config = config;
    this.#run = run;
    this.#limits = limits;
    this.#prefix = config.manifest.key.slice(0, -"/manifest.jsonl".length);
    this.#skip = new Set(config.skip);
    this.#exportSha256 = run.row.export_sha256;
  }

  /** Records one line's outcome and moves the checkpoint past it, in one batch. */
  async #record(
    item: { pstNodeId: number | null; exportSha256: string | null },
    end: number,
    outcome: Outcome,
    details: ItemDetails = {},
  ) {
    const db = this.#env.MAIL_CATALOG;
    const line = this.#run.position;
    const held = this.#run.held();
    await this.#run.commit(
      [
        db
          .prepare(
            `INSERT INTO pst_import_items(run_id,manifest_line,pst_node_id,outcome,raw_size,raw_sha256,raw_key)
            SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM pst_import_runs WHERE ${held.sql})
            ON CONFLICT(run_id,manifest_line) DO UPDATE SET outcome=excluded.outcome,
              raw_size=excluded.raw_size,raw_sha256=excluded.raw_sha256,raw_key=excluded.raw_key`,
          )
          .bind(
            this.#config.runId,
            line,
            item.pstNodeId,
            outcome,
            details.size ?? null,
            details.rawSha256 ?? null,
            details.rawKey ?? null,
            ...held.args,
          ),
      ],
      db
        .prepare(
          `UPDATE pst_import_runs SET next_offset=?,next_line=?,lease_until=?,
            export_sha256=COALESCE(export_sha256,?)
          WHERE ${held.sql} AND (? IS NULL OR export_sha256 IS NULL OR export_sha256=?)`,
        )
        .bind(
          end,
          line + 1,
          this.#run.leaseUntil(),
          item.exportSha256,
          ...held.args,
          item.exportSha256,
          item.exportSha256,
        ),
      { offset: end, position: line + 1 },
      outcome === "imported" || details.committed ? details.rawKey : undefined,
    );
    this.#exportSha256 ??= item.exportSha256;
  }

  /**
   * Decides a line whose item is already stored. readpst output is not byte-stable, so a
   * replay compares the manifest entry: the same export, folder, kind, headers and
   * delivery time.
   */
  async #compare(
    item: ManifestLine,
    end: number,
    rawKey: string,
    stored: StoredItem,
    details: ItemDetails & { rawKey: string; rawSha256: string; size: number },
  ): Promise<ChunkResult | null> {
    const same =
      stored.rawKey === rawKey &&
      stored.exportSha256 === item.exportSha256 &&
      stored.folder === JSON.stringify(item.folder) &&
      stored.itemKind === item.itemKind &&
      stored.headers === item.headers &&
      stored.deliveredAt === item.deliveredAt;
    if (!same && this.#config.onConflict === "stop") {
      await this.#env.MAIL_CATALOG.prepare(
        `INSERT INTO pst_import_items(run_id,manifest_line,pst_node_id,outcome,raw_size,raw_sha256,raw_key)
        VALUES (?,?,?,'conflict',?,?,?) ON CONFLICT(run_id,manifest_line) DO NOTHING`,
      )
        .bind(
          this.#config.runId,
          this.#run.position,
          item.pstNodeId,
          details.size,
          details.rawSha256,
          details.rawKey,
        )
        .run();
      return this.#run.stop("pst_source_conflict");
    }
    await this.#record(item, end, same ? "verified" : "conflict", details);
    return null;
  }

  async #passSkipped(value: unknown, end: number) {
    // A step that timed out may have stored this item after the run stopped.
    const stored = await this.#env.MAIL_CATALOG.prepare(
      `SELECT p.raw_key,p.pst_node_id,s.raw_size,s.raw_sha256 FROM pst_messages p
      LEFT JOIN archive_sources s ON s.raw_key=p.raw_key WHERE p.run_id=? AND p.manifest_line=?`,
    )
      .bind(this.#config.runId, this.#run.position)
      .first<{
        raw_key: string;
        pst_node_id: number;
        raw_size: number | null;
        raw_sha256: string | null;
      }>();
    if (stored) {
      const item = { pstNodeId: stored.pst_node_id, exportSha256: null };
      await this.#record(item, end, "imported", {
        rawKey: stored.raw_key,
        ...(stored.raw_size === null ? {} : { size: stored.raw_size }),
        ...(stored.raw_sha256 === null ? {} : { rawSha256: stored.raw_sha256 }),
      });
      return;
    }
    const nodeId = (value as { pstNodeId?: unknown } | null | undefined)?.pstNodeId;
    const pstNodeId = Number.isSafeInteger(nodeId) ? (nodeId as number) : null;
    await this.#record({ pstNodeId, exportSha256: null }, end, "skipped");
  }

  /** The line's item when it is already in the catalog, decided; otherwise undefined. */
  async #existing(
    item: ManifestLine,
    end: number,
    rawKey: string,
  ): Promise<ChunkResult | null | undefined> {
    const existing = await this.#env.MAIL_CATALOG.prepare(
      `SELECT p.raw_key,p.folder_json,p.item_kind,p.headers,p.delivered_at,p.export_sha256,
      p.run_id,p.manifest_line,s.raw_sha256,s.raw_size,s.raw_state,s.receipt_state
      FROM pst_messages p LEFT JOIN archive_sources s ON s.raw_key=p.raw_key
      WHERE p.account_namespace=? AND p.pst_node_id=?`,
    )
      .bind(this.#config.accountNamespace, item.pstNodeId)
      .first<{
        raw_key: string;
        folder_json: string;
        item_kind: string;
        headers: string;
        delivered_at: string;
        export_sha256: string;
        run_id: string;
        manifest_line: number;
        raw_sha256: string | null;
        raw_size: number | null;
        raw_state: string | null;
        receipt_state: string | null;
      }>();
    if (!existing) return undefined;
    if (existing.raw_state !== "present" || existing.receipt_state !== "valid")
      return this.#run.stop("pst_existing_source_invalid");
    const details = {
      rawKey: existing.raw_key,
      rawSha256: existing.raw_sha256!,
      size: existing.raw_size!,
    };
    // This line was stored by this run before its outcome was recorded.
    if (existing.run_id === this.#config.runId && existing.manifest_line === this.#run.position) {
      await this.#record(item, end, "imported", details);
      return null;
    }
    const stored = {
      rawKey: existing.raw_key,
      exportSha256: existing.export_sha256,
      folder: existing.folder_json,
      itemKind: existing.item_kind,
      headers: existing.headers,
      deliveredAt: existing.delivered_at,
    };
    return this.#compare(item, end, rawKey, stored, details);
  }

  /** The item's bytes, checked against its line; or the code the run stops with. */
  async #original(item: ManifestLine): Promise<{ raw: Uint8Array | RawStream } | string> {
    const bucket = this.#env.TAKEOUT_ARCHIVE;
    const object = await bucket.head(item.key);
    if (!object) return "pst_object_missing";
    if (object.size !== item.size) return "pst_object_size_mismatch";
    let raw: Uint8Array | RawStream;
    let sha256: string;
    if (item.size <= this.#limits.bufferBytes) {
      const body = await bucket.get(item.key);
      if (!body) return "pst_object_missing";
      raw = new Uint8Array(await body.arrayBuffer());
      if (raw.byteLength !== item.size) return "pst_object_size_mismatch";
      sha256 = await sha256Hex(raw);
    } else {
      const chunks = objectChunks(bucket, item.key, item.size);
      ({ sha256 } = await digestChunks(chunks));
      raw = { size: item.size, chunks };
    }
    return sha256 === item.sha256 ? { raw } : "pst_object_sha256_mismatch";
  }

  /** Stores an item that the catalog does not have yet. */
  async #store(item: ManifestLine, end: number, rawKey: string): Promise<ChunkResult | null> {
    const { runId, accountNamespace } = this.#config;
    const line = this.#run.position;
    const original = await this.#original(item);
    if (typeof original === "string") return this.#run.stop(original);
    this.#itemBytes += item.size;
    const proposed: PstProvenance = {
      schemaVersion: PST_SCHEMA_VERSION,
      accountNamespace,
      pstNodeId: item.pstNodeId,
      deliveredAt: item.deliveredAt,
      importedAt: new Date().toISOString(),
      rawKey,
      rawSize: item.size,
      rawSha256: item.sha256,
      runId,
      objectKey: item.key,
      manifestLine: line,
      exportSha256: item.exportSha256,
      converter: item.converter,
      folder: item.folder,
      itemKind: item.itemKind,
      headers: item.headers,
    };
    if (!parsePstProvenance(proposed)) return this.#run.stop("pst_invalid_provenance");
    if (!receiptFits(proposed)) return this.#run.stop("pst_receipt_too_large");
    let stored: PstProvenance;
    try {
      // The caller found no pst_messages row for this mailbox and node ID.
      const known = { absent: true, checkpoint: this.#catalog };
      stored = await storePstSource(this.#env, proposed, original.raw, known);
    } catch (error) {
      // Stored objects that disagree with this item do not change on a retry.
      if (error instanceof ImportError && STORE_CONFLICTS.includes(error.code))
        return this.#run.stop(error.code);
      throw error;
    }
    const details = { rawKey, rawSha256: item.sha256, size: item.size };
    // A receipt an earlier run wrote (its catalog row was lost) decides like a row would.
    if (stored.runId !== runId || stored.manifestLine !== line)
      return this.#compare(item, end, rawKey, describe(stored), { ...details, committed: true });
    await this.#record(item, end, "imported", details);
    return null;
  }

  async #handle(text: Uint8Array, end: number): Promise<ChunkResult | null> {
    const line = this.#run.position;
    const value = lineValue(text);
    // A skipped line is found by its position, so a line the operator reviewed is passed
    // even when it does not parse.
    if (this.#skip.has(line)) {
      await this.#passSkipped(value, end);
      return null;
    }
    const item = parseLine(value);
    if (!item) return this.#run.stop("pst_manifest_invalid");
    if (item.line !== line) return this.#run.stop("pst_manifest_line_mismatch");
    if (item.key !== `${this.#prefix}/items/${String(line).padStart(6, "0")}.eml`)
      return this.#run.stop("pst_manifest_key_mismatch");
    if (this.#exportSha256 !== null && item.exportSha256 !== this.#exportSha256)
      return this.#run.stop("pst_export_mismatch");
    const ingestId = await pstIngestId(this.#config.accountNamespace, item.pstNodeId);
    const rawKey = `ingest/${item.deliveredAt.slice(0, 10)}/${ingestId}/raw.eml`;
    const decided = await this.#existing(item, end, rawKey);
    return decided === undefined ? this.#store(item, end, rawKey) : decided;
  }

  async process(): Promise<ChunkResult> {
    const { MAIL_CATALOG: db, TAKEOUT_ARCHIVE: bucket } = this.#env;
    const { manifest } = this.#config;
    const head = await bucket.head(manifest.key);
    if (!head) return this.#run.stop("pst_manifest_missing");
    if (head.size !== manifest.size) return this.#run.stop("pst_manifest_size_mismatch");
    // The first chunk pins the manifest object; a replaced one, even of the same size,
    // stops the run instead of mixing lines of two manifests.
    const { etag } = head;
    const pinned = this.#run.row.manifest_etag;
    if (pinned === null) {
      const held = this.#run.held();
      await db
        .prepare(
          `UPDATE pst_import_runs SET manifest_etag=? WHERE ${held.sql} AND manifest_etag IS NULL`,
        )
        .bind(etag, ...held.args)
        .run();
    } else if (pinned !== etag) return this.#run.stop("pst_manifest_changed");
    const { readBytes } = this.#limits;
    try {
      for await (const { text, end } of manifestLines(
        bucket,
        { ...manifest, etag },
        this.#run.offset,
        readBytes,
      )) {
        const outcome = await this.#handle(text, end);
        if (outcome) return outcome;
        if (
          this.#run.processed >= PST_LIMITS.chunkItems ||
          this.#itemBytes >= PST_LIMITS.chunkBytes
        )
          break;
      }
    } catch (error) {
      if (error instanceof ManifestError) return this.#run.stop(error.code);
      throw error;
    }
    return this.#run.finish();
  }
}

/**
 * Processes up to PST_LIMITS.chunkItems manifest lines from the run's checkpoint. Memory held:
 * one manifest window and one item (a large item one read range at a time).
 */
export function runPstChunk(
  env: ImportEnvironment,
  config: PstConfig,
  limits: { bufferBytes?: number; readBytes?: number } = {},
): Promise<ChunkResult> {
  const { bufferBytes = PST_LIMITS.bufferBytes, readBytes = PST_MANIFEST_LIMITS.readBytes } =
    limits;
  return withRun(env, PST, config, (run: ImportRun<PstRunRow>) =>
    new PstChunk(env, config, run, { bufferBytes, readBytes }).process(),
  );
}
