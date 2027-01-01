import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { repairMailIdentity } from "../src/catalog/mail-identity.ts";
import { handleProcessingRetry } from "../src/http/processing-retry-http.ts";
import { handleRoutingAdmin } from "../src/http/routing-admin-http.ts";
import { getMailHealth } from "../src/mail/mail-health.ts";
import { readMailRows } from "../src/mail/mail-list-rows.ts";
import { readMail, readMailThread } from "../src/mail/mail-read.ts";
import { resolveMailRawKey } from "../src/mail/mail-rows.ts";
import { setMailStates } from "../src/mail/mail-state.ts";
import { mayLoadRemoteImages } from "../src/mail/remote-image-gate.ts";
import { repairProcessing } from "../src/processing/processing-jobs.ts";
import { explainRouting } from "../src/routing/routing-rules.ts";
import { searchMail } from "../src/search/mail-search.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";

// An SMS original is a catalog source beside mail (ADR 0010, docs/archive-catalog.md), so
// whatever reads the catalog as mail must skip it: it has no MIME original.
const SMS = "00000000-0000-4000-8000-00000000a001";
const MAIL = "00000000-0000-4000-8000-00000000b001";
const principal: MailPrincipal = {
  id: "synthetic-owner",
  scopes: ["mail:read", "mail:state", "mail:import", "mail:routing"],
  fromAddresses: [],
};
const mailKey = `ingest/2026-12-10/${MAIL}/raw.eml`;
const received = "2026-12-10T13:43:00.000Z";

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  const insert = env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources(
      source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,
      raw_size,raw_sha256,observed_pass,observed_revision) VALUES(?,?,?,?,?,?,'present',?,?,?,0,0)`);
  await env.MAIL_CATALOG.batch([
    insert.bind(
      "email_routing",
      "ingress-v1",
      MAIL,
      mailKey,
      `ingest/2026-12-10/${MAIL}/receipt.json`,
      received,
      "missing",
      100,
      "b".repeat(64),
    ),
    insert.bind(
      "sms",
      "sms-v1",
      SMS,
      `sms/2026-12-10/${SMS}/raw.json`,
      `sms/2026-12-10/${SMS}/receipt.json`,
      received,
      "valid",
      123,
      "a".repeat(64),
    ),
  ]);
});

describe("an SMS in the source catalog", () => {
  it("is never read as mail", async () => {
    const id = `mail_${SMS}`;
    const missing = { code: "message_not_found" };
    await expect(readMail(env, principal, id)).rejects.toMatchObject(missing);
    await expect(
      readMailThread(env, principal, { message_id: id }, "https://x.invalid"),
    ).rejects.toMatchObject(missing);
    await expect(resolveMailRawKey(env, principal, id)).rejects.toMatchObject(missing);
    await expect(explainRouting(env, id)).rejects.toMatchObject(missing);
    expect(
      await setMailStates(env, principal, { ids: [id], state: "done", actor: "synthetic" }),
    ).toMatchObject({ results: [{ id, error: "message_not_found" }] });
    expect(await mayLoadRemoteImages(env, id)).toBe(false);
    expect([...(await readMailRows(env, principal, [id, `mail_${MAIL}`])).keys()]).toEqual([
      `mail_${MAIL}`,
    ]);
  });

  it("is not a mail search result", async () => {
    const result = await searchMail(env, principal, {});
    expect(result.emails.map((message) => message.id)).toEqual([`mail_${MAIL}`]);
  });

  it("is refused by the operator routes that take a mail's ID", async () => {
    const origin = "https://mail.example.invalid";
    const retry = await handleRoutingAdmin(
      new Request(`${origin}/api/admin/routing/retry/mail_${SMS}`, { method: "POST" }),
      env,
      principal,
    );
    expect(retry.status).toBe(404);
    const reprocess = await handleProcessingRetry(
      new Request(`${origin}/api/admin/archive/retry/mail_${SMS}`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: '{"expectedAttempt":0}',
      }),
      env,
      principal,
    );
    expect(reprocess.status).toBe(404);
  });

  it("gets no MIME job, no mail identity and no pending count", async () => {
    const workflow = { createBatch: vi.fn().mockRejectedValue(new Error("offline")), get: vi.fn() };
    expect(await repairProcessing(env.MAIL_CATALOG, workflow)).toMatchObject({ discovered: 1 });
    expect(
      (await env.MAIL_CATALOG.prepare("SELECT raw_key FROM processing_jobs").all()).results,
    ).toEqual([{ raw_key: mailKey }]);

    const before = (await getMailHealth(env, principal)).sections;
    expect(before.mime).toMatchObject({ window: { records: 1 }, counts: { pending: 1 } });
    expect(before.copy_grouping).toMatchObject({ window: { records: 1 }, counts: { pending: 1 } });
    // No R2 object: the mail is recorded as blocked without reading any bytes.
    expect(await repairMailIdentity(env)).toMatchObject({ indexed: 0, blocked: 1 });
    expect(
      (await env.MAIL_CATALOG.prepare("SELECT raw_key FROM mail_identity").all()).results,
    ).toEqual([{ raw_key: mailKey }]);
    const after = (await getMailHealth(env, principal)).sections;
    expect(after.copy_grouping).toMatchObject({ counts: { pending: 0, blocked: 1 } });
    expect(after.forward_failures).toMatchObject({ window: { records: 1 } });
    expect(after.catalog).toMatchObject({
      window: { records: 2 },
      counts: { stored: 2, sms_sources: 1, ingress_snapshot_unknown: 1 },
    });
  });
});

describe("the D1 schema", () => {
  // A channel's own columns belong in one side table. Everything else about a message
  // (routing, state, classification) is keyed by raw_key and shared by every channel
  // (docs/archive-catalog.md#one-catalog-for-every-channel).
  it("has no table that copies another one for a single channel", async () => {
    const tables = (
      await env.MAIL_CATALOG.prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'",
      ).all<{ name: string }>()
    ).results.map((table) => table.name);
    expect(tables.filter((name) => name.startsWith("sms_")).sort()).toEqual([
      "sms_messages",
      // Dropped once SMS classifications live in routing_classifications (#787).
      "sms_routing_classifications",
    ]);
    const columns = new Map<string, string[]>();
    for (const { name, column } of (
      await env.MAIL_CATALOG.prepare(
        `SELECT t.value AS name,c.name AS "column" FROM json_each(?) t JOIN pragma_table_info(t.value) c
        ORDER BY t.value,c.name`,
      )
        .bind(JSON.stringify(tables))
        .all<{ name: string; column: string }>()
    ).results)
      columns.set(name, [...(columns.get(name) ?? []), column]);
    const copies = [...columns].flatMap(([name, own]) =>
      [...columns]
        .filter(
          ([other, theirs]) =>
            other !== name &&
            (name.endsWith(`_${other}`) ||
              (own.length > 4 && name > other && String(own) === String(theirs))),
        )
        .map(([other]) => `${name} copies ${other}`),
    );
    expect(copies).toEqual(["sms_routing_classifications copies routing_classifications"]);
  });
});
