/**
 * The senders and To addresses that the web client suggests while a From or To filter is
 * typed ([web client: conditions](../../docs/web-client.md#conditions)): one `mail_correspondents`
 * row per address a mail names in its From or To header, read from its extraction's
 * header metadata, and the counts the suggestions are ordered by.
 *
 * Header values are untrusted claims by the sender. A row only says what a mail named; it
 * never grants access or proves who sent it. The browser shows them as text.
 */
import { CURRENT_EXTRACTION_SQL } from "../shared/mail-record.ts";
import { closeScan, FULL_SCAN, openScan } from "../shared/scan-schedule.ts";

interface CorrespondentEnvironment {
  MAIL_CATALOG: D1Database;
}

/** Read version of the stored rows; a higher one makes the next pass read every mail again. */
export const CORRESPONDENT_VERSION = 1;
export const CORRESPONDENT_LIMITS = {
  /** Mails a scheduled pass reads. Only the From and To values of each are read, in SQL.
   * Choice: about two weeks of live mail (docs/limits.md); a full pass is followed by another. */
  fill: 1000,
  /** To addresses kept per mail: a mail to a long list adds nothing to suggest.
   * Measured 2027-01-02: 46 mails have as many. */
  to: 20,
  /** Suggestions a read returns for one field, most mails first. The page has them all, and
   * searches them as one types.
   * Measured 2027-01-02: 2,785 addresses wrote and 1,389 were written to. Those left out have
   * the fewest mails. */
  suggestions: 1000,
  /** Characters of a display name kept. Choice: a row shows far fewer. */
  nameCharacters: 200,
} as const;

/**
 * An address as stored: lower-cased (ASCII, as SQLite's LOWER), at most 254 characters,
 * with an `@` after its first character and no space, tab, line break, quote or angle
 * bracket, so that it can be written into a search as one token.
 */
const address = (value: string) => `LOWER(TRIM(${value}))`;
const usable = (value: string) =>
  `(typeof(${value})='text' AND length(TRIM(${value})) BETWEEN 3 AND 254 AND instr(TRIM(${value}),'@')>1
    AND TRIM(${value}) NOT GLOB '*[ "<>'||char(9,10,13)||']*')`;
const name = (value: string) =>
  `CASE WHEN typeof(${value})='text' THEN NULLIF(TRIM(substr(${value},1,${CORRESPONDENT_LIMITS.nameCharacters})),'') END`;

/** Mails whose rows are missing, were read from another extraction or by an older version. */
const SOURCE_SQL = `SELECT e.raw_key,e.manifest_key
  FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
    LEFT JOIN mail_correspondent_sources r ON r.raw_key=s.raw_key
  WHERE e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL}
    AND (r.raw_key IS NULL OR r.manifest_key!=e.manifest_key OR r.version<?)`;

/**
 * The extraction of each `[raw_key, manifest_key]` of the bound JSON, while still
 * current, with `join` after it.
 */
const selected = (join = "") => `json_each(?) j CROSS JOIN mail_extractions e
    ON e.raw_key=json_extract(j.value,'$[0]') AND e.manifest_key=json_extract(j.value,'$[1]')
  CROSS JOIN archive_sources s ON s.raw_key=e.raw_key ${join}
  WHERE e.extractor_version='mime-v1' AND ${CURRENT_EXTRACTION_SQL}`;
/** The metadata, NULL when it is not JSON, so that no JSON function fails on it. */
const METADATA = "CASE WHEN json_valid(e.metadata_json) THEN e.metadata_json END";

interface Source {
  raw_key: string;
  manifest_key: string;
}

/**
 * Writes the rows of these mails in one batch: the old rows go, the From and To rows of
 * the current extraction are read from its metadata in SQL, and each mail is marked as
 * read, also when it names no usable address.
 */
