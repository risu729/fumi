import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { anthropicFederation } from "../anthropic-federation-options.ts";
import { handleClaudeCredentialCheck } from "../src/claude-credential-check.ts";
import type { ClaudeBinding } from "../src/claude-credential.ts";
import { extractLinkCandidates } from "../src/link-extraction.ts";
import { LINK_SELECTION_LIMITS, selectLinkDownloads } from "../src/link-selection.ts";
import type { MailPrincipal } from "../src/principal.ts";
import { resolveRoutingPolicy, type PolicySource } from "../src/routing-policy.ts";
import { clearRoutingConfiguration, storePolicy } from "./routing-store.ts";

// Both Claude calls through a fake of Cloudflare's `federated_credentials` binding for
// Anthropic (docs/anthropic-federation.md). Nothing here contacts a network.
const now = Date.parse("2026-12-23T00:00:00Z");
const TOKEN = "synthetic-federated-token";
const BODY = "Synthetic request for action, reference 7F3Q.";
const LINK = "https://files.example.com/receipts/r-1.pdf";
const REFUSED = [
  "anthropic_exchange_denied",
  "anthropic_config_invalid",
  "anthropic_scope_not_allowed",
  "anthropic_path_not_allowed",
  "anthropic_host_not_allowed",
  "anthropic_unavailable",
  "authorization_error",
];
/** Real mail uses the binding; the key is still stored, and must not be used. */
const withBinding = (binding: ClaudeBinding) => ({
  ...env,
  ROUTING_ANTHROPIC_API_KEY: "synthetic-key",
  CLAUDE: binding,
  CLAUDE_CREDENTIAL: "binding" as const,
});
const withKey = { ...env, ROUTING_ANTHROPIC_API_KEY: "synthetic-key" };

/**
 * What Cloudflare documents of the binding (read 2026-12-23): it takes HTTPS requests to
 * api.anthropic.com only, removes the caller's credential headers and adds its own bearer
 * token. A refusal is thrown as an Error whose message starts with a code; an answer of
 * the API, an error too, is a Response. `answer` stands in for the API. Like a workerd
 * binding, it is callable only as its own method.
 */
function fakeBinding(answer: (request: Request) => Response | Promise<Response>) {
  const sent: { url: string; headers: Headers; body: string }[] = [];
  const send = vi.fn<typeof fetch>(async (input, init) => {
    // An adoption must keep this: the binding is not known to refuse redirects as a 3xx.
    expect(init?.redirect).toBe("manual");
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== "https://api.anthropic.com" || url.username || url.password)
      throw new Error("anthropic_host_not_allowed: synthetic");
    if (/^\/v1\/(?:oauth|organizations)(?:\/|$)/u.test(url.pathname))
      throw new Error("anthropic_path_not_allowed: synthetic");
    const headers = new Headers(request.headers);
    // The key never goes along, although the binding would remove it.
    expect(headers.has("x-api-key")).toBe(false);
    headers.set("authorization", `Bearer ${TOKEN}`);
    const body = await request.text();
    sent.push({ url: request.url, headers, body });
    return answer(
      new Request(request.url, { method: "POST", headers, body, signal: request.signal }),
    );
  });
  const binding = {
    async fetch(this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      if (this !== binding) throw new TypeError("Illegal invocation");
      return send(input, init);
    },
  };
  return { binding, calls: send, sent };
}

const reply = (value: unknown) =>
  Response.json({
    stop_reason: "end_turn",
    content: [{ type: "text", text: JSON.stringify(value) }],
  });
const decision = {
  outcome: "review",
  category: "action",
  urgent: false,
  confidence: 0.99,
  reasonCode: "action_required",
};

async function configure(override: Record<string, unknown> = {}) {
  await storePolicy({
    schemaVersion: 1,
    enabled: true,
    provider: "anthropic",
    model: "claude-synthetic-test",
    instructions: "Synthetic test policy.",
    maxCallsPerDay: 10,
    minimumConfidence: 0.9,
    allowModelIgnore: false,
    linkSelection: { enabled: true },
    ...override,
  });
}

/** A stored SMS: the classifier's request for mail differs only in its text. */
async function original(): Promise<PolicySource> {
  const uuid = crypto.randomUUID();
  const rawKey = `sms/2026-12-23/${uuid}/raw.json`;
  await env.MAIL_CATALOG.prepare(`INSERT INTO sms_messages (sms_id, device_id, envelope_id, message_id, sender, recipient, sim_number, line_number, body, device_received_at, received_at, raw_key, raw_sha256)
    VALUES (?, 'synthetic-device', ?, 'synthetic-message', '+81000000009', NULL, 1, '+817000000001', ?, '2026-12-23T09:00:00.000+09:00', '2026-12-23T00:00:00.000Z', ?, ?)`)
    .bind(`sms_${uuid}`, `env-${uuid}`, BODY, rawKey, "b".repeat(64))
    .run();
  return {
    rawKey,
    rawSha256: "b".repeat(64),
    manifestKey: "sms-v1",
    extractionUpdatedAt: 0,
    metadata: { subject: "", from: "+81000000009", to: "+817000000001", hasAttachments: false },
    bodyTextKey: null,
    bodyHtmlKey: null,
    receivedAt: "2026-12-23T00:00:00.000Z",
    sms: { text: BODY },
  };
}

