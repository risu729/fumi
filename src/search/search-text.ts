import { SEARCH_LIMITS } from "./search-limits.ts";
import { htmlToText } from "../extraction/html-text.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { pairBoundary, truncateCodeUnits } from "../shared/utf16.ts";

/**
 * What the index holds of a message, and how. A new version rebuilds the entry of every
 * message (`repairContentSearch`); until then the old entry is searched.
 * text-v3: HTML bodies, and chunk IDs by time (#802).
 */
export const INDEX_VERSION = "text-v3";
/** A searched entry `d` that an older version wrote. */
export const OUTDATED_SQL = (d: string) =>
  `(${d}.status='ready' AND json_extract(${d}.coverage_json,'$.version') IS NOT '${INDEX_VERSION}')`;

/** A change of these needs a new `INDEX_VERSION`, which rebuilds the whole index. */
export const INDEX_TEXT_LIMITS = {
  /** Chunk length, in UTF-16 code units, of every lexical index.
   * Choice: an answer cites a chunk, and this is about a page. */
  chunk: 3500,
  /** What a chunk shares with the next, in the same units.
   * From: the longest phrase of a search, so that none is cut apart. */
  overlap: SEARCH_LIMITS.phraseMost,
  /** The most UTF-16 code units of one body that an index holds.
   * Measured 2027-01-02: 31 chunks at most, which is this. What is longer is cut. */
  bodyCharacters: 100_000,
} as const;

export interface Chunk {
  part: string;
  ordinal: number;
  text: string;
  sha256: string;
  original_sha256?: string;
  representation?: string;
  source_part?: string;
}

// The stored object can never yield the recorded text: R2 answered, but the object
// is absent, over its bound, not the recorded digest, or not UTF-8. Reading it again
// returns the same answer; D1 and R2 request failures stay ordinary errors.
export class InvalidSearchSource extends Error {}
export class UnsupportedEncoding extends InvalidSearchSource {}

export async function verifiedText(bucket: R2Bucket, key: string, digest: string, maximum: number) {
  const object = await bucket.get(key);
  if (!object) throw new InvalidSearchSource("Search source unavailable");
  if (object.size > maximum) {
    await object.body.cancel();
    throw new InvalidSearchSource("Search source exceeds bound");
  }
  const bytes = await object.arrayBuffer();
  if ((await sha256Hex(bytes)) !== digest) throw new InvalidSearchSource("Search source changed");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new UnsupportedEncoding("Unsupported text encoding");
  }
}

export function chunks(text: string, part: string, sha256: string): Chunk[] {
  const result: Chunk[] = [];
  for (
    let start = 0;
    start < text.length;
    start += INDEX_TEXT_LIMITS.chunk - INDEX_TEXT_LIMITS.overlap
  ) {
    // A boundary inside a surrogate pair moves back one unit: the start keeps the whole pair
    // and the end leaves it to the next chunk, so the overlap never drops below 199 units.
    const chunk = text.slice(
      pairBoundary(text, start),
      pairBoundary(text, start + INDEX_TEXT_LIMITS.chunk),
    );
    result.push({ part, ordinal: result.length, text: chunk, sha256 });
    if (start + INDEX_TEXT_LIMITS.chunk >= text.length) break;
  }
  return result;
}

/** The representation of a chunk whose text was read out of an HTML body. */
export const HTML_TEXT = "html_to_text";
const VISIBLE = /[^\s\p{Cf}]/u;

interface BodyPart {
  text: string;
  sha256: string;
}

/**
 * The chunks of a message's body: its plain text or, when it has none or a blank one, the text
 * that a reader sees of its HTML, which is only then read. The hash is always of the part that
 * is stored, so for HTML it is that of the HTML.
 */
