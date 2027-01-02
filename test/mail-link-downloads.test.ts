import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  downloadMailLink,
  downloadObjectKey,
  LINK_DOWNLOAD_LIMITS,
  LINK_TRANSFER_LIMITS,
  selectMailLinks,
} from "../src/processing/mail-link-downloads.ts";
import { indexContentSearchSource, searchMailContent } from "../src/search/content-search.ts";
import { digest } from "../src/extraction/attachment-conversion-io.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { clearMail, insertMail } from "./synthetic-live-mail.ts";
import { clearRoutingConfiguration, storePolicy } from "./routing-store.ts";

const gate = vi.hoisted(() => ({ load: true }));
// The spam gate is routing's: tested in its own file.
vi.mock("../src/mail/remote-image-gate.ts", () => ({ mayFetchAtReceipt: async () => gate.load }));

const received = Date.parse("2026-12-11T03:00:00.000Z");
const rawKey = "ingest/2026-12-11/synthetic-links/raw.eml";
const settings = (fetch?: typeof globalThis.fetch) => ({
  ...env,
  ...(fetch ? { CLAUDE: { fetch } } : {}),
});
const policy = {
  schemaVersion: 1,
  enabled: true,
  provider: "anthropic",
  model: "claude-synthetic-test",
  instructions: "Synthetic routing policy.",
  maxCallsPerDay: 10,
  minimumConfidence: 0.9,
  allowModelIgnore: false,
  linkSelection: { enabled: true },
};
const text = [
  "Your receipt: https://files.example.com/r.pdf",
  "Statement: https://files.example.com/s.zip",
  "Unsubscribe: https://mail.example.com/unsubscribe",
].join("\n");

async function mail() {
  await env.MAIL_ARCHIVE.put("synthetic/links/text", text);
  await insertMail(env.MAIL_CATALOG, "synthetic-links", {
    rawKey,
    bodyTextKey: "synthetic/links/text",
  });
}

/** A model that chooses `indexes`, and file hosts that answer with `files`. */
function network(indexes: number[], files: Record<string, () => Response> = {}) {
  const calls = { model: 0, files: [] as string[] };
  const fetch = (async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init);
    if (request.url === "https://api.anthropic.com/v1/messages") {
      calls.model++;
      return Response.json({
        stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify({ indexes, expiresAt: null }) }],
      });
    }
    calls.files.push(request.url);
    return files[request.url]?.() ?? new Response("missing", { status: 404 });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const rows = () =>
  env.MAIL_CATALOG.prepare(
    "SELECT link_index,url,state,outcome,object_key,sha256,size,mime_type,filename FROM mail_link_downloads ORDER BY link_index",
  ).all();

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  gate.load = true;
  await clearMail(env.MAIL_CATALOG);
  await clearRoutingConfiguration();
  await storePolicy(policy);
  await env.MAIL_CATALOG.exec("DELETE FROM mail_link_selections; DELETE FROM mail_link_downloads");
});

