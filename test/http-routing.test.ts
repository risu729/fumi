import { env } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleHttp } from "../src/http/http.ts";
import { MAIL_SCOPES } from "../src/shared/principal.ts";

// The order of the checks in src/http/http.ts is part of the contract: unknown path under the
// API's own paths, then origin, then Access JWT and grant, then the route's own method and
// scope checks. Every path outside the API belongs to the web client (test/web-app.test.ts).
const origin = "https://mail.example.invalid";
const issuer = "https://synthetic.cloudflareaccess.com";
const settings = {
  ...env,
  API_ORIGIN: origin,
  ACCESS_ISSUER: issuer,
  ACCESS_AUDIENCE: "synthetic-app",
  MAIL_GRANTS: JSON.stringify({
    "user:owner": { scopes: [...MAIL_SCOPES], fromAddresses: [] },
    "user:reader": { scopes: ["mail:read"], fromAddresses: [] },
    "user:sender": { scopes: ["mail:send"], fromAddresses: [] },
  }),
} as unknown as Env;

const methods = ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"];
const sha = "a".repeat(64);
const withJwt = [
  "/mcp",
  "/mcp?x=1",
  "/api/mail/",
  "/api/mail/x/raw",
  "/api/mail/a%2Fb/raw",
  `/api/mail/x/conversions/part_0/${sha}`,
  "/api/admin/archive/retry/",
  "/api/admin/archive/retry/x",
  "/api/admin/archive/reextract/",
  "/api/admin/archive/reextract/x",
  "/api/admin/archive/repair",
  "/api/admin/archive/audit",
  "/api/admin/routing/",
  "/api/admin/routing/x",
];
const withoutJwt = [
  "/api/uploads/",
  "/api/uploads/token",
  "/api/uploads/a/b",
  "/api/downloads/",
  "/api/downloads/token",
  "/api/downloads/a/b",
  "/api/sms/ingest",
];
const unknown = [
  "/api",
  "/api/",
  "/mcp/",
  "/mcp/x",
  "/api/mail",
  "/api/uploads",
  "/api/%75ploads/token",
  "/api/downloads",
  "/api/%64ownloads/token",
  "/api/sms",
  "/api/sms/ingest/",
  "/api/sms/ingest/x",
  "/api/admin",
  "/api/admin/archive/retry",
  "/api/admin/archive/reextract",
  "/api/admin/archive/repair/",
  "/api/admin/archive/repair/x",
  "/api/admin/archive/audit/",
  "/api/admin/archive/audit/x",
  "/api/admin/routing",
  "/api/admin/routing-compare",
  "/api/admin/routing-compare/x",
  "/api/admin/link-selection/compare",
  "/api/admin/claude-credential/check",
  "/api/admin/gmail-import",
  "/api/admin/gmail-import/",
  "/api/admin/gmail-import/status",
  "/api/admin/gmail-import/stage",
  "/api/webx",
  "/.well-known/oauth-protected-resource",
];
// Not the API's paths: the web client answers them, after the same origin and JWT checks.
const web = ["/", "/MCP", "/%6Dcp", "/mcp%2F", "//mcp", "/apix", "/api/web/", "/api/web/fn/x"];

const tokens: Record<string, string> = { malformed: "not-a-token" };
let jwks: { mockRestore(): void };
beforeAll(async () => {
  const keys = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(keys.publicKey);
  jwk.kid = "synthetic-key";
  jwks = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url) !== `${issuer}/cdn-cgi/access/certs`) throw new Error("Unexpected network");
    return Response.json({ keys: [jwk] });
  });
  await Promise.all(
    ["owner", "reader", "sender", "stranger"].map(async (sub) => {
      tokens[sub] = await new SignJWT({ type: "app", sub })
        .setProtectedHeader({ alg: "RS256", kid: "synthetic-key" })
        .setIssuer(issuer)
        .setAudience("synthetic-app")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(keys.privateKey);
    }),
  );
});
afterAll(() => jwks.mockRestore());

