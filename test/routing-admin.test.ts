import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { dispatchDigest } from "../src/routing/plugin-offer.ts";
import { routingAdminRoutes } from "../src/http/routing-admin-http.ts";
import { handleHttp } from "../src/http/http.ts";
import { routingRuntime } from "../src/routing/routing-runtime.ts";
import { mounted } from "./mounted-routes.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";

const handleRoutingAdmin = mounted("/api/admin/routing", routingAdminRoutes);
beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
const operator = { id: "synthetic-operator", scopes: ["mail:routing"], fromAddresses: [] };
const reader = { ...operator, scopes: ["mail:read"] };
const request = (action: string, method = "POST", body?: BodyInit) =>
  new Request(`https://mail.example.invalid/api/admin/routing/${action}`, {
    method,
    ...(body === undefined ? {} : { body }),
  });
describe("authenticated routing controls", () => {
  it("keeps every operation behind the dedicated operator grant", async () => {
    for (const action of [
      "activate",
      "drain",
      "reconcile",
      "receipt",
      "repin",
      "retry/mail_synthetic",
      "owner-manifest",
      "owner-manifest/synthetic",
      "policy/status",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Verify the authorization boundary for each independent control.
      expect((await handleRoutingAdmin(request(action), env, reader)).status).toBe(403);
    }
  });
  it("accepts empty network POST streams but rejects input, query scope and incorrect methods", async () => {
    const empty = new ReadableStream<Uint8Array>({
      start(c) {
        c.close();
      },
    });
    expect((await handleRoutingAdmin(request("drain", "POST", empty), env, operator)).status).toBe(
      200,
    );
    expect((await handleRoutingAdmin(request("drain", "POST", "x"), env, operator)).status).toBe(
      400,
    );
    expect(
      (await handleRoutingAdmin(request("activate?destination=mail"), env, operator)).status,
    ).toBe(400);
    expect((await handleRoutingAdmin(request("activate", "GET"), env, operator)).status).toBe(405);
    expect(await (await handleRoutingAdmin(request("activate"), env, operator)).json()).toEqual({
      status: "disabled",
      mode: "unobserved",
    });
  });
  it("runs the owner-manifest pass on request, bodyless and POST only", async () => {
    expect((await handleRoutingAdmin(request("repin", "GET"), env, operator)).status).toBe(405);
    expect((await handleRoutingAdmin(request("repin", "POST", "x"), env, operator)).status).toBe(
      400,
    );
    expect(await (await handleRoutingAdmin(request("repin"), env, operator)).json()).toEqual({
      status: "disabled",
      owners: [],
    });
  });
  it("rejects malformed receipt evidence and missing retry sources", async () => {
    const receipt = new Request(request("receipt"), {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ result: "handled", url: "https://untrusted.invalid" }),
    });
    expect((await handleRoutingAdmin(receipt, env, operator)).status).toBe(400);
    expect((await handleRoutingAdmin(request("retry/mail_missing"), env, operator)).status).toBe(
      404,
    );
  });
  it("serves policy status and rejects unknown actions and policy paths", async () => {
    expect((await handleRoutingAdmin(request("policy/status", "GET"), env, operator)).status).toBe(
      200,
    );
    expect((await handleRoutingAdmin(request("unknown"), env, operator)).status).toBe(404);
    expect((await handleRoutingAdmin(request("policy/unknown", "GET"), env, operator)).status).toBe(
      404,
    );
  });
  it("mounts the same-origin and JWT guard before administrator handlers", async () => {
    expect((await handleHttp(request("drain"), env)).status).toBe(401);
    const cross = new Request(request("drain"), {
      headers: { origin: "https://untrusted.invalid" },
    });
    expect((await handleHttp(cross, env)).status).toBe(403);
    expect((await handleHttp(request("owner-manifest", "GET"), env)).status).toBe(401);
    expect(
      (
        await handleHttp(
          new Request(request("owner-manifest", "GET"), {
            headers: { origin: "https://untrusted.invalid" },
          }),
          env,
        )
      ).status,
    ).toBe(403);
  });
  it("rejects owner manifest methods and selectors before reading the binding", async () => {
    expect((await handleRoutingAdmin(request("owner-manifest/owner"), env, operator)).status).toBe(
      405,
    );
    expect(
      (
        await handleRoutingAdmin(
          request("owner-manifest/owner?url=https://untrusted.invalid", "GET"),
          env,
          operator,
        )
      ).status,
    ).toBe(400);
  });
  it("reads a named owner's manifest only through its configured binding", async () => {
    const json = JSON.stringify({
      schemaVersion: 1,
      pluginId: "synthetic-owner",
      version: "1.0.0",
      protocol: "fumi-offer-v1",
      mode: "exclusive",
      inputFields: ["subject"],
      capabilities: ["offer"],
      match: 'subject == "Synthetic"',
    });
    const publication = { json, sha256: await dispatchDigest(json) };
    const named = { manifest: async () => publication };
    const unused = { manifest: vi.fn() };
    const withOwners = {
      ...env,
      ROUTING_RPC_OWNERS: JSON.stringify([
        { ref: "synthetic-a", identity: JSON.stringify(["synthetic-owner-a", "Offer"]) },
        { ref: "synthetic-b", identity: JSON.stringify(["synthetic-owner-b", "Offer"]) },
      ]),
      ROUTING_OWNER_RPC_0: unused,
      ROUTING_OWNER_RPC_1: named,
    } as Env;
    const response = await handleRoutingAdmin(
      request("owner-manifest/synthetic-b", "GET"),
      withOwners,
      operator,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ...publication,
      binding: { kind: "rpc", serviceRef: "synthetic-b", name: "ROUTING_OWNER_RPC_1" },
    });
    expect(unused.manifest).not.toHaveBeenCalled();
    for (const action of [
      "owner-manifest",
      "owner-manifest/synthetic-c",
      "owner-manifest/Synthetic-b",
      "owner-manifest/default",
      "owner-manifest/",
      "owner-manifest/synthetic-b/",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Each unknown selector is checked on its own.
      expect((await handleRoutingAdmin(request(action, "GET"), withOwners, operator)).status).toBe(
        404,
      );
    }
    expect(
      (await handleRoutingAdmin(request("owner-manifest/synthetic-b"), withOwners, operator))
        .status,
    ).toBe(405);
    expect(
      (
        await handleRoutingAdmin(
          request("owner-manifest/synthetic-b?ref=synthetic-a", "GET"),
          withOwners,
          operator,
        )
      ).status,
    ).toBe(400);
    const unbound = { ...withOwners, ROUTING_OWNER_RPC_1: undefined } as Env;
    expect(
      (await handleRoutingAdmin(request("owner-manifest/synthetic-b", "GET"), unbound, operator))
        .status,
    ).toBe(503);
    expect(unused.manifest).not.toHaveBeenCalled();
  });
  it("connects unresolved classification to a disabled-by-default policy", async () => {
    const source = {
      basis: "mime" as const,
      rawKey: "synthetic",
      messageId: "mail_synthetic",
      rawSha256: "a".repeat(64),
      manifestKey: "synthetic",
      extractionUpdatedAt: 1,
      receivedAt: null,
      metadata: {
        subject: "Synthetic",
        from: "sender@example.invalid",
        to: "receiver@example.invalid",
        hasAttachments: false,
      },
      metadataJson: "{}",
      bodyJsonKey: "synthetic",
      bodyTextKey: null,
      bodyHtmlKey: null,
      envelope: null,
    };
    const runtime = routingRuntime(env);
    expect(await runtime.resolveFallback!(source, {} as never)).toMatchObject({
      outcome: "unknown",
      evidenceCode: "policy_not_configured",
    });
    expect(
      await runtime.gateNotification!(
        source,
        { outcome: "notify", category: null, urgent: false, evidenceCode: "synthetic" },
        "operation",
      ),
    ).toEqual({ outcome: "hold", evidenceCode: "source_changed" });
  });
  it("exposes explicit owner-only mode in activation and status without a placeholder receiver", async () => {
    await storeRuleSet({
      revision: 1,
      generation: 1,
      enabled: true,
      routing: {
        configJson: JSON.stringify({
          schemaVersion: 1,
          adoptions: [],
          rules: [],
          fallback: "unresolved",
        }),
        manifests: [],
      },
      destination: null,
    });
    try {
      expect(await (await handleRoutingAdmin(request("activate"), env, operator)).json()).toEqual({
        status: "active",
        mode: "owner_only",
      });
      expect(
        await (await handleRoutingAdmin(request("status", "GET"), env, operator)).json(),
      ).toMatchObject({ mode: "owner_only", control: { accepting: 1 } });
    } finally {
      await clearRoutingConfiguration();
      await env.MAIL_CATALOG.prepare("DELETE FROM routing_dispatch_control").run();
    }
  });
});
