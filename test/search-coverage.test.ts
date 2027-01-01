import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { repairContentSearch, searchMailContent } from "../src/search/content-search.ts";
import { searchMail } from "../src/search/mail-search.ts";
import { CURRENT_EXTRACTION_SQL } from "../src/shared/mail-record.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";

// The counts of extracted and indexed messages that search_mail_content reports are kept by
// triggers (migration 0081) instead of being counted on every search (#770).

const db = env.MAIL_CATALOG;
const reader: MailPrincipal = { id: "synthetic-reader", scopes: ["mail:read"], fromAddresses: [] };
const base = "https://mail.example.invalid";
const sha = (letter: string) => letter.repeat(64);
const rawKey = (id: number) => `ingest/2026-11-11/coverage-${id}/raw.eml`;

const source = (id: number, state = "present", digest = sha("a")) =>
  db
    .prepare(`INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
      VALUES('email_routing','ingress-v1',?,?,?,'2026-11-11T00:00:00.000Z',?,'missing',?,0,0)
      ON CONFLICT DO UPDATE SET raw_state=excluded.raw_state,raw_sha256=excluded.raw_sha256`)
    .bind(`coverage-${id}`, rawKey(id), `${rawKey(id)}.receipt`, state, digest);
const extraction = (id: number, manifest = "m1", digest = sha("a")) =>
  db
    .prepare(`INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,manifest_key,updated_at)
      VALUES(?,'mime-v1',?,1,'synthetic','complete','{"subject":"Synthetic"}','[]','synthetic/body',?,0)
      ON CONFLICT DO UPDATE SET status='complete',failure_code=NULL,raw_sha256=excluded.raw_sha256,manifest_key=excluded.manifest_key`)
    .bind(rawKey(id), digest, manifest);
const blocked = (id: number) =>
  db
    .prepare(
      "UPDATE mail_extractions SET status='blocked',failure_code='source_changed' WHERE raw_key=?",
    )
    .bind(rawKey(id));
const document = (id: number, status = "ready", manifest = "m1") =>
  db
    .prepare(`INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json) VALUES(?,?,?,'{}')
      ON CONFLICT DO UPDATE SET manifest_key=excluded.manifest_key,status=excluded.status`)
    .bind(rawKey(id), manifest, status);
const remove = (table: string, id: number) =>
  db.prepare(`DELETE FROM ${table} WHERE raw_key=?`).bind(rawKey(id));

/** What every search counted before the counts were stored. */
const counted = () =>
  db
    .prepare(`SELECT COUNT(*) AS extracted,
      COALESCE(SUM(d.status='ready' AND d.manifest_key=e.manifest_key),0) AS indexed
      FROM mail_extractions e JOIN archive_sources s ON s.raw_key=e.raw_key
      LEFT JOIN mail_search_documents d ON d.raw_key=e.raw_key WHERE ${CURRENT_EXTRACTION_SQL}`)
    .first<{ extracted: number; indexed: number }>();
const stored = () =>
  db
    .prepare("SELECT extracted,indexed FROM mail_search_coverage_totals")
    .first<{ extracted: number; indexed: number }>();

beforeAll(async () => {
  const before = env.TEST_MIGRATIONS.filter((migration) => migration.name < "0081");
  await applyD1Migrations(db, before);
  // Messages that exist before the migration: indexed, waiting, index entry of an older
  // extraction, original missing, original changed, extraction blocked, not extracted.
  await db.batch([
    ...[1, 2, 3, 6, 7].map((id) => source(id)),
    source(4, "missing"),
    source(5, "present", sha("b")),
    ...[1, 2, 3, 4, 5, 6].map((id) => extraction(id)),
    blocked(6),
    document(1),
    document(2, "retry"),
    document(3, "ready", "m0"),
    document(4),
    document(5),
  ]);
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
});

