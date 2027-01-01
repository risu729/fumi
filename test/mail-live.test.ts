import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { handleHttp } from "../src/http/http.ts";
import { MAIL_LIVE_PATH, notifyMailLive } from "../src/mail/mail-live.ts";
import { MAIL_SCOPES, type MailPrincipal } from "../src/shared/principal.ts";
import { dispatchMailTool } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import { webMail } from "../src/web/web-mail.ts";
import { insertMail } from "./synthetic-live-mail.ts";

// The open lists' WebSocket (ADR 0026): who may open one, when it closes, and that a
// change reaches every page without saying what changed.
const origin = "https://mail.example.invalid";
const issuer = "https://synthetic.cloudflareaccess.com";
const settings = {
  ...env,
  API_ORIGIN: origin,
  ACCESS_ISSUER: issuer,
  ACCESS_AUDIENCE: "synthetic-app",
  MAIL_GRANTS: JSON.stringify({
    "user:owner": { scopes: [...MAIL_SCOPES], fromAddresses: [] },
    "user:router": { scopes: ["mail:routing"], fromAddresses: [] },
  }),
} as unknown as Env;

let sign: (sub: string, expires: string) => Promise<string>;
let jwks: { mockRestore(): void };
beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  const keys = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "synthetic-key" };
  jwks = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url) !== `${issuer}/cdn-cgi/access/certs`) throw new Error("Unexpected network");
    return Response.json({ keys: [jwk] });
  });
  sign = (sub, expires) =>
    new SignJWT({ type: "app", sub })
      .setProtectedHeader({ alg: "RS256", kid: "synthetic-key" })
      .setIssuer(issuer)
      .setAudience("synthetic-app")
      .setIssuedAt()
      .setExpirationTime(expires)
      .sign(keys.privateKey);
});
afterAll(() => jwks.mockRestore());

const object = () => env.MAIL_LIVE.getByName("lists");
const opened: WebSocket[] = [];
afterEach(async () => {
  for (const socket of opened.splice(0)) socket.close();
  await vi.waitFor(async () =>
    expect(await runInDurableObject(object(), (_, state) => state.getWebSockets().length)).toBe(0),
  );
});

async function ask(
  headers: Record<string, string> = {},
  options: { sub?: string | null; expires?: string; method?: string; path?: string } = {},
) {
  const { sub = "owner", expires = "5m", method = "GET", path = MAIL_LIVE_PATH } = options;
  return handleHttp(
    new Request(origin + path, {
      method,
      headers: {
        Upgrade: "websocket",
        Origin: origin,
        ...(sub === null ? {} : { "cf-access-jwt-assertion": await sign(sub, expires) }),
        ...headers,
      },
    }),
    settings,
  );
}

/** Opens a page's connection and keeps what it is sent. */
async function page(expires = "5m") {
  const response = await ask({}, { expires });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const heard: unknown[] = [];
  const closed: number[] = [];
  socket.addEventListener("message", (event) => {
    heard.push(event.data);
  });
  socket.addEventListener("close", (event) => {
    closed.push(event.code);
  });
  socket.accept();
  opened.push(socket);
  return { socket, heard, closed };
}