const noFetch: typeof fetch = async () => {
  throw new Error("Sent without the binding");
};
const classify = (source: PolicySource, binding: ClaudeBinding, at = now) =>
  resolveRoutingPolicy(withBinding(binding), source, { fetch: noFetch, now: () => at });
const selectLinks = (binding: ClaudeBinding) => selectWith(withBinding(binding), noFetch);
const selectWith = (settings: Parameters<typeof selectLinkDownloads>[0], send: typeof fetch) =>
  selectLinkDownloads(
    settings,
    {
      subject: "Synthetic receipt",
      text: `${BODY} ${LINK}`,
      extraction: extractLinkCandidates({ text: `${BODY} ${LINK}`, html: null }),
      receivedAt: null,
    },
    { fetch: send, now: () => now },
  );
const calls = async () =>
  (await env.MAIL_CATALOG.prepare("SELECT calls FROM routing_model_budget").first<number>(
    "calls",
  )) ?? 0;

let logged: unknown[][];
beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await clearRoutingConfiguration();
  await env.MAIL_CATALOG.batch(
    ["sms_routing_classifications", "routing_model_budget", "sms_messages"].map((table) =>
      env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`),
    ),
  );
  logged = [];
  for (const level of ["debug", "info", "log", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...line) => void logged.push(line));
});
afterEach(() => {
  // Neither call logs anything, so no token, content or refusal can reach the logs.
  expect(logged).toEqual([]);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Claude calls through a federated credential binding", () => {
  it("classifies with the same request as with a key, but for the credential", async () => {
    await configure();
    const source = await original();
    const fake = fakeBinding(() => reply(decision));
    const federated = await classify(source, fake.binding);
    expect(federated).toMatchObject({ outcome: "notify", evidenceCode: "model_action_required" });

    await env.MAIL_CATALOG.prepare("DELETE FROM sms_routing_classifications").run();
    const direct = vi.fn<typeof fetch>(async () => reply(decision));
    expect(await resolveRoutingPolicy(withKey, source, { fetch: direct, now: () => now })).toEqual(
      federated,
    );
    const request = new Request(...direct.mock.calls[0]!);
    expect(request.headers.get("x-api-key")).toBe("synthetic-key");
    expect(fake.sent).toHaveLength(1);
    const [sent] = fake.sent;
    expect({ url: sent!.url, body: sent!.body }).toEqual({
      url: request.url,
      body: await request.text(),
    });
    for (const headers of [sent!.headers, request.headers])
      expect(headers.get("anthropic-version")).toBe("2023-06-01");
    expect(sent!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("selects links with the same request as with a key, but for the credential", async () => {
    await configure();
    const choice = () => reply({ indexes: [0], expiresAt: null });
    const fake = fakeBinding(choice);
    const federated = await selectLinks(fake.binding);
    expect(federated).toMatchObject({ ok: true, selected: [{ index: 0, url: LINK }] });
    const direct = vi.fn<typeof fetch>(async () => choice());
    expect(await selectWith(withKey, direct)).toEqual(federated);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.body).toBe(direct.mock.calls[0]![1]!.body);
  });

  it("uses the key while the configuration says so, though the binding is there", async () => {
    await configure();
    const fake = fakeBinding(() => reply(decision));
    const direct = vi.fn<typeof fetch>(async () => reply(decision));
    const settings = { ...withBinding(fake.binding), CLAUDE_CREDENTIAL: "key" as const };
    await resolveRoutingPolicy(settings, await original(), { fetch: direct, now: () => now });
    expect(direct).toHaveBeenCalledOnce();
    expect(fake.calls).not.toHaveBeenCalled();
  });

  it.each(REFUSED)("holds a message refused with %s, and asks again later", async (code) => {
    await configure();
    // Received long ago: the hour is counted from the first refusal.
    const source = { ...(await original()), receivedAt: "2026-12-01T00:00:00.000Z" };
    const refused = fakeBinding(() => {
      throw new Error(`${code}: synthetic detail`);
    });
    // Longer than the three attempts a message has when Claude itself was asked. An hour
    // after the first refusal the message is notified as one the classifier could not judge.
    for (let attempt = 0; attempt < 5; attempt++) {
      // oxlint-disable-next-line no-await-in-loop -- Each attempt follows the wait after the last.
      expect(await classify(source, refused.binding, now + attempt * 900_001)).toMatchObject(
        attempt < 4
          ? { outcome: "unknown", evidenceCode: `model_${code}` }
          : { outcome: "notify", evidenceCode: "classification_failed" },
      );
    }
    expect(refused.calls).toHaveBeenCalledTimes(5);
    // Claude was never asked, so the day's budget is untouched.
    expect(await calls()).toBe(0);
    const row = await env.MAIL_CATALOG.prepare("SELECT * FROM sms_routing_classifications").first();
    expect(row).toMatchObject({ state: "held", failure_code: `model_${code}`, attempts: 0 });
    expect(JSON.stringify(row)).not.toContain("synthetic detail");
    // Within the wait after a failure nothing is asked; the failure still stands.
    expect(await classify(source, refused.binding, now + 4 * 900_001 + 1)).toMatchObject({
      evidenceCode: "classification_failed",
    });
    expect(refused.calls).toHaveBeenCalledTimes(5);
    // Once the rule is right, the message is classified.
    const fixed = fakeBinding(() => reply(decision));
    expect(await classify(source, fixed.binding, now + 5 * 900_001)).toMatchObject({
      outcome: "notify",
    });
    expect(await calls()).toBe(1);

    const forLinks = fakeBinding(() => {
      throw new Error(code);
    });
    expect(await selectLinks(forLinks.binding)).toEqual({ ok: false, code: `model_${code}` });
    expect(forLinks.calls).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Internal error (reference: synthetic)", "model_credential_internal_error"],
    ["anthropic_new_code: synthetic", "model_invalid_or_unavailable"],
    ["Network connection lost.", "model_invalid_or_unavailable"],
  ])(
    "spends the attempt when it cannot tell whether Claude was asked: %s",
    async (message, code) => {
      await configure();
      const fake = fakeBinding(() => {
        throw new Error(message);
      });
      expect(await classify(await original(), fake.binding)).toMatchObject({ evidenceCode: code });
      expect(await calls()).toBe(1);
      const row = await env.MAIL_CATALOG.prepare(
        "SELECT attempts,failure_code FROM sms_routing_classifications",
      ).first();
      expect(row).toEqual({ attempts: 1, failure_code: code });
      expect(await selectLinks(fake.binding)).toEqual({ ok: false, code });
    },
  );

  it.each([302, 400, 401, 429, 529])("holds when Claude answers %i", async (status) => {
    await configure();
    const fake = fakeBinding(
      () =>
        new Response("synthetic error", {
          status,
          headers: status === 302 ? { Location: "https://other.example.invalid/" } : {},
        }),
    );
    expect(await classify(await original(), fake.binding)).toMatchObject({
      outcome: "unknown",
      evidenceCode: "model_http_error",
    });
    expect(await selectLinks(fake.binding)).toEqual({ ok: false, code: "model_http_error" });
    expect(fake.calls).toHaveBeenCalledTimes(2);
  });

  it("keeps the deadlines when the binding ignores the request's signal", async () => {
    await configure();
    const source = await original();
    let requested = Promise.withResolvers<void>();
    const never = fakeBinding(
      () =>
        new Promise(() => {
          requested.resolve();
        }),
    );
    // The classifier's 20 s deadline, already passed.
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    expect(await classify(source, never.binding)).toMatchObject({
      outcome: "unknown",
      evidenceCode: "model_invalid_or_unavailable",
    });
    expect(deadline).toHaveBeenCalledWith(20_000);

    vi.useFakeTimers();
    requested = Promise.withResolvers<void>();
    const pending = selectLinks(never.binding);
    // The policy lookup comes first and the fake clock cannot drive it, so wait
    // for this request itself: the deadline's timer exists only by then.
    await requested.promise;
    await vi.advanceTimersByTimeAsync(LINK_SELECTION_LIMITS.timeoutMs + 1);
    expect(await pending).toEqual({ ok: false, code: "model_timeout" });
  });

  it("asks the binding nothing beyond the budget, the switches or without a credential", async () => {
    const { binding, calls: asked } = fakeBinding(() => reply(decision));
    await configure({ maxCallsPerDay: 1, linkSelection: { enabled: false } });
    await classify(await original(), binding);
    expect(await classify(await original(), binding)).toMatchObject({
      evidenceCode: "model_budget_exhausted",
    });
    expect(await selectLinks(binding)).toEqual({ ok: false, code: "selection_disabled" });

    await configure({ enabled: false });
    expect(await classify(await original(), binding)).toMatchObject({
      evidenceCode: "policy_disabled",
    });
    expect(asked).toHaveBeenCalledTimes(1);
    // Without the binding, or with another name, the stored key is not used in its place.
    await configure();
    for (const name of ["binding", "bindings", ""]) {
      const missing = { ...withKey, CLAUDE_CREDENTIAL: name };
      expect(
        // oxlint-disable-next-line no-await-in-loop -- One case after the other.
        await resolveRoutingPolicy(missing, await original(), { fetch: noFetch, now: () => now }),
      ).toMatchObject({ evidenceCode: "model_not_configured" });
      // oxlint-disable-next-line no-await-in-loop -- One case after the other.
      expect(await selectWith(missing, noFetch)).toEqual({
        ok: false,
        code: "model_not_configured",
      });
    }
  });
});

describe("the administrator's check of the binding", () => {
  const owner: MailPrincipal = { id: "user:owner", scopes: ["mail:routing"], fromAddresses: [] };
  const check = async (settings: object, principal = owner, method = "POST", body?: string) => {
    const response = await handleClaudeCredentialCheck(
      new Request("https://mail.example.invalid/api/admin/claude-credential/check", {
        method,
        ...(body === undefined ? {} : { body }),
      }),
      settings as Env,
      principal,
    );
    return [response.status, await response.json()] as const;
  };

  it("sends synthetic requests through the binding while real mail uses the key", async () => {
    const fake = fakeBinding((request) => {
      if (request.url.includes("/v1/models")) return Response.json({ data: [] });
      return request.headers.get("content-length") === "0"
        ? reply({})
        : reply({ indexes: [0], expiresAt: null });
    });
    const settings = { ...withBinding(fake.binding), CLAUDE_CREDENTIAL: "key" };
    // As a browser's POST without a body arrives: with an empty stream.
    const [status, body] = await check(settings, owner, "POST", "");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      credential: "key",
      models: { status: 200 },
      selection: { selected: 1 },
    });
    expect(fake.sent.map(({ url }) => new URL(url).pathname)).toEqual([
      "/v1/models",
      "/v1/messages",
      "/v1/messages",
    ]);
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(await calls()).toBe(0);
  });

  it("reports the binding's refusal by its code, and that a deadline ends the wait", async () => {
    const denied = fakeBinding(() => {
      throw new Error("anthropic_exchange_denied: synthetic detail");
    });
    const [, refused] = await check(withBinding(denied.binding));
    expect(refused).toMatchObject({
      credential: "binding",
      models: { code: "model_anthropic_exchange_denied" },
      selection: { code: "model_anthropic_exchange_denied" },
    });
    expect(JSON.stringify(refused)).not.toContain("synthetic detail");
    const slow = fakeBinding((request) =>
      request.url.includes("/v1/models")
        ? Response.json({})
        : new Promise((resolve) => {
            setTimeout(() => resolve(reply({ indexes: [], expiresAt: null })), 200);
          }),
    );
    expect((await check(withBinding(slow.binding)))[1]).toMatchObject({
      deadline: { code: "timeout" },
    });
  });

  it("needs the binding, the routing scope and POST", async () => {
    expect(await check(withKey)).toEqual([409, { error: { code: "binding_not_configured" } }]);
    const { binding, calls: asked } = fakeBinding(() => reply({}));
    expect(await check(withBinding(binding), { ...owner, scopes: ["mail:read"] })).toEqual([
      403,
      { error: { code: "forbidden" } },
    ]);
    expect((await check(withBinding(binding), owner, "GET"))[0]).toBe(405);
    expect((await check(withBinding(binding), owner, "POST", "{}"))[0]).toBe(400);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("the binding's build configuration", () => {
  const ids = {
    organizationId: "00000000-0000-0000-0000-000000000000",
    federationRuleId: "fdrl_01example",
    workspaceId: "wrkspc_01example",
  };
  it("adds no binding when the variable is absent or empty", () => {
    expect([anthropicFederation(undefined), anthropicFederation("")]).toEqual([null, null]);
  });
  it("takes exactly the three identifiers", () => {
    expect(anthropicFederation(JSON.stringify(ids))).toEqual(ids);
  });
  it.each([
    "{",
    "null",
    "[]",
    JSON.stringify({ ...ids, workspaceId: undefined }),
    JSON.stringify({ ...ids, organizationId: "org" }),
    JSON.stringify({ ...ids, federationRuleId: "fdrl_" }),
    JSON.stringify({ ...ids, workspaceId: "wrkspc_01 example" }),
    JSON.stringify({ ...ids, other: "x" }),
  ])("rejects %s", (value) => {
    expect(() => anthropicFederation(value)).toThrow("Invalid Anthropic federation configuration");
  });
});
