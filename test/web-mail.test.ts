import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IDENTITY_VERSION } from "../src/mail-identity.ts";
import { searchMail } from "../src/mail-read.ts";
import type { MailPrincipal } from "../src/principal.ts";
import type { MailListResult } from "../src/web-context.ts";
import { requestTimeZone, WEB_MAIL_LIMITS, webMail } from "../src/web-mail.ts";
import { receivedTime } from "../web/time.ts";
import { clearMail, insertMail } from "./synthetic-live-mail.ts";

const reader: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
const now = Date.parse("2026-12-11T07:00:00.000Z");
const mail = (principal = reader) => webMail(env, principal, "Asia/Tokyo", () => now);
const ready = (result: MailListResult) => {
  if (result.status !== "ready") throw new Error(result.status);
  return result;
};

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
});

describe("web mail list", () => {
  it("lists live mail newest first with sender, recipient, subject and preview", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-older", {
      receivedAt: "2026-12-10T22:00:00.000Z",
      metadata: {
        subject: "Older",
        from: { name: "Synthetic Sender", address: "sender@example.invalid" },
        to: [
          { name: "", address: "first@example.invalid" },
          { name: "", address: "second@example.invalid" },
        ],
      },
      preview: "The first characters of the older body.",
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-newer", {
      receivedAt: "2026-12-11T06:30:00.000Z",
      metadata: { subject: "Newer", from: { name: "", address: "plain@example.invalid" } },
    });
    // Imported mail is not live mail.
    await insertMail(env.MAIL_CATALOG, "synthetic-import", {
      sourceKind: "gmail",
      receivedAt: "2026-12-11T06:45:00.000Z",
    });
    expect(await mail().list(null)).toEqual({
      status: "ready",
      now,
      timeZone: "Asia/Tokyo",
      older: null,
      rows: [
        {
          id: "mail_synthetic-newer",
          receivedAt: "2026-12-11T06:30:00.000Z",
          from: "plain@example.invalid",
          to: null,
          subject: "Newer",
          preview: null,
        },
        {
          id: "mail_synthetic-older",
          receivedAt: "2026-12-10T22:00:00.000Z",
          from: "Synthetic Sender",
          to: { address: "first@example.invalid", others: 1 },
          subject: "Older",
          preview: "The first characters of the older body.",
        },
      ],
    });
  });

  it("shows a preview only from the current extraction", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-stale", {
      preview: "Built from an extraction that was replaced.",
      previewManifest: "synthetic/manifest/replaced",
    });
    const gone = await insertMail(env.MAIL_CATALOG, "synthetic-gone", {
      receivedAt: "2026-12-11T02:00:00.000Z",
      preview: "Its original is no longer present.",
    });
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET raw_state='missing' WHERE raw_key=?")
      .bind(gone)
      .run();
    expect(ready(await mail().list(null)).rows.map((row) => [row.id, row.preview])).toEqual([
      ["mail_synthetic-stale", null],
      ["mail_synthetic-gone", null],
    ]);
  });

  it("keeps one row per original, also for two deliveries of one message", async () => {
    const keys = await Promise.all(
      ["synthetic-copy-a", "synthetic-copy-b"].map((id) => insertMail(env.MAIL_CATALOG, id)),
    );
    // The same message twice: the MCP search would show one representative.
    await env.MAIL_CATALOG.batch(
      keys.map((key) =>
        env.MAIL_CATALOG.prepare(
          `INSERT INTO mail_identity(raw_key,identity_version,raw_sha256,status,group_id,group_rule,indexed_at)
           VALUES(?,?,?,'complete','synthetic-group','message_id_dkim','2026-12-11T03:00:00.000Z')`,
        ).bind(key, IDENTITY_VERSION, "a".repeat(64)),
      ),
    );
    const collapsed = await searchMail(env, reader, { archive_source: "email_routing" });
    expect(collapsed.emails).toHaveLength(1);
    expect(ready(await mail().list(null)).rows).toHaveLength(2);
  });

  it("reads untrusted metadata of any shape as missing fields", async () => {
    const shapes: unknown[] = [
      null,
      "text",
      [],
      { subject: 7, from: "sender", to: "recipient" },
      { subject: { nested: true }, from: { name: 1, address: ["x"] }, to: [null, 3, {}] },
      { subject: "Kept", from: { name: "", address: "" }, to: [{ address: "" }] },
    ];
    for (const [index, metadata] of shapes.entries())
      // oxlint-disable-next-line no-await-in-loop -- A handful of rows in a fixed order.
      await insertMail(env.MAIL_CATALOG, `synthetic-shape-${index}`, {
        receivedAt: `2026-12-11T03:00:0${index}.000Z`,
        metadata,
      });
    const { rows } = ready(await mail().list(null));
    expect(rows.map((row) => [row.subject, row.from, row.to])).toEqual([
      ["Kept", null, null],
      ...Array.from({ length: 5 }, () => [null, null, null]),
    ]);
  });

  it("continues through older pages and refuses a position it did not give out", async () => {
    const count = WEB_MAIL_LIMITS.rows + 3;
    for (let index = 0; index < count; index += 1)
      // oxlint-disable-next-line no-await-in-loop -- Rows get increasing times.
      await insertMail(env.MAIL_CATALOG, `synthetic-${String(index).padStart(3, "0")}`, {
        receivedAt: new Date(Date.parse("2026-12-01T00:00:00.000Z") + index * 60_000).toISOString(),
      });
    const first = ready(await mail().list(null));
    expect(first.rows).toHaveLength(WEB_MAIL_LIMITS.rows);
    expect(first.rows[0]!.id).toBe(`mail_synthetic-${String(count - 1).padStart(3, "0")}`);
    expect(first.older).not.toBeNull();
    const second = ready(await mail().list(first.older));
    expect(second.rows.map((row) => row.id)).toEqual([
      "mail_synthetic-002",
      "mail_synthetic-001",
      "mail_synthetic-000",
    ]);
    expect(second.older).toBeNull();

    const foreign = btoa(JSON.stringify({ ...JSON.parse(atob(first.older!)), query: "[]" }));
    for (const page of [
      "",
      "not a position",
      "x".repeat(WEB_MAIL_LIMITS.pageCharacters + 1),
      foreign,
    ])
      // oxlint-disable-next-line no-await-in-loop -- Four short calls.
      expect(await mail().list(page)).toEqual({ status: "page_gone" });
  });

  it("needs the scope that reads mail, and reads nothing without it", async () => {
    const failing = {
      MAIL_ARCHIVE: env.MAIL_ARCHIVE,
      MAIL_CATALOG: {
        prepare() {
          throw new Error("D1 must not be read");
        },
      },
    } as unknown as typeof env;
    const limited: MailPrincipal = { id: reader.id, scopes: ["mail:events"], fromAddresses: [] };
    expect(await webMail(failing, limited, "UTC").list(null)).toEqual({ status: "not_allowed" });
    await expect(webMail(failing, reader, "UTC").list(null)).rejects.toThrow("D1 must not be read");
  });
});