describe("the open lists' WebSocket", () => {
  it.each([
    ["no sign-in", {}, { sub: null }, 401, "authentication_required"],
    ["no grant", {}, { sub: "stranger" }, 403, "grant_required"],
    ["no mail:read", {}, { sub: "router" }, 403, "forbidden"],
    ["another origin", { Origin: "https://evil.example" }, {}, 403, "origin_not_allowed"],
    ["another method", {}, { method: "POST" }, 405, "method_not_allowed"],
    ["no upgrade", { Upgrade: "" }, {}, 426, "websocket_required"],
  ])("refuses a request with %s", async (_, headers, options, status, code) => {
    const response = await ask(headers, options);
    expect([response.status, await response.json()]).toEqual([status, { error: { code } }]);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses a request without an Origin header", async () => {
    const response = await handleHttp(
      new Request(origin + MAIL_LIVE_PATH, {
        headers: { Upgrade: "websocket", "cf-access-jwt-assertion": await sign("owner", "5m") },
      }),
      settings,
    );
    expect([response.status, await response.json()]).toEqual([
      403,
      { error: { code: "origin_not_allowed" } },
    ]);
  });

  it("ignores an expiry the browser sends", async () => {
    const response = await ask({ "x-fumi-expires-at": "9999999999999" }, { expires: "1m" });
    const socket = response.webSocket!;
    socket.accept();
    opened.push(socket);
    const [expiresAt] = await runInDurableObject(object(), (_, state) =>
      state.getWebSockets().map((each) => each.deserializeAttachment().expiresAt as number),
    );
    expect(expiresAt! - Date.now()).toBeLessThanOrEqual(60_000);
  });

  it("tells every open page that something changed, and nothing else", async () => {
    const pages = [await page(), await page()];
    await notifyMailLive(env);
    await vi.waitFor(() =>
      expect(pages.map(({ heard }) => heard)).toEqual([["changed"], ["changed"]]),
    );
  });

  it("keeps a connection while the object is out of memory", async () => {
    const { socket, heard } = await page();
    await evictDurableObject(object());
    socket.send("ping");
    await vi.waitFor(() => expect(heard).toEqual(["pong"]));
    await notifyMailLive(env);
    await vi.waitFor(() => expect(heard).toEqual(["pong", "changed"]));
  });

  it("finishes the close that a page starts", async () => {
    const { socket, closed } = await page();
    socket.close(1000);
    await vi.waitFor(() => expect(closed).toHaveLength(1));
  });

  it("answers a ping, and closes a connection that sends anything else", async () => {
    const { socket, heard, closed } = await page();
    socket.send("ping");
    await vi.waitFor(() => expect(heard).toEqual(["pong"]));
    socket.send("anything else");
    await vi.waitFor(() => expect(closed).toEqual([1008]));
  });

  it("closes a connection when its sign-in ends, and keeps the others", async () => {
    const short = await page("1s");
    const long = await page("5m");
    const alarm = () => runInDurableObject(object(), (_, state) => state.storage.getAlarm());
    const first = await alarm();
    expect(first! - Date.now()).toBeLessThanOrEqual(1_000);
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(first!), 3_000);
    // The alarm may have run by itself already.
    await runDurableObjectAlarm(object());
    await vi.waitFor(() => expect(short.closed).toEqual([4401]));
    expect(long.closed).toEqual([]);
    expect((await alarm())! - Date.now()).toBeGreaterThan(60_000);
  });

  it("sends nothing to a connection whose sign-in ended before the alarm ran", async () => {
    const { heard, closed } = await page();
    await runInDurableObject(object(), (_, state) => {
      for (const socket of state.getWebSockets()) socket.serializeAttachment({ expiresAt: 0 });
    });
    await notifyMailLive(env);
    await vi.waitFor(() => expect(closed).toEqual([4401]));
    expect(heard).toEqual([]);
  });
});

describe("a notice that cannot be sent", () => {
  it.each([
    ["fails", () => Promise.reject(new Error("synthetic secret"))],
    ["never answers", () => new Promise(() => undefined)],
  ])("does not fail the write when the object %s", async (_, changed) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const notified = notifyMailLive({
        MAIL_LIVE: { getByName: () => ({ changed }) } as unknown as Env["MAIL_LIVE"],
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(notified).resolves.toBeUndefined();
      expect(log.mock.calls).toEqual([['{"event":"mail_live","status":"not_notified"}']]);
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });
});

describe("a change of a mail's state", () => {
  const owner: MailPrincipal = { id: "user:owner", scopes: [...MAIL_SCOPES], fromAddresses: [] };
  it("reaches open pages from the web client and from MCP, once per change", async () => {
    await insertMail(env.MAIL_CATALOG, "live-state", { receivedAt: "2026-12-19T03:00:00.000Z" });
    const { heard } = await page();
    const keep = () =>
      dispatchMailTool(
        "set_mail_state",
        { ids: ["mail_live-state"], state: "kept", actor: "synthetic" },
        env as unknown as McpEnvironment,
        owner,
        origin,
      );
    await keep();
    await vi.waitFor(() => expect(heard).toEqual(["changed"]));
    // Already kept: nothing changed.
    await keep();
    const web = webMail(env, owner, "Asia/Tokyo");
    expect(await web.setState("mail_live-state", "done", "kept", null)).toEqual({
      status: "changed",
      state: "done",
    });
    await vi.waitFor(() => expect(heard).toEqual(["changed", "changed"]));
  });
});
