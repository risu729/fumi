import { describe, expect, it } from "vitest";
import { app } from "../src/http/http.ts";
import { accessJwt, REST } from "../src/shared/http.ts";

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
  return [...text.matchAll(new RegExp(String.raw`\b(\w+)\s*=\s*${REQUEST_URL}`, "g"))].some(
    ([, name]) => new RegExp(String.raw`\b${name}\.pathname\b`).test(text),
  );
}

const filesWhere = (matches: (text: string) => boolean) =>
  Object.keys(sources).filter((path) => matches(sources[path]!));

describe("HTTP routes (#766)", () => {
  it("finds code that reads a request's path", () => {
    for (const text of [
      "if (new URL(request.url).pathname !== path) return;",
      "const { host, pathname } = new URL(c.req.url);",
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

  it("puts every route of the API behind the Access JWT, but for the three named here", () => {
    /** The credential of each is its own: a single-use token, or the phone's signature. */
    const withoutJwt = [/^\/api\/uploads\//, /^\/api\/downloads\//, /^\/api\/sms\/ingest$/];
    /** The headers of every answer, and the 404 of a path that no route matches. */
    const everyPath = ["/mcp/*", "/api/*", `/.well-known/${REST}`];
    const guards = [...app.routes.entries()].filter(([, { handler }]) => handler === accessJwt);
    // The guard comes first: only the origin check of its own line stands before it.
    const isGuarded = (path: string, index: number) =>
      guards.some(([at, guard]) =>
        path === guard.path
          ? at <= index + 1
          : guard.path.endsWith(REST) &&
            path.startsWith(guard.path.slice(0, -REST.length)) &&
            at < index,
      );
    const open = app.routes
      .filter(({ path }, index) => !everyPath.includes(path) && !isGuarded(path, index))
      .map(({ path }) => path);
    expect(open.length).toBeGreaterThan(0);
    expect(open.filter((path) => !withoutJwt.some((prefix) => prefix.test(path)))).toEqual([]);
    // The catch-all of the web client is behind it too.
    expect(guards.map(([, { path }]) => path)).toContain("/*");
  });
});