export async function bodyChunks(plain: BodyPart | null, html: (() => Promise<BodyPart>) | null) {
  const fromHtml = html !== null && (plain === null || !VISIBLE.test(plain.text));
  const part = fromHtml ? await html() : plain;
  if (!part) return { entries: [], omitted: [] };
  const text = fromHtml ? htmlToText(part.text) : part.text;
  const entries = chunks(
    truncateCodeUnits(text, INDEX_TEXT_LIMITS.bodyCharacters),
    "body",
    part.sha256,
  );
  return {
    entries: fromHtml ? entries.map((entry) => ({ ...entry, representation: HTML_TEXT })) : entries,
    omitted: [
      ...(text.length > INDEX_TEXT_LIMITS.bodyCharacters ? ["body_truncated"] : []),
      ...(fromHtml && text === "" ? ["html_body_without_text"] : []),
    ],
  };
}

const CHUNK_ID_LIMITS = {
  /** The chunks that one second can hold.
   * Choice: eleven mails of the most chunks, some 90. Changing it needs a new `INDEX_VERSION`. */
  perSecond: 1024,
} as const;
/** IDs of messages without a time, or from before 1970-01-13: below those of every second from
 * then on, and above those of `text-v2`, which counted up from 1. */
const UNDATED = { from: 2 ** 20, to: 2 ** 30 };

/**
 * The IDs for the chunks of a message of this time: its second in the high digits, so that the
 * index, which returns matches by descending ID and stops at a full page, returns the newest
 * message first (docs/content-search.md#order). Migration 0092 repeats this for SMS.
 */
function chunkIds(time: number) {
  const second = Math.floor(time / 1000);
  return second * CHUNK_ID_LIMITS.perSecond >= UNDATED.to &&
    Number.isSafeInteger((second + 1) * CHUNK_ID_LIMITS.perSecond)
    ? { from: second * CHUNK_ID_LIMITS.perSecond, to: (second + 1) * CHUNK_ID_LIMITS.perSecond }
    : UNDATED;
}

interface Guard {
  sql: string;
  values: unknown[];
}

/**
 * Replaces the entry of one message, of any kind, while `guard` holds: its chunks and what
 * they cover, in one transaction. Returns whether it did.
 */
export async function publishEntry(
  db: D1DatabaseSession,
  message: { rawKey: string; time: number; manifestKey: string },
  entries: Chunk[],
  coverage: Record<string, unknown>,
  guard: Guard,
) {
  const results = await db.batch([
    db
      .prepare(`DELETE FROM mail_search_chunks WHERE raw_key=? AND ${guard.sql}`)
      .bind(message.rawKey, ...guard.values),
    ...entries.map((entry) => insertChunk(db, message.rawKey, message.time, entry, guard)),
    db
      .prepare(`INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json,next_attempt_at) SELECT ?,?,'ready',?,0 WHERE ${guard.sql}
      ON CONFLICT(raw_key) DO UPDATE SET manifest_key=excluded.manifest_key,status='ready',coverage_json=excluded.coverage_json,next_attempt_at=0`)
      .bind(
        message.rawKey,
        message.manifestKey,
        JSON.stringify({ version: INDEX_VERSION, chunks: entries.length, ...coverage }),
        ...guard.values,
      ),
  ]);
  return (results.at(-1)?.meta.changes ?? 0) > 0;
}

/** Adds one chunk after those that its second already has, while `guard` holds. */
function insertChunk(
  db: D1DatabaseSession,
  rawKey: string,
  time: number,
  chunk: Chunk,
  guard: Guard,
) {
  const ids = chunkIds(time);
  return db
    .prepare(
      `INSERT INTO mail_search_chunks(id,raw_key,part,ordinal,text,sha256,original_sha256,representation,source_part)
       SELECT COALESCE((SELECT MAX(id)+1 FROM mail_search_chunks WHERE id>=? AND id<?),?),?,?,?,?,?,?,?,? WHERE ${guard.sql}`,
    )
    .bind(
      ids.from,
      ids.to,
      ids.from,
      rawKey,
      chunk.part,
      chunk.ordinal,
      chunk.text,
      chunk.sha256,
      chunk.original_sha256 ?? chunk.sha256,
      chunk.representation ?? "original_text",
      chunk.source_part ?? chunk.part,
      ...guard.values,
    );
}
