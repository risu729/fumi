import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { extractLinkCandidates } from "../src/link-extraction.ts";
import { LINK_SELECTION_LIMITS, selectLinkDownloads } from "../src/link-selection.ts";
import { resolveRoutingPolicy, type PolicySource } from "../src/routing-policy.ts";
import { clearRoutingConfiguration, storePolicy } from "./routing-store.ts";

// The offline prototype of issue 520 (docs/anthropic-federation.md): both Claude calls
// through a fake of Cloudflare's `federated_credentials` binding for Anthropic. Production
// has no such binding, and nothing here contacts a network.
const now = Date.parse("2026-12-23T00:00:00Z");
const PLACEHOLDER = "binding";
const TOKEN = "synthetic-federated-token";
const BODY = "Synthetic request for action, reference 7F3Q.";
const LINK = "https://files.example.com/receipts/r-1.pdf";
const CODES = [
  "anthropic_exchange_denied",
  "anthropic_config_invalid",
  "anthropic_scope_not_allowed",
  "anthropic_unavailable",
];
const modelEnv = { ...env, ROUTING_ANTHROPIC_API_KEY: PLACEHOLDER };

/**
 * What Cloudflare documents of the binding (read 2026-12-23): it takes HTTPS requests to
 * api.anthropic.com only, removes the caller's credential headers and adds its own bearer
 * token. A refusal is thrown as an Error whose message starts with a code; an answer of
 * the API, an error too, is a Response. `answer` stands in for the API.
 */
function fakeBinding(answer: (request: Request) => Response | Promise<Response>) {
  const sent: { url: string; headers: Headers; body: string }[] = [];
  const binding = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== "https://api.anthropic.com" || url.username || url.password)
      throw new Error("anthropic_host_not_allowed: synthetic");
    if (/^\/v1\/(?:oauth|organizations)(?:\/|$)/u.test(url.pathname))
      throw new Error("anthropic_path_not_allowed: synthetic");
    const headers = new Headers(request.headers);
    headers.delete("x-api-key");
    headers.set("authorization", `Bearer ${TOKEN}`);
    const body = await request.text();
    sent.push({ url: request.url, headers, body });
    return answer(
      new Request(request.url, { method: "POST", headers, body, signal: request.signal }),
    );
  });
  return { fetch: binding, sent };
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

const classify = (source: PolicySource, send: typeof fetch, settings = modelEnv) =>
  resolveRoutingPolicy(settings, source, { fetch: send, now: () => now });
const selectLinks = (send: typeof fetch, settings = modelEnv) =>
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

