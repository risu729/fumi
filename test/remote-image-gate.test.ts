import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  mayFetchAtReceipt,
  mayLoadRemoteImages,
  STORED_IMAGE_DAYS,
  storedImagesExpired,
} from "../src/mail/remote-image-gate.ts";

const sha = "a".repeat(64);
/** One catalogued original, and its routing job when `job` is given. */
async function mail(
  id: string,
  options: {
    kind?: "email_routing" | "gmail";
    notify?: 0 | 1;
    job?: { state: string; outcome: string | null; spam: 0 | 1 | null; sha?: string };
  } = {},
) {
  const rawKey = `synthetic/${id}/raw.eml`;
  const statements = [
    env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,
      raw_state,receipt_state,raw_sha256,observed_pass,observed_revision,notify_events)
      VALUES(?,?,?,?,?,'present','missing',?,0,0,?)`).bind(
      options.kind ?? "email_routing",
      (options.kind ?? "email_routing") === "email_routing" ? "ingress-v1" : "synthetic",
      id,
      rawKey,
      `${rawKey}.receipt`,
      sha,
      options.notify ?? 1,
    ),
  ];
  if (options.job)
    statements.push(
      env.MAIL_CATALOG.prepare(`INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,
        state,outcome,spam,updated_at) VALUES(?,?,1,1,?,?,?,1)`).bind(
        rawKey,
        options.job.sha ?? sha,
        options.job.state,
        options.job.outcome,
        options.job.spam,
      ),
    );
  await env.MAIL_CATALOG.batch(statements);
  return `mail_${id}`;
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_jobs"),
    env.MAIL_CATALOG.prepare("DELETE FROM archive_sources"),
  ]);
});

describe("remote image gate (ADR 0019 decision 5, ADR 0021 decision 6)", () => {
  it("holds spam and undecided live mail, and loads the rest", async () => {
    // [ID, the mail, loads at opening, fetched at receipt]
    const cases: [string, Parameters<typeof mail>[1], boolean, boolean?][] = [
      ["spam-ignored", { job: { state: "ignored", outcome: "ignore", spam: 1 } }, false],
      ["spam-left", { job: { state: "ignored", outcome: "leave", spam: 1 } }, false],
      ["spam-notified", { job: { state: "complete", outcome: "notify", spam: 1 } }, false],
      ["no-job", {}, false],
      ["held", { job: { state: "held", outcome: "unknown", spam: null } }, false],
      // An owner offer still under way.
      ["owner-waiting", { job: { state: "waiting", outcome: null, spam: null } }, false],
      // A decision for other bytes than the catalog holds now.
      [
        "stale",
        { job: { state: "ignored", outcome: "leave", spam: 0, sha: "b".repeat(64) } },
        false,
      ],
      // Ignored mail loads when it is opened, but nothing is fetched for it at receipt.
      ["ignored", { job: { state: "ignored", outcome: "ignore", spam: 0 } }, true, false],
      ["left", { job: { state: "ignored", outcome: "leave", spam: 0 } }, true],
      ["notify-pending", { job: { state: "waiting", outcome: "notify", spam: 0 } }, true],
      ["owner-handled", { job: { state: "complete", outcome: null, spam: 0 } }, true],
      // Decided before the flag.
      ["before-flag", { job: { state: "ignored", outcome: "leave", spam: null } }, true],
      ["before-flag-complete", { job: { state: "complete", outcome: null, spam: null } }, true],
      // Mail routing never sees loads at opening, but only a decided mail is fetched.
      ["not-notifying", { notify: 0 }, true, false],
      ["imported", { kind: "gmail", notify: 0 }, true, false],
    ];
    for (const [id, options, load, fetch = load] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- One synthetic mail at a time.
      const mailId = await mail(id, options);
      // oxlint-disable-next-line no-await-in-loop -- Checked in order, named on failure.
      expect([id, await mayLoadRemoteImages(env, mailId)]).toEqual([id, load]);
      // oxlint-disable-next-line no-await-in-loop -- The receipt side answers alike.
      expect([id, await mayFetchAtReceipt(env, mailId)]).toEqual([id, fetch]);
    }
  });
  it("answers no for an ID it cannot read as exactly one mail", async () => {
    expect(await mayLoadRemoteImages(env, "mail_missing")).toBe(false);
    expect(await mayLoadRemoteImages(env, "sms_synthetic")).toBe(false);
    await mail("shared", { kind: "gmail", notify: 0 });
    await env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,
      raw_state,receipt_state,raw_sha256,observed_pass,observed_revision,notify_events)
      VALUES('email_routing','ingress-v1','shared','synthetic/other/raw.eml','synthetic/other/raw.eml.receipt','present','missing',?,0,0,0)`)
      .bind(sha)
      .run();
    expect(await mayLoadRemoteImages(env, "mail_shared")).toBe(false);
  });
  it("calls a mail's stored images expired once R2 deletes them by their age", async () => {
    const fetchedAt = Date.parse("2026-12-12T15:44:00.000Z");
    const expires = fetchedAt + STORED_IMAGE_DAYS * 24 * 60 * 60_000;
    await env.MAIL_CATALOG.exec("DELETE FROM mail_remote_images");
    for (const [id, outcome, size] of [
      ["stored", "stored", 12],
      ["refused", "http_403", null],
      // Stored once, and refused when the owner asked for it after R2 had deleted it.
      ["refused-later", "http_403", 12],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- One synthetic mail at a time.
      await mail(id);
      // oxlint-disable-next-line no-await-in-loop -- After its mail.
      await env.MAIL_CATALOG.prepare(
        "INSERT INTO mail_remote_images(raw_key,image_key,outcome,size,fetched_at) VALUES(?,?,?,?,?)",
      )
        .bind(`synthetic/${id}/raw.eml`, "a".repeat(32), outcome, size, fetchedAt)
        .run();
    }
    await mail("never-fetched", { kind: "gmail", notify: 0 });
    expect(await storedImagesExpired(env, "mail_stored", expires - 1)).toBe(false);
    expect(await storedImagesExpired(env, "mail_stored", expires)).toBe(true);
    expect(await storedImagesExpired(env, "mail_refused-later", expires)).toBe(true);
    // Nothing was stored for these, so nothing expires.
    expect(await storedImagesExpired(env, "mail_refused", expires)).toBe(false);
    expect(await storedImagesExpired(env, "mail_never-fetched", expires)).toBe(false);
    expect(await storedImagesExpired(env, "sms_stored", expires)).toBe(false);
    await env.MAIL_CATALOG.exec("DELETE FROM mail_remote_images");
  });
});
