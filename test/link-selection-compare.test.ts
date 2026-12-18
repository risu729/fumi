import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleLinkSelectionCompare } from "../src/link-selection-compare.ts";
import type { MailPrincipal } from "../src/principal.ts";

const admin: MailPrincipal = { id: "synthetic-admin", scopes: ["mail:routing"], fromAddresses: [] };
const reader: MailPrincipal = { id: "synthetic-reader", scopes: ["mail:read"], fromAddresses: [] };
const text =
  "Receipt: https://files.example.com/r.pdf\nUnsubscribe: https://mail.example.com/unsubscribe";
const html = '<a href="https://files.example.com/r.pdf">Download receipt</a>';

async function liveMail(id: string) {
  const raw = `synthetic/compare/${id}/raw.eml`;
  await env.MAIL_ARCHIVE.put(`${raw}.text`, text);
  await env.MAIL_ARCHIVE.put(`${raw}.html`, html);
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES('email_routing','ingress-v1',?,?,?,'2026-12-18T00:00:00.000Z','present','missing',?,0,0)`,
  )
    .bind(id, raw, `${raw}.receipt`, "a".repeat(64))
    .run();
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at) VALUES(?,'mime-v1',?,1,?,'complete',?,'[]',0,'synthetic/body-json',?,?,'synthetic/manifest',0)`,
  )
    .bind(
      raw,
      "a".repeat(64),
      id,
      JSON.stringify({ subject: "Synthetic receipt" }),
      `${raw}.text`,
      `${raw}.html`,
    )
    .run();
}

const compare = (principal: MailPrincipal, body: unknown) =>
  handleLinkSelectionCompare(
    new Request("https://mail.example.invalid/api/admin/link-selection/compare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { ...env, ROUTING_ANTHROPIC_API_KEY: "synthetic-key" } as Env,
    principal,
  );

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.exec("DELETE FROM mail_extractions; DELETE FROM archive_sources;");
});
afterEach(() => vi.restoreAllMocks());

describe("link selection model comparison", () => {
  it("runs each named model on stored live mail without fetching or storing", async () => {
    await liveMail("compare-a");
    const models: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (resource, init) => {
      const request = new Request(resource, init);
      expect(request.url).toBe("https://api.anthropic.com/v1/messages");
      const { model } = (await request.json()) as { model: string };
      models.push(model);
      // One model failing leaves the other's answer in the response.
      if (model === "claude-synthetic-b") return new Response("unavailable", { status: 529 });
      return Response.json({
        stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify({ indexes: [0], expiresAt: null }) }],
      });
    });
    const response = await compare(admin, {
      mailIds: ["mail_compare-a", "mail_missing"],
      models: ["claude-synthetic-a", "claude-synthetic-b"],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { mails: unknown[] };
    expect(body.mails).toEqual([
      {
        mail_id: "mail_compare-a",
        subject: "Synthetic receipt",
        candidates: [
          { index: 0, url: "https://files.example.com/r.pdf", label: "Download receipt" },
          { index: 1, url: "https://mail.example.com/unsubscribe", label: null },
        ],
        results: [
          { model: "claude-synthetic-a", ms: expect.any(Number), indexes: [0], expires_at: null },
          { model: "claude-synthetic-b", ms: expect.any(Number), code: "model_http_error" },
        ],
      },
      { mail_id: "mail_missing", error: "not_found" },
    ]);
    expect(models.toSorted()).toEqual(["claude-synthetic-a", "claude-synthetic-b"]);
  });

  it("refuses a principal without the routing scope and a malformed request", async () => {
    const send = vi.spyOn(globalThis, "fetch");
    expect((await compare(reader, { mailIds: ["mail_a"], models: ["claude-a"] })).status).toBe(403);
    expect((await compare(admin, { mailIds: [], models: ["claude-a"] })).status).toBe(400);
    expect(
      (await compare(admin, { mailIds: ["mail_a"], models: ["gpt-4", "claude-a"] })).status,
    ).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });
});