describe("Claude calls through a federated credential binding (offline prototype)", () => {
  it("classifies with the same request as with a key, but for the credential", async () => {
    await configure();
    const source = await original();
    const binding = fakeBinding(() => reply(decision));
    const federated = await classify(source, binding.fetch);
    expect(federated).toMatchObject({ outcome: "notify", evidenceCode: "model_action_required" });

    await env.MAIL_CATALOG.prepare("DELETE FROM sms_routing_classifications").run();
    const direct = vi.fn<typeof fetch>(async () => reply(decision));
    expect(
      await classify(source, direct, { ...modelEnv, ROUTING_ANTHROPIC_API_KEY: "key" }),
    ).toEqual(federated);
    const [url, init] = direct.mock.calls[0]!;
    const [sent] = binding.sent;
    expect(binding.sent).toHaveLength(1);
    expect({ url: sent!.url, body: sent!.body }).toEqual({ url, body: init!.body });
    expect(sent!.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(sent!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(sent!.headers.has("x-api-key")).toBe(false);
  });

  it("selects links with the same choice and no key", async () => {
    await configure();
    const binding = fakeBinding(() => reply({ indexes: [0], expiresAt: null }));
    expect(await selectLinks(binding.fetch)).toMatchObject({
      ok: true,
      selected: [{ index: 0, url: LINK }],
    });
    expect(binding.sent).toHaveLength(1);
    expect(binding.sent[0]!.headers.has("x-api-key")).toBe(false);
  });

  it.each(CODES)("holds after one call when the binding refuses with %s", async (code) => {
    await configure();
    const source = await original();
    const refused = () =>
      fakeBinding(() => {
        throw new Error(`${code}: synthetic detail`);
      });
    const forRouting = refused();
    expect(await classify(source, forRouting.fetch)).toMatchObject({
      outcome: "unknown",
      evidenceCode: "model_invalid_or_unavailable",
    });
    // A refused call never reaches Claude, but stays spent in the day's budget.
    expect(await calls()).toBe(1);
    const row = await env.MAIL_CATALOG.prepare("SELECT * FROM sms_routing_classifications").first();
    expect(row).toMatchObject({ state: "held", failure_code: "model_invalid_or_unavailable" });
    expect(JSON.stringify(row)).not.toContain(code);
    // Within the wait after a failure, the same original asks nothing.
    expect(await classify(source, forRouting.fetch)).toMatchObject({
      evidenceCode: "model_attempt_held",
    });
    expect(forRouting.fetch).toHaveBeenCalledTimes(1);

    const forLinks = refused();
    expect(await selectLinks(forLinks.fetch)).toEqual({
      ok: false,
      code: "model_invalid_or_unavailable",
    });
    expect(forLinks.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([302, 400, 401, 429, 529])("holds when Claude answers %i", async (status) => {
    await configure();
    const answer = () =>
      new Response("synthetic error", {
        status,
        headers: status === 302 ? { Location: "https://other.example.invalid/" } : {},
      });
    const binding = fakeBinding(answer);
    expect(await classify(await original(), binding.fetch)).toMatchObject({
      outcome: "unknown",
      evidenceCode: "model_http_error",
    });
    expect(await selectLinks(binding.fetch)).toEqual({ ok: false, code: "model_http_error" });
    expect(binding.fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps the deadlines when the binding obeys the request's signal", async () => {
    await configure();
    const source = await original();
    const never = fakeBinding(
      (request) =>
        new Promise((_, reject) => {
          const abort = () => reject(new Error("aborted"));
          if (request.signal.aborted) abort();
          else request.signal.addEventListener("abort", abort, { once: true });
        }),
    );
    // The classifier's 20 s deadline, already passed.
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    expect(await classify(source, never.fetch)).toMatchObject({
      outcome: "unknown",
      evidenceCode: "model_invalid_or_unavailable",
    });
    expect(deadline).toHaveBeenCalledWith(20_000);

    vi.useFakeTimers();
    const pending = selectLinks(never.fetch);
    await vi.waitFor(() => expect(never.sent).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(LINK_SELECTION_LIMITS.timeoutMs + 1);
    expect(await pending).toEqual({ ok: false, code: "model_timeout" });
  });

  it("asks the binding nothing beyond the budget, the switches or without a credential", async () => {
    const binding = fakeBinding(() => reply(decision));
    await configure({ maxCallsPerDay: 1, linkSelection: { enabled: false } });
    await classify(await original(), binding.fetch);
    expect(await classify(await original(), binding.fetch)).toMatchObject({
      evidenceCode: "model_budget_exhausted",
    });
    expect(await selectLinks(binding.fetch)).toEqual({ ok: false, code: "selection_disabled" });

    await configure({ enabled: false });
    expect(await classify(await original(), binding.fetch)).toMatchObject({
      evidenceCode: "policy_disabled",
    });
    // Both calls ask for the key first, so a binding alone does not turn them on.
    await configure();
    const keyless = { ...modelEnv, ROUTING_ANTHROPIC_API_KEY: "" };
    expect(await classify(await original(), binding.fetch, keyless)).toMatchObject({
      evidenceCode: "model_not_configured",
    });
    expect(await selectLinks(binding.fetch, keyless)).toEqual({
      ok: false,
      code: "model_not_configured",
    });
    expect(binding.fetch).toHaveBeenCalledTimes(1);
  });
});