type Sent = { method?: string; as?: string; origin?: string; host?: string };
async function send(path: string, sent: Sent = {}, environment: Env = settings) {
  const headers = new Headers();
  if (sent.as) headers.set("cf-access-jwt-assertion", tokens[sent.as]!);
  if (sent.origin) headers.set("origin", sent.origin);
  const response = await handleHttp(
    new Request((sent.host ?? origin) + path, { method: sent.method ?? "GET", headers }),
    environment,
  );
  const text = await response.text();
  return {
    status: response.status,
    text,
    allow: response.headers.get("allow"),
    type: response.headers.get("content-type"),
    // The three headers every answer of the HTTP layer carries.
    headers: [
      response.headers.get("cache-control"),
      response.headers.get("x-content-type-options"),
      response.headers.get("referrer-policy"),
    ].join(", "),
  };
}

// Sends every path with every variant and expects fumi's JSON error for each. A HEAD
// answer has the same status and headers and no body.
async function expectError(
  paths: readonly string[],
  variants: readonly Sent[],
  status: number,
  code: string,
  allow: string | null = null,
) {
  const cases = paths.flatMap((path) => variants.map((sent) => ({ path, sent })));
  const answers = await Promise.all(
    cases.map(async ({ path, sent }) => ({ path, sent, ...(await send(path, sent)) })),
  );
  expect(answers).toEqual(
    cases.map(({ path, sent }) => ({
      path,
      sent,
      status,
      text: sent.method === "HEAD" ? "" : JSON.stringify({ error: { code } }),
      allow,
      type: "application/json",
      headers: "no-store, nosniff, no-referrer",
    })),
  );
}
const everyMethod = (sent: Sent = {}) => methods.map((method) => ({ ...sent, method }));