async function write(db: D1Database, sources: Source[], now: number) {
  if (!sources.length) return;
  const keys = JSON.stringify(sources.map((row) => [row.raw_key, row.manifest_key]));
  const from = `json_extract(${METADATA},'$.from.address')`;
  const fromName = `json_extract(${METADATA},'$.from.name')`;
  // json_each gives a string element as bare text, which json_extract cannot read.
  const to = "CASE WHEN t.type='object' THEN json_extract(t.value,'$.address') END";
  const toName = "CASE WHEN t.type='object' THEN json_extract(t.value,'$.name') END";
  await db.batch([
    db
      .prepare(
        "DELETE FROM mail_correspondents WHERE raw_key IN (SELECT json_extract(j.value,'$[0]') FROM json_each(?) j)",
      )
      .bind(keys),
    db
      .prepare(
        `INSERT OR IGNORE INTO mail_correspondents(raw_key,field,address,name)
        SELECT e.raw_key,'from',${address(from)},${name(fromName)} FROM ${selected()} AND ${usable(from)}`,
      )
      .bind(keys),
    db
      .prepare(
        `INSERT OR IGNORE INTO mail_correspondents(raw_key,field,address,name)
        SELECT e.raw_key,'to',${address(to)},${name(toName)}
        FROM ${selected(`CROSS JOIN json_each(COALESCE(${METADATA},'{}'),'$.to') t`)}
          AND json_type(${METADATA},'$.to')='array' AND t.key<${CORRESPONDENT_LIMITS.to} AND ${usable(to)}`,
      )
      .bind(keys),
    db
      .prepare(
        `INSERT INTO mail_correspondent_sources(raw_key,manifest_key,version,updated_at)
        SELECT json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]'),?,? FROM json_each(?) j WHERE true
        ON CONFLICT(raw_key) DO UPDATE SET manifest_key=excluded.manifest_key,
          version=excluded.version,updated_at=excluded.updated_at`,
      )
      .bind(CORRESPONDENT_VERSION, now, keys),
  ]);
}

/**
 * The Workflow step after extraction: reads the addresses of one mail, so a new sender is
 * suggested without waiting for the next scheduled pass.
 */
export async function buildMailCorrespondents(
  env: CorrespondentEnvironment,
  rawKey: string,
  now = Date.now(),
) {
  const row = await env.MAIL_CATALOG.prepare(`${SOURCE_SQL} AND s.raw_key=?`)
    .bind(CORRESPONDENT_VERSION, rawKey)
    .first<Source>();
  if (!row) return { status: "current" };
  await write(env.MAIL_CATALOG, [row], now);
  return { status: "read" };
}

/**
 * Scheduled fill: reads the addresses of every mail (any source) whose rows are missing,
 * were read from another extraction or by an older version. A full pass
 * (scan-schedule.ts) reads all sources; between full passes only sources added since the
 * last clean pass. At most `limit` mails a run, oldest source first.
 */
export async function repairMailCorrespondents(
  env: CorrespondentEnvironment,
  now = Date.now(),
  scheduled = false,
  limit: number = CORRESPONDENT_LIMITS.fill,
) {
  const db = env.MAIL_CATALOG;
  const fingerprint = `v${CORRESPONDENT_VERSION}`;
  const window = scheduled
    ? await openScan(db, "mail_correspondents", fingerprint, now)
    : FULL_SCAN;
  const rows = (
    await db
      .prepare(`${SOURCE_SQL} AND s.rowid>? AND s.rowid<=? ORDER BY s.rowid LIMIT ?`)
      .bind(CORRESPONDENT_VERSION, window.after, window.through, limit)
      .all<Source>()
  ).results;
  await write(db, rows, now);
  if (scheduled && rows.length < limit)
    await closeScan(db, "mail_correspondents", fingerprint, window, now);
  return { selected: rows.length, full: window.full };
}

/** One suggestion: an address, the latest-sorting name it was given, and its mails. */
export interface Correspondent {
  address: string;
  name: string | null;
  mails: number;
}

/**
 * The addresses mail named in `field`, most mails first, at most `limit`. Rows of a mail
 * extracted again since stay until the next pass reads it; a suggestion is only a hint.
 */
export async function readCorrespondents(
  env: CorrespondentEnvironment,
  field: "from" | "to",
  limit: number = CORRESPONDENT_LIMITS.suggestions,
): Promise<Correspondent[]> {
  return (
    await env.MAIL_CATALOG.prepare(
      `SELECT address,MAX(name) AS name,COUNT(*) AS mails FROM mail_correspondents
      WHERE field=? GROUP BY address ORDER BY mails DESC,address LIMIT ?`,
    )
      .bind(field, limit)
      .all<Correspondent>()
  ).results;
}