describe("stored content search coverage", () => {
  it("starts from the messages the catalog already holds", async () => {
    expect(await stored()).toEqual({ extracted: 3, indexed: 1 });
    expect(await counted()).toEqual({ extracted: 3, indexed: 1 });
  });

  it("equals the full count after every kind of change, from every state", async () => {
    const changes: Record<string, (id: number) => D1PreparedStatement> = {
      source: (id) => source(id),
      "source missing": (id) => source(id, "missing"),
      "source changed": (id) => source(id, "present", sha("b")),
      "source removed": (id) => remove("archive_sources", id),
      // The one form whose conflict handling a trigger would inherit.
      "source replaced": (id) =>
        db
          .prepare(`INSERT OR REPLACE INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
            VALUES('email_routing','ingress-v1',?,?,?,'present','missing',?,0,0)`)
          .bind(`coverage-${id}`, rawKey(id), `${rawKey(id)}.receipt`, sha("a")),
      extraction: (id) => extraction(id),
      "extraction of the changed source": (id) => extraction(id, "m1", sha("b")),
      "extraction again": (id) => extraction(id, "m2"),
      "extraction blocked": blocked,
      "extraction removed": (id) => remove("mail_extractions", id),
      index: (id) => document(id),
      "index of the other extraction": (id) => document(id, "ready", "m2"),
      "index retry": (id) => document(id, "retry"),
      "index removed": (id) => remove("mail_search_documents", id),
    };
    const names = Object.keys(changes);
    // Every ordered pair of changes, each from a message with nothing and from an indexed one.
    const wrong: string[] = [];
    let id = 100;
    for (const start of [[], ["source", "extraction", "index"]])
      for (const first of names)
        for (const second of names) {
          id += 1;
          for (const name of [...start, first, second])
            // oxlint-disable-next-line no-await-in-loop -- The order of the changes is the test.
            await changes[name]!(id).run();
          // oxlint-disable-next-line no-await-in-loop -- Compare after each pair.
          const [now, full] = await Promise.all([stored(), counted()]);
          if (JSON.stringify(now) !== JSON.stringify(full))
            wrong.push(`${[...start, first, second].join(", ")}: ${JSON.stringify({ now, full })}`);
        }
    expect(wrong).toEqual([]);
    expect((await stored())!.indexed).toBeGreaterThan(1);
  });

  it("is corrected by the operator repair and by one scheduled run a day", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const day = 24 * 60 * 60 * 1000;
    const drift = () =>
      db.exec(
        "UPDATE mail_search_coverage_totals SET extracted=7,indexed=0; DELETE FROM mail_search_coverage WHERE raw_key LIKE '%coverage-1/%';",
      );
    try {
      // Right counts are left alone.
      await repairContentSearch(env, 100);
      await repairContentSearch(env, 100, true);
      expect(warn).not.toHaveBeenCalled();

      await drift();
      await repairContentSearch(env, 200);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '{"event":"content_search_coverage","status":"corrected"}',
      );
      expect(await stored()).toEqual(await counted());

      await drift();
      await repairContentSearch(env, 99 + day, true);
      expect(await stored()).not.toEqual(await counted());
      await repairContentSearch(env, 100 + day, true);
      expect(warn).toHaveBeenCalledTimes(2);
      const right = await counted();
      expect(await stored()).toEqual(right);
      expect((await searchMailContent(env, reader, { query: "nothing" }, base)).coverage).toEqual(
        expect.objectContaining({
          extracted_messages: right!.extracted,
          indexed_messages: right!.indexed,
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

/** The rows that D1 read for each statement that `run` prepares. */
async function rowsRead(run: () => Promise<unknown>) {
  const prepare = db.prepare.bind(db);
  const statements: { sql: string; values: unknown[] }[] = [];
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
    const entry = { sql, values: [] as unknown[] };
    statements.push(entry);
    const statement = prepare(sql);
    const bind = statement.bind.bind(statement);
    statement.bind = (...values: unknown[]) => {
      entry.values = values;
      return bind(...values);
    };
    return statement;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  const read: Record<string, number> = {};
  for (const { sql, values } of statements) {
    // oxlint-disable-next-line no-await-in-loop -- Measure one statement at a time.
    const { meta } = await db
      .prepare(sql)
      .bind(...values)
      .all();
    read[sql] = meta.rows_read;
  }
  return read;
}

describe("rows read by a search", () => {
  // A statement that reads a whole table gets slower with every stored mail. A query plan
  // does not show it: SQLite calls a read of every complete extraction a SEARCH.
  it("does not grow with the archive", async () => {
    const add = async (from: number) => {
      const ids = Array.from({ length: 200 }, (_, index) => from + index);
      await db.batch(ids.flatMap((id) => [source(id), extraction(id), document(id)]));
      await db.batch(
        ids.map((id) =>
          db
            .prepare(
              "INSERT INTO mail_search_chunks(raw_key,part,ordinal,text,sha256) VALUES(?,'body',0,'common needle',?)",
            )
            .bind(rawKey(id), sha("b")),
        ),
      );
    };
    const page = { max_results: 2 };
    const filters = "subject:synthetic after:2026-11-01";
    const searches = {
      content: () => searchMailContent(env, reader, { query: "needle", ...page }, base),
      "content with filters": () =>
        searchMailContent(env, reader, { query: "needle", filters, ...page }, base),
      metadata: () => searchMail(env, reader, page),
      "metadata with filters": () => searchMail(env, reader, { query: filters, ...page }),
    };
    const measure = async () => {
      const read: Record<string, Record<string, number>> = {};
      for (const [name, run] of Object.entries(searches))
        // oxlint-disable-next-line no-await-in-loop -- One search at a time keeps the spy scoped.
        read[name] = await rowsRead(run);
      return read;
    };
    await add(10_000);
    const before = await measure();
    await add(20_000);
    expect(await measure()).toEqual(before);
  });
});