describe("web mail times", () => {
  it("takes the request's time zone only when it names one", () => {
    const zone = (timezone: unknown) => requestTimeZone({ cf: { timezone } } as unknown as Request);
    expect(zone("Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(zone("Not/AZone")).toBe("UTC");
    expect(zone('"><script>')).toBe("UTC");
    expect(zone(7)).toBe("UTC");
    expect(requestTimeZone(new Request("https://mail.example.invalid/"))).toBe("UTC");
  });

  it("writes today's mail as a time, this year's as a day, older mail with its year", () => {
    const at = (iso: string | null) => receivedTime(iso, now, "Asia/Tokyo");
    // 16:00 on 11 December in Tokyo.
    expect(at("2026-12-11T06:30:00.000Z")).toEqual({ short: "15:30", full: "11 Dec 2026, 15:30" });
    // The day before in UTC, the same day in Tokyo.
    expect(at("2026-12-10T15:05:00.000Z")?.short).toBe("00:05");
    expect(at("2026-12-10T14:59:00.000Z")?.short).toBe("10 Dec");
    expect(at("2025-12-31T15:00:00.000Z")?.short).toBe("1 Jan");
    expect(at("2025-12-31T14:59:00.000Z")?.short).toBe("31 Dec 2025");
    expect(receivedTime("2026-12-11T06:30:00.000Z", now, "UTC")?.short).toBe("06:30");
    expect(at(null)).toBeNull();
    expect(at("not a time")).toBeNull();
  });
});
