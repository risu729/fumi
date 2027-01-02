// What every HTTP route of fumi is built from (#766): a Hono app that matches paths as they
// are sent, the checks a route lists before its handler, and the one form of an error.
// src/http/http.ts mounts the routes and says which of them need a sign-in.
import * as v from "valibot";
import { Hono, type Env as HonoEnv, type MiddlewareHandler } from "hono";
import { TrieRouter } from "hono/router/trie-router";
import { apiOrigin, type AuthEnvironment, authenticate, HttpError } from "./auth.ts";
import { isEmptyBody, readStreamBytes } from "./bounded-io.ts";
import { safeErrorSummary } from "./error-summary.ts";
import { MailReadError } from "./mail-read-error.ts";
import { type MailPrincipal, meetsPolicy, type ScopePolicy } from "./principal.ts";

/** What `accessJwt` leaves for the routes behind it. */
export type SignedIn = { Variables: { principal: MailPrincipal } };
/** A route of the API behind `accessJwt`. */
export type Authenticated = { Bindings: Env } & SignedIn;

const HTTP_LIMITS = {
  /** How long the body of a request may take to arrive.
   * Choice: a JSON body of some KB comes with its headers. Uploads have a limit of their own. */
  bodyReadMs: 1_000,
  /** Empty chunks read before a body counts as broken. Choice: a client sends one at most. */
  emptyReads: 8,
} as const;

/**
 * Everything under a prefix: "/x/" and longer, slashes included, but not "/x" (Hono's "/x/*"
 * also matches "/x").
 */
export const REST = ":rest{.*}";

/**
 * An app that answers by itself, rather than being mounted in another. It matches the path
 * as the URL parser gives it, without percent-decoding. Hono decodes a route's parameters,
 * so their patterns leave out "%" and each has one spelling.
 *
 * TrieRouter is named because Hono's default tries RegExpRouter first, which refuses a
 * parameter pattern beside a catch-all, and falls back to TrieRouter on the first request.
 */
export function createApp<E extends HonoEnv>(): Hono<E> {
  const app = new Hono<E>({
    router: new TrieRouter(),
    getPath: (request) => new URL(request.url).pathname,
  });
  app.notFound(() => errorResponse(new HttpError(404, "not_found")));
  app.onError((error) => errorResponse(error));
  return app;
}

function secured(response: Response): Response {
  const result = new Response(response.body, response);
  result.headers.set("Cache-Control", "no-store");
  result.headers.set("X-Content-Type-Options", "nosniff");
  result.headers.set("Referrer-Policy", "no-referrer");
  return result;
}

function errorResponse(error: unknown): Response {
  const [status, code] =
    error instanceof HttpError
      ? [error.status, error.code]
      : error instanceof MailReadError
        ? [404, "mail_unavailable"]
        : [500, "internal_error"];
  if (status >= 500) {
    // An HttpError that wraps a failure says nothing beyond its code: log the failure.
    const failure = error instanceof HttpError ? (error.cause ?? error) : error;
    console.error(
      JSON.stringify({ event: "http_error", status, code, ...safeErrorSummary(failure) }),
    );
  }
  return secured(Response.json({ error: { code } }, { status }));
}

/** The three headers of every API answer, whatever the route set itself. */
export const apiSecurityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  const response = secured(c.res);
  // Assigned over a response, Hono would copy that one's headers back onto the new one.
  c.res = undefined;
  c.res = response;
};

/**
 * A request must target the configured API origin, and an Origin header, when present, must
 * name it. A request without an Origin header passes (ADR 0008), except where a route
 * requires it: the browser applies no same-origin policy to a WebSocket, and the operator's
 * retry is stricter.
 */
export const sameOrigin =
  ({ requireOriginHeader = false } = {}): MiddlewareHandler<{
    Bindings: { API_ORIGIN: string };
  }> =>
  async (c, next) => {
    const origin = apiOrigin(c.env);
    const sent = c.req.header("origin");
    if (
      new URL(c.req.url).origin !== origin ||
      (sent === undefined ? requireOriginHeader : sent !== origin)
    )
      throw new HttpError(403, "origin_not_allowed");
    await next();
  };

/** Verifies the Access JWT and names the principal it has a grant for. */
export const accessJwt: MiddlewareHandler<{ Bindings: AuthEnvironment } & SignedIn> = async (
  c,
  next,
) => {
  c.set("principal", await authenticate(c.req.raw, c.env));
  await next();
};

/**
 * Behind `accessJwt` only: without a principal it fails, and the answer is 500. It carries
 * its policy, by which test/http-architecture.test.ts finds the routes that lack one.
 */
export function requireScope(
  policy: ScopePolicy,
): MiddlewareHandler<SignedIn> & { policy: ScopePolicy } {
  const check: MiddlewareHandler<SignedIn> = async (c, next) => {
    if (!meetsPolicy(c.var.principal, policy)) throw new HttpError(403, "forbidden");
    await next();
  };
  return Object.assign(check, { policy });
}

/**
 * Hono answers 404 when only the method does not match, and hands a HEAD request to a GET
 * route. A route therefore takes every method (`app.all`) and lists this after its sign-in,
 * so that only a signed-in caller learns which methods a path has.
 */
export const allowMethods =
  (...methods: string[]): MiddlewareHandler =>
  async (c, next) => {
    if (!methods.includes(c.req.method)) throw new HttpError(405, "method_not_allowed");
    await next();
  };

export const noQueryParams: MiddlewareHandler = async (c, next) => {
  if (new URL(c.req.url).search) throw new HttpError(400, "invalid_request");
  await next();
};

/** An HTTP POST can expose a stream containing no bytes instead of a null body. */
export const emptyBody: MiddlewareHandler = async (c, next) => {
  if (
    !(await isEmptyBody(c.req.raw, {
      timeoutMs: HTTP_LIMITS.bodyReadMs,
      maxReads: HTTP_LIMITS.emptyReads,
    }))
  )
    throw new HttpError(400, "invalid_request");
  await next();
};

/** The JSON body of a request, of at most `maxBytes` and in the schema's shape, or a 400. */
export async function jsonBody<Body>(
  request: Request,
  schema: v.GenericSchema<unknown, Body>,
  maxBytes: number,
): Promise<Body> {
  const invalid = () => new HttpError(400, "invalid_request");
  const { headers, body } = request;
  if (
    !body ||
    headers.get("content-type")?.split(";")[0]?.trim() !== "application/json" ||
    (headers.get("content-encoding") ?? "identity") !== "identity" ||
    !(Number(headers.get("content-length") ?? 0) <= maxBytes)
  )
    throw invalid();
  let text: string;
  try {
    const bytes = await readStreamBytes(body, {
      maxBytes,
      timeoutMs: HTTP_LIMITS.bodyReadMs,
      maxEmptyChunks: HTTP_LIMITS.emptyReads,
    });
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw invalid();
  }
  const parsed = v.safeParse(v.pipe(v.string(), v.parseJson(), schema), text);
  if (!parsed.success) throw invalid();
  return parsed.output;
}

/** Refuses a request with what a check of its method and headers returns, if anything. */
export const refusedBy =
  (
    check: (request: Request) => { status: number; code: string } | null | undefined,
  ): MiddlewareHandler =>
  async (c, next) => {
    const refusal = check(c.req.raw);
    if (refusal) throw new HttpError(refusal.status, refusal.code);
    await next();
  };
