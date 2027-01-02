import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildMailCorrespondents,
  CORRESPONDENT_LIMITS,
  readCorrespondents,
  repairMailCorrespondents,
} from "../src/mail/mail-correspondents.ts";
import { SCAN_LIMITS } from "../src/shared/scan-schedule.ts";

// Synthetic addresses only.
async function insert(
  id: string,
  metadata: unknown,
  options: { manifest?: string; raw?: boolean } = {},
) {
  const rawKey = `ingest/2026-12-11/${id}/raw.eml`;
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES('email_routing','ingress-v1',?,?,?,'2026-12-11T03:00:00.000Z','present','missing',?,0,0)`,
  )
    .bind(id, rawKey, `${rawKey}.receipt`, "a".repeat(64))
    .run();
  await env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,manifest_key,updated_at)
    VALUES(?,'mime-v1',?,1,?,'complete',?,'[]',0,'synthetic/body-json',?,0)`)
    .bind(
      rawKey,
      "a".repeat(64),
      id,
      options.raw ? String(metadata) : JSON.stringify(metadata),
      options.manifest ?? `synthetic/manifest/${id}`,
    )
    .run();
  return rawKey;
}

async function rows(rawKey: string) {
  return (
    await env.MAIL_CATALOG.prepare(
      "SELECT field,address,name FROM mail_correspondents WHERE raw_key=? ORDER BY field,address",
    )
      .bind(rawKey)
      .all<{ field: string; address: string; name: string | null }>()
  ).results;
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await env.MAIL_CATALOG.exec(
    "DELETE FROM mail_correspondents; DELETE FROM mail_correspondent_sources; DELETE FROM mail_extractions; DELETE FROM archive_sources; DELETE FROM catalog_scans;",
  );
});

describe("mail correspondents", () => {
  it("stores the From and To addresses lower-cased with their names, and skips what is not one", async () => {
    const mail = await insert("mail", {
      from: { name: " Example Cloud ", address: "Billing@Cloud.Example.invalid" },
      to: [
        { name: "", address: "owner@example.invalid" },
        { name: "Team", group: [{ name: "A", address: "a@example.invalid" }] },
        { name: "Broken", address: "no-at-sign" },
        { name: "Spaced", address: "two words@example.invalid" },
        { name: 42, address: "second@example.invalid" },
        "bare@example.invalid",
        { name: "Quoted", address: 'quo"te@example.invalid' },
        { name: "Tab", address: "t\tab@example.invalid" },
      ],
      cc: [{ name: "Cc", address: "cc@example.invalid" }],
    });
    const group = await insert("group", { from: { name: "List", group: [] }, to: "not a list" });
    const broken = await insert("broken", "{not json", { raw: true });
    expect(await repairMailCorrespondents(env, 1)).toEqual({ selected: 3, full: true });
    expect(await rows(mail)).toEqual([
      { field: "from", address: "billing@cloud.example.invalid", name: "Example Cloud" },
      { field: "to", address: "owner@example.invalid", name: null },
      { field: "to", address: "second@example.invalid", name: null },
    ]);
    expect(await rows(group)).toEqual([]);
    expect(await rows(broken)).toEqual([]);
    // Every mail is marked as read, so the next pass reads none again.
    expect(await repairMailCorrespondents(env, 2)).toEqual({ selected: 0, full: true });
  });

  it(`keeps the first ${CORRESPONDENT_LIMITS.to} To addresses of a mail`, async () => {
    const list = await insert("list", {
      to: Array.from({ length: 30 }, (_, n) => ({ name: "", address: `r${n}@example.invalid` })),
    });
    await repairMailCorrespondents(env, 1);
    expect(await rows(list)).toHaveLength(CORRESPONDENT_LIMITS.to);
  });

  it("reads a mail again after a new extraction, and the Workflow step reads one mail", async () => {
    const mail = await insert("mail", { from: { name: "Old", address: "old@example.invalid" } });
    expect(await buildMailCorrespondents(env, mail, 1)).toEqual({ status: "read" });
    expect(await buildMailCorrespondents(env, mail, 2)).toEqual({ status: "current" });
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET manifest_key='synthetic/manifest/new',metadata_json=? WHERE raw_key=?",
    )
      .bind(JSON.stringify({ from: { name: "New", address: "new@example.invalid" } }), mail)
      .run();
    expect(await repairMailCorrespondents(env, 3)).toMatchObject({ selected: 1 });
    expect(await rows(mail)).toEqual([
      { field: "from", address: "new@example.invalid", name: "New" },
    ]);
  });

  it("suggests addresses by their count of mails", async () => {
    for (const [n, address] of [
      "rare@example.invalid",
      "often@example.invalid",
      "often@example.invalid",
      "often@example.invalid",
      "some@example.invalid",
      "some@example.invalid",
    ].entries())
      // oxlint-disable-next-line no-await-in-loop -- One synthetic mail at a time.
      await insert(`m${n}`, {
        from: { name: n === 1 ? "Often Sender" : "", address },
        to: [{ name: "", address: "owner@example.invalid" }],
      });
    await repairMailCorrespondents(env, 1);
    expect(await readCorrespondents(env, "from")).toEqual([
      { address: "often@example.invalid", name: "Often Sender", mails: 3 },
      { address: "some@example.invalid", name: null, mails: 2 },
      { address: "rare@example.invalid", name: null, mails: 1 },
    ]);
    expect(await readCorrespondents(env, "to", 1)).toEqual([
      { address: "owner@example.invalid", name: null, mails: 6 },
    ]);
  });

  it("reads only new sources between full scheduled passes", async () => {
    await insert("first", { from: { name: "", address: "first@example.invalid" } });
    expect(await repairMailCorrespondents(env, 1, true)).toEqual({ selected: 1, full: true });
    await insert("second", { from: { name: "", address: "second@example.invalid" } });
    expect(await repairMailCorrespondents(env, 2, true)).toEqual({ selected: 1, full: false });
    expect(await repairMailCorrespondents(env, 3 + SCAN_LIMITS.fullIntervalMs, true)).toEqual({
      selected: 0,
      full: true,
    });
  });
});