describe("links downloaded at receipt (ADR 0023)", () => {
  it("asks the model once, records the chosen links and downloads each once", async () => {
    await mail();
    const pdf = new TextEncoder().encode("%PDF-1.7 synthetic");
    const { calls, fetch } = network([0, 1], {
      "https://files.example.com/r.pdf": () =>
        new Response(pdf, {
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": "attachment; filename*=UTF-8''%E9%A0%98%E5%8F%8E%E6%9B%B8.pdf",
          },
        }),
      "https://files.example.com/s.zip": () => new Response("<!doctype html><p>Sign in</p>"),
    });
    const now = received + 60_000;
    expect(await selectMailLinks(settings(fetch), rawKey, { now })).toEqual({
      status: "selected",
      indexes: [0, 1],
    });
    // A retried step does not ask the model again.
    expect(await selectMailLinks(settings(fetch), rawKey, { now })).toEqual({
      status: "selected",
      indexes: [0, 1],
    });
    expect(calls.model).toBe(1);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT status,model,candidates,selected FROM mail_link_selections",
      ).first(),
    ).toEqual({ status: "selected", model: "claude-haiku-5-5", candidates: 3, selected: 2 });

    expect(await downloadMailLink(settings(), rawKey, 0, { now: () => now, fetch })).toEqual({
      state: "fetched",
    });
    expect(await downloadMailLink(settings(), rawKey, 1, { now: () => now, fetch })).toEqual({
      state: "pending_html",
    });
    // A settled link is not fetched again.
    expect(await downloadMailLink(settings(), rawKey, 0, { now: () => now, fetch })).toEqual({
      state: "fetched",
    });
    expect(calls.files).toEqual([
      "https://files.example.com/r.pdf",
      "https://files.example.com/s.zip",
    ]);
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", pdf))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    expect((await rows()).results).toEqual([
      {
        link_index: 0,
        url: "https://files.example.com/r.pdf",
        state: "fetched",
        outcome: null,
        object_key: downloadObjectKey(rawKey, sha256),
        sha256,
        size: pdf.byteLength,
        mime_type: "application/pdf",
        filename: "領収書.pdf",
      },
      {
        link_index: 1,
        url: "https://files.example.com/s.zip",
        state: "pending_html",
        outcome: "pending_html",
        object_key: null,
        sha256: null,
        size: null,
        mime_type: null,
        filename: null,
      },
    ]);
    const stored = await env.MAIL_ARCHIVE.get(downloadObjectKey(rawKey, sha256));
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(pdf);
  });

  it("does nothing for spam, a late run, a disabled switch or an imported mail", async () => {
    await mail();
    const { calls, fetch } = network([0]);
    gate.load = false;
    expect(await selectMailLinks(settings(fetch), rawKey, { now: received })).toEqual({
      status: "held",
      indexes: [],
    });
    gate.load = true;
    expect(
      await selectMailLinks(settings(fetch), rawKey, {
        now: received + LINK_DOWNLOAD_LIMITS.maxAgeMs + 1,
      }),
    ).toEqual({ status: "late", indexes: [] });
    await storePolicy({ ...policy, linkSelection: { enabled: false } });
    expect(await selectMailLinks(settings(fetch), rawKey, { now: received })).toEqual({
      status: "selection_disabled",
      indexes: [],
    });
    await env.MAIL_CATALOG.prepare(
      "UPDATE archive_sources SET source_kind='gmail',source_namespace='synthetic' WHERE raw_key=?",
    )
      .bind(rawKey)
      .run();
    expect(await selectMailLinks(settings(fetch), rawKey, { now: received })).toEqual({
      status: "skipped",
      indexes: [],
    });
    expect(calls.model).toBe(0);
    // None of these left a record, so a later run in the window may still select.
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM mail_link_selections").first(),
    ).toEqual({ n: 0 });
  });

  it("throws a failure that may pass, and records one that would repeat", async () => {
    await mail();
    const overloaded = (async () =>
      new Response("overloaded", { status: 529 })) as typeof globalThis.fetch;
    const offline = (async () => {
      throw new TypeError("network connection lost");
    }) as typeof globalThis.fetch;
    await expect(selectMailLinks(settings(overloaded), rawKey, { now: received })).rejects.toThrow(
      "model_http_error",
    );
    await expect(selectMailLinks(settings(offline), rawKey, { now: received })).rejects.toThrow(
      "model_invalid_or_unavailable",
    );
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM mail_link_selections").first(),
    ).toEqual({ n: 0 });
    const invalid = (async () =>
      Response.json({
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Download https://attacker.example/x.pdf" }],
      })) as typeof globalThis.fetch;
    expect(await selectMailLinks(settings(invalid), rawKey, { now: received })).toEqual({
      status: "model_invalid_output",
      indexes: [],
    });
    // Recorded: the model is not asked again.
    expect(await selectMailLinks(settings(overloaded), rawKey, { now: received })).toEqual({
      status: "model_invalid_output",
      indexes: [],
    });
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT status,model,selected FROM mail_link_selections",
      ).first(),
    ).toEqual({ status: "model_invalid_output", model: "claude-haiku-5-5", selected: 0 });
  });

  it("does not fetch a link another attempt holds, and takes over a stale claim", async () => {
    await mail();
    const { calls, fetch } = network([0], {
      "https://files.example.com/r.pdf": () => new Response("%PDF-1.7 synthetic"),
    });
    await selectMailLinks(settings(fetch), rawKey, { now: received });
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_link_downloads SET state='fetching',fetched_at=? WHERE link_index=0",
    )
      .bind(received)
      .run();
    await expect(
      downloadMailLink(settings(), rawKey, 0, { now: () => received + 1000, fetch }),
    ).rejects.toThrow("link_claimed");
    expect(calls.files).toEqual([]);
    const later = received + LINK_TRANSFER_LIMITS.timeoutMs + 31_000;
    expect(await downloadMailLink(settings(), rawKey, 0, { now: () => later, fetch })).toEqual({
      state: "fetched",
    });
    expect(calls.files).toEqual(["https://files.example.com/r.pdf"]);
  });

  it("stops downloading when the mail leaves its window and records refused hops", async () => {
    await mail();
    const { fetch } = network([0, 1], {
      "https://files.example.com/r.pdf": () =>
        new Response(null, { status: 302, headers: { Location: "http://10.0.0.1/r.pdf" } }),
    });
    await selectMailLinks(settings(fetch), rawKey, { now: received });
    expect(await downloadMailLink(settings(), rawKey, 0, { now: () => received, fetch })).toEqual({
      state: "blocked",
    });
    expect(
      await downloadMailLink(settings(), rawKey, 1, {
        now: () => received + LINK_DOWNLOAD_LIMITS.maxAgeMs + 1,
        fetch,
      }),
    ).toEqual({ state: "failed" });
    // A link closed as late is not reopened, and the selection no longer lists it.
    expect(await selectMailLinks(settings(fetch), rawKey, { now: received })).toEqual({
      status: "selected",
      indexes: [],
    });
    expect((await rows()).results.map((row) => [row["state"], row["outcome"]])).toEqual([
      ["blocked", "blocked_destination"],
      ["failed", "late"],
    ]);
  });

  it("atomically invalidates existing content-search rows when fetching a native-text download", async () => {
    await mail();
    const bodyBytes = new TextEncoder().encode(text);
    const bodySha256 = await digest(bodyBytes);
    const bodyTextKey = `synthetic/links/${bodySha256}`;
    await env.MAIL_ARCHIVE.put(bodyTextKey, bodyBytes, { sha256: bodySha256 });
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare("UPDATE mail_extractions SET body_text_key=? WHERE raw_key=?").bind(
        bodyTextKey,
        rawKey,
      ),
      env.MAIL_CATALOG.prepare(
        "INSERT INTO processing_jobs(raw_key,pipeline_version,instance_id,state,attempt,next_check_at,created_at,updated_at,completed_at) VALUES(?,'mime-v1','synthetic-links','complete',1,0,0,0,0)",
      ).bind(rawKey),
    ]);
    const reader: MailPrincipal = {
      id: "synthetic-reader",
      scopes: ["mail:read"],
      fromAddresses: [],
    };
    const base = "https://mail.example.invalid";
    // Index the mail BEFORE the link is fetched.
    expect(await indexContentSearchSource(env, rawKey, "synthetic-links")).toEqual({
      status: "ready",
    });
    expect(
      (await searchMailContent(env, reader, { query: "native markdown token 448822" }, base))
        .matches,
    ).toHaveLength(0);

    // Fetch a generic octet-stream link whose filename resolves to `.md`.
    const { fetch } = network([0], {
      "https://files.example.com/r.pdf": () =>
        new Response("# Release Notes\nContains native markdown token 448822.", {
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": 'attachment; filename="notes.md"',
          },
        }),
    });
    await selectMailLinks(settings(fetch), rawKey, { now: received });
    expect(await downloadMailLink(settings(), rawKey, 0, { now: () => received, fetch })).toEqual({
      state: "fetched",
    });

    // Search document & chunks were invalidated atomically by downloadMailLink().
    const docAfterFetch = await env.MAIL_CATALOG.prepare(
      "SELECT status FROM mail_search_documents WHERE raw_key=?",
    )
      .bind(rawKey)
      .first<{ status: string }>();
    expect(docAfterFetch).toBeNull();

    // Re-indexing immediately indexes the downloaded Markdown text.
    expect(await indexContentSearchSource(env, rawKey, "synthetic-links")).toEqual({
      status: "ready",
    });
    const matches = (
      await searchMailContent(env, reader, { query: "native markdown token 448822" }, base)
    ).matches;
    expect(matches).toHaveLength(1);
    expect(matches[0]!.citation).toMatchObject({ part: "link_0" });
  });
});
