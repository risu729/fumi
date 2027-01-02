import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { app, origin, unknownPath } from "../src/http/http.ts";
import {
  accessJwt,
  allowMethods,
  apiSecurityHeaders,
  requireScope,
  REST,
} from "../src/shared/http.ts";

// How fumi's HTTP routes are written (AGENTS.md, "Use adopted libraries first"): Hono matches
// the paths, and the shared checks of src/shared/http.ts stand before the handlers.

const SHARED = "src/shared/http.ts";
const sources = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>(["../src/**/*.ts", "!../src/**/*.d.ts", "../web/**/*.{ts,tsx}"], {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  ).map(([path, text]) => [path.slice("../".length), text]),
);

/** `new URL(request.url)`, and the same of `req`, `c.req` or `c.req.raw`. */
const REQUEST_URL = String.raw`new URL\(\s*(?:\w+\.)*(?:request|req|raw)\.url\s*\)`;

/** Whether the code reads the path of a request's URL, which is the router's to match. */
function readsRequestPath(text: string): boolean {
  if (new RegExp(String.raw`${REQUEST_URL}\s*\.pathname`).test(text)) return true;
  if (new RegExp(String.raw`\{[^{}]*\bpathname\b[^{}]*\}\s*=\s*${REQUEST_URL}`).test(text))
    return true;
  return [
    ...text.matchAll(new RegExp(String.raw`\b(\w+)(?:\s*:\s*URL)?\s*=\s*${REQUEST_URL}`, "g")),
  ].some(([, name]) => new RegExp(String.raw`\b${name}\.pathname\b`).test(text));
}

const filesWhere = (matches: (text: string) => boolean) =>
  Object.keys(sources).filter((path) => matches(sources[path]!));

/** The three routes whose credential is their own: a single-use token, or the phone's
 * signature. What a fourth one needs: docs/agent-mail.md#paths-without-access. */
const WITHOUT_JWT = [
  /^\/api\/uploads\/:id\{att_[^/]+\}$/,
  /^\/api\/downloads\/:id\{dl_[^/]+\}$/,
  /^\/api\/sms\/ingest$/,
];

/**
 * The routes that answer without the Access JWT, and those that take only some methods: a
 * guard on one method says nothing about another.
 */
function unguarded(
  routes: Hono["routes"],
  isGuard = (handler: unknown) => handler === accessJwt,
): string[] {
  // Checks that answer nothing but a refusal, and the 404 of a path that no route matches.
  const harmless: unknown[] = [origin, accessJwt, apiSecurityHeaders, unknownPath];
  const guards = [...routes.entries()].filter(([, { handler }]) => isGuard(handler));
  return routes
    .filter(({ path, method, handler }, index) => {
      if (method !== "ALL") return true;
      if (
        isGuard(handler) ||
        harmless.includes(handler) ||
        WITHOUT_JWT.some((route) => route.test(path))
      )
        return false;
      return !guards.some(
        ([at, guard]) =>
          at < index &&
          (path === guard.path ||
            (guard.path.endsWith(REST) && path.startsWith(guard.path.slice(0, -REST.length)))),
      );
    })
    .map(({ method, path }) => `${method} ${path}`);
}

/** The routes whose scopes `unscoped` checks. The MCP endpoint checks those of each tool
 * (test/mcp-scopes.test.ts), and the web client those of each read. */
const SCOPED = ["/api/admin/", "/api/mail/"];

/** Whether a route can match a path of SCOPED, by what stands before its first parameter. The
 * web client's "/*" cannot: what no route of the API matches is a 404 before it. */
function reachesScoped(path: string): boolean {
  const fixed = path.slice(0, path.search(/[:*]|$/));
  return (
    path !== "/*" && SCOPED.some((prefix) => fixed.startsWith(prefix) || prefix.startsWith(fixed))
  );
}

/** The routes of SCOPED that something answers, or looks at, before `requireScope`. */
const unscoped = (routes: Hono["routes"]) =>
  unguarded(
    routes.filter(({ path }) => reachesScoped(path)),
    (handler) => typeof handler === "function" && "policy" in handler,
  );

