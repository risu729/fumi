/**
 * Compares the keys in R2 with the catalog, a page at a time (docs/archive-catalog.md#audits).
 * One listing and one D1 query cover about 500 messages, and nothing is read of a message that
 * the catalog has as R2 holds it. Finds work and does none (src/processing/archive-recovery.ts).
 */
import { archivedObject } from "./archive-key.ts";

export const AUDIT_LIMITS = {
  /** Objects in one page. Platform: the most that R2 lists at once. */
  pageObjects: 1000,
  /** A message whose request may still be running is left alone for this long.
   * Measured 2027-01-02: the slowest of 548 mails took 21 s to process. Its
   * event in the Queue looks at it after a minute already. */
  graceMs: 10 * 60_000,
} as const;

export interface AuditPage {
  /** The place to go on after, or null at the end of the prefix. */
  next: string | null;
  listed: number;
  /** Messages that the catalog lacks, or has otherwise than R2 holds them, by raw key. */
  differing: string[];
  /** Of those, the ones too new to look at, which are not in `differing`. */
  waiting: number;
  /** Messages that lack an object or a valid receipt, as the catalog already says. */
  gaps: number;
  /** Keys that belong to no message. */
  foreign: string[];
}

interface Held {
  raw?: R2Object;
  receipt?: R2Object;
}
interface Known {
  raw_key: string;
  raw_state: "present" | "missing" | "invalid";
  receipt_state: "valid" | "missing" | "invalid";
  raw_size: number | null;
}

/** An invalid object is always looked at again: it may have been replaced. */
const differs = ({ raw, receipt }: Held, known: Known | undefined): boolean =>
  !known ||
  known.raw_state !== (raw ? "present" : "missing") ||
  known.receipt_state !== (receipt ? "valid" : "missing") ||
  (raw !== undefined && known.raw_size !== null && known.raw_size !== raw.size);

export async function auditPage(
  env: { MAIL_ARCHIVE: R2Bucket; MAIL_CATALOG: D1Database },
  prefix: string,
  after: string | null,
  now: number,
  limit: number = AUDIT_LIMITS.pageObjects,
): Promise<AuditPage> {
  const { objects, truncated } = await env.MAIL_ARCHIVE.list({
    prefix,
    limit,
    ...(after === null ? {} : { startAfter: after }),
  });
  // `raw` sorts right before its `receipt`: a page never ends between the two.
  if (truncated && objects.length > 1 && archivedObject(objects.at(-1)!.key)?.part === "raw")
    objects.pop();
  const held = new Map<string, Held>();
  const foreign: string[] = [];
  for (const object of objects) {
    const part = archivedObject(object.key);
    if (!part) foreign.push(object.key);
    else held.set(part.rawKey, { ...held.get(part.rawKey), [part.part]: object });
  }
  const { results } = await env.MAIL_CATALOG.withSession("first-primary")
    .prepare(`SELECT raw_key,raw_state,receipt_state,raw_size FROM archive_sources
      WHERE raw_key IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify([...held.keys()]))
    .all<Known>();
  const known = new Map(results.map((row) => [row.raw_key, row]));
  const differing: string[] = [];
  let waiting = 0;
  let gaps = 0;
  for (const [rawKey, objectsHeld] of held) {
    if (differs(objectsHeld, known.get(rawKey))) {
      const newest = Math.max(
        ...[objectsHeld.raw, objectsHeld.receipt].map((object) => object?.uploaded.getTime() ?? 0),
      );
      if (now - newest < AUDIT_LIMITS.graceMs) waiting += 1;
      else differing.push(rawKey);
    } else if (!objectsHeld.raw || !objectsHeld.receipt) gaps += 1;
  }
  return {
    next: truncated ? objects.at(-1)!.key : null,
    listed: objects.length,
    differing,
    waiting,
    gaps,
    foreign,
  };
}

/** Records keys under a prefix of messages that belong to none. */
export async function recordForeignKeys(db: D1Database, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  await db
    .prepare(`INSERT INTO archive_issues(object_key,code,first_pass,last_pass)
      SELECT k.value,'invalid_key',a.pass,a.pass FROM json_each(?) k JOIN archive_scan a ON a.id=1
      WHERE true ON CONFLICT(object_key,code) DO UPDATE SET last_pass=excluded.last_pass`)
    .bind(JSON.stringify(keys))
    .run();
}