describe("HTTP routing", () => {
  it("answers an unknown API path with 404 before it looks at the origin or the JWT", async () => {
    await expectError(
      unknown,
      [
        ...everyMethod(),
        ...everyMethod({ origin: "https://evil.example" }),
        ...everyMethod({ host: "https://other.example.invalid", as: "owner" }),
      ],
      404,
      "not_found",
    );
    // A missing API origin setting does not change the answer for an unknown path.
    const unset = { ...settings, API_ORIGIN: "" } as unknown as Env;
    expect((await send("/api/mail", {}, unset)).status).toBe(404);
    expect(await send("/api/mail/x/raw", {}, unset)).toMatchObject({
      status: 503,
      text: '{"error":{"code":"api_not_configured"}}',
    });
  });

  it("refuses another host or a foreign Origin header before the JWT check", async () => {
    await expectError(
      [...withJwt, ...withoutJwt, ...web],
      [
        ...everyMethod({ origin: "https://evil.example" }),
        ...everyMethod({ origin: "null" }),
        ...everyMethod({ origin: "https://evil.example", as: "owner" }),
        ...everyMethod({ host: "https://other.example.invalid", as: "owner" }),
        ...everyMethod({ host: "http://mail.example.invalid", as: "owner" }),
      ],
      403,
      "origin_not_allowed",
    );
    // A request without an Origin header, or with the API origin itself, passes this check.
    await expectError(["/mcp"], [{}, { origin }], 401, "authentication_required");
  });

  it("requires a valid Access JWT and a grant before any method or scope check", async () => {
    await expectError(
      [...withJwt, ...web],
      [...everyMethod(), ...everyMethod({ as: "malformed" })],
      401,
      "authentication_required",
    );
    await expectError([...withJwt, ...web], everyMethod({ as: "stranger" }), 403, "grant_required");
  });

  it("reaches the upload, download and SMS handlers without a JWT", async () => {
    // Each handler's own 405 names the method it accepts; the Allow header reaches the caller.
    const upload = "/api/uploads/att_00000000-0000-4000-8000-000000000000";
    await expectError([upload], [{}, { method: "HEAD" }], 405, "method_not_allowed", "PUT");
    // A PUT without the upload's token gets the handler's answer, not a 401.
    await expectError([upload], [{ method: "PUT" }], 404, "upload_not_found");
    const download = "/api/downloads/dl_00000000-0000-4000-8000-000000000000";
    await expectError(
      [download],
      [{ method: "PUT" }, { method: "HEAD" }],
      405,
      "method_not_allowed",
      "GET",
    );
    await expectError([download], [{}], 404, "download_not_found");
    await expectError(["/api/sms/ingest"], [{ method: "POST" }], 503, "sms_not_configured");
    await expectError(["/api/sms/ingest"], [{}], 405, "method_not_allowed", "POST");
  });

  it("applies each route's method and scope checks after authentication", async () => {
    const reader = { as: "reader" };
    await expectError(
      ["/mcp"],
      ["PUT", "PATCH", "OPTIONS", "HEAD"].map((method) => ({ ...reader, method })),
      405,
      "method_not_allowed",
    );
    // GET, POST and DELETE reach the MCP transport, which answers in JSON-RPC.
    expect((await send("/mcp", reader)).text).toContain('"jsonrpc"');
    expect((await send("/mcp", { ...reader, method: "DELETE" })).text).toContain('"jsonrpc"');
    expect((await send("/mcp", { ...reader, method: "POST" })).status).toBe(415);

    await expectError(
      ["/api/mail/x/raw", "/api/mail/"],
      ["POST", "PUT", "DELETE", "OPTIONS", "PATCH", "HEAD"].map((method) => ({
        ...reader,
        method,
      })),
      405,
      "method_not_allowed",
    );
    await expectError(
      [
        "/api/mail/x/raw",
        "/api/mail/x/raw?download=1",
        "/api/mail/x/body",
        "/api/mail/x/text",
        "/api/mail/x/attachments/a",
        `/api/mail/x/conversions/part_0/${sha}`,
        `/api/mail/x/conversions/part_0/${sha}/members/1/${sha}`,
      ],
      [reader],
      404,
      "mail_unavailable",
    );
    // Under /api/mail/ but not one of the resource paths.
    await expectError(
      [
        "/api/mail/",
        "/api/mail/x",
        "/api/mail/x/raw/",
        "/api/mail//raw",
        "/api/mail/x/attachments/",
        // No ID holds an encoded character, and none is read as the character it encodes.
        "/api/mail/a%2Fb/raw",
        "/api/mail/%78/raw",
        "/api/mail/x/r%61w",
        "/api/mail/x/attachments/p%61rt_0",
        `/api/mail/x/conversions/part_0/${sha}/members/9/${sha}`,
      ],
      [reader],
      404,
      "not_found",
    );

    await expectError(
      [
        "/api/admin/archive/retry/x",
        "/api/admin/archive/reextract/x",
        "/api/admin/archive/repair",
        "/api/admin/archive/audit",
        "/api/admin/routing/x",
      ],
      everyMethod(reader),
      403,
      "forbidden",
    );
    // Without mail:read the answer is the same whether or not the mail or the path exists.
    await expectError(
      ["/api/mail/", "/api/mail/x", "/api/mail/x/raw", "/api/mail/x/attachments/a"],
      everyMethod({ as: "sender" }),
      403,
      "forbidden",
    );
    const owner = { as: "owner" };
    await expectError(
      ["/api/admin/archive/repair", "/api/admin/archive/audit"],
      [owner],
      405,
      "method_not_allowed",
    );
    await expectError(
      ["/api/admin/archive/retry/x", "/api/admin/archive/reextract/x", "/api/admin/routing/x"],
      [owner],
      404,
      "not_found",
    );
  });

  it("turns an unexpected failure into 500 without detail", async () => {
    const broken = {
      ...settings,
      MAIL_CATALOG: {
        prepare() {
          throw new Error("synthetic failure detail");
        },
      },
    } as unknown as Env;
    expect(await send("/api/mail/x/raw", { as: "reader" }, broken)).toEqual({
      status: 500,
      text: '{"error":{"code":"internal_error"}}',
      allow: null,
      type: "application/json",
      headers: "no-store, nosniff, no-referrer",
    });
  });
});