describe("HTTP routes (#766)", () => {
  it("finds code that reads a request's path", () => {
    for (const text of [
      "if (new URL(request.url).pathname !== path) return;",
      "const { host, pathname } = new URL(c.req.url);",
      "const url: URL = new URL(request.url);\nif (url.pathname === path) return;",
      "const url = new URL(c.req.raw.url);\nconst match = route.exec(url.pathname);",
    ])
      expect(readsRequestPath(text), text).toBe(true);
    for (const text of [
      "if (new URL(request.url).search) return;",
      "const segment = new URL(link.url).pathname;",
      "const url = new URL(request.url);\nconst at = other.pathname;",
    ])
      expect(readsRequestPath(text), text).toBe(false);
  });

  it("leaves the matching of a request's path to Hono", () => {
    expect(filesWhere(readsRequestPath)).toEqual([SHARED]);
  });

  it("has one definition of each shared check", () => {
    const defines =
      /\b(?:const|function)\s+(?:allowMethods|requireScope|noQueryParams|emptyBody)\b/;
    expect(filesWhere((text) => defines.test(text))).toEqual([SHARED]);
  });

  it("finds a route without the sign-in", () => {
    const answer = () => new Response("open");
    const routes = (add: (added: Hono) => unknown) => {
      const added = new Hono();
      add(added);
      return unguarded(added.routes);
    };
    expect(routes((added) => added.all("/api/x", origin, accessJwt, answer))).toEqual([]);
    expect(
      routes((added) => added.use(`/api/x/${REST}`, origin, accessJwt).all("/api/x/:id", answer)),
    ).toEqual([]);
    for (const add of [
      (added) => added.all("/api/x", answer),
      (added) => added.all("/api/x", answer, accessJwt),
      (added) => added.all("/api/*", answer),
      (added) => added.all("/api/uploads/list", answer),
      (added) => added.get("/api/x", origin, accessJwt).post("/api/x", answer),
      (added) => added.use(`/api/x/${REST}`, accessJwt).all("/api/xy", answer),
      (added) => added.all("/api/x/:id", answer).use(`/api/x/${REST}`, accessJwt),
    ] satisfies ((added: Hono) => unknown)[])
      expect(routes(add), String(add)).not.toEqual([]);
  });

  it("puts every route behind the Access JWT, but for the three named here", () => {
    expect(unguarded(app.routes as Hono["routes"])).toEqual([]);
    for (const route of WITHOUT_JWT)
      expect(
        app.routes.some(({ path }) => route.test(path)),
        String(route),
      ).toBe(true);
  });

  it("finds a route without a scope check", () => {
    const answer = () => new Response("open");
    const scope = requireScope({ all: ["mail:read"] });
    const routes = (add: (added: Hono) => unknown) => {
      const added = new Hono();
      // Mounted, as the routes of src/http/ are.
      add(added);
      return unscoped(new Hono().route("/", added).routes);
    };
    for (const add of [
      (added) => added.all("/api/mail/:id", origin, accessJwt, scope, answer),
      (added) => added.use(`/api/mail/${REST}`, accessJwt, scope).all("/api/mail/:id", answer),
      (added) => added.all("/api/other", accessJwt, answer),
    ] satisfies ((added: Hono) => unknown)[])
      expect(routes(add), String(add)).toEqual([]);
    for (const add of [
      (added) => added.all("/api/mail/:id", accessJwt, answer),
      (added) => added.all("/api/mail/:id", accessJwt, answer, scope),
      (added) => added.all("/api/mail/:id", accessJwt, allowMethods("GET"), scope, answer),
      (added) => added.use(`/api/mail/x/${REST}`, scope).all("/api/mail/:id", answer),
      (added) => added.all("/api/admin/x", accessJwt, answer),
      (added) => added.all("/api/:area/x", accessJwt, answer),
      (added) => added.all("/api/*", accessJwt, answer),
      (added) => added.all("/api/mail", accessJwt, answer),
    ] satisfies ((added: Hono) => unknown)[])
      expect(routes(add), String(add)).not.toEqual([]);
  });

  it("checks the scopes of every operator and download route first (#789)", () => {
    expect(unscoped(app.routes as Hono["routes"])).toEqual([]);
    for (const prefix of SCOPED)
      expect(
        app.routes.some(({ path }) => path.startsWith(prefix)),
        prefix,
      ).toBe(true);
  });
});
