import { Hono, type Context, type MiddlewareHandler } from "hono";
import { TrieRouter } from "hono/router/trie-router";
import { apiOrigin, authenticate, HttpError } from "./auth.ts";
import { eventRuntime } from "./event-runtime.ts";
import { handleMailResource, handleMcp } from "./mcp.ts";
import { MailReadError, readAttachmentConversion } from "./mail-read.ts";
import { gmailImportRuntime, handleGmailImport } from "./gmail-import-http.ts";
import { CONNECTOR_STAGE_PATH, handleConnectorStage } from "./gmail-connector-stage.ts";
import { handleRoutingAdmin } from "./routing-admin-http.ts";
import {
  handleLinkSelectionCompare,
  LINK_SELECTION_COMPARE_PATH,
} from "./link-selection-compare.ts";
import { handleRoutingCompare, ROUTING_COMPARE_PATH } from "./routing-compare.ts";
import { handleArchiveRepair } from "./archive-repair-http.ts";
import { handleProcessingRetry } from "./processing-retry-http.ts";
import { DOWNLOAD_PATH_PREFIX, handleAttachmentDownload } from "./attachment-download.ts";
import { handleAttachmentUpload, UPLOAD_PATH_PREFIX } from "./attachment-upload.ts";
import { handleSmsIngest, SMS_INGEST_PATH } from "./sms-ingest.ts";
import { offerStoredSms } from "./sms-owner.ts";
import type { MailPrincipal } from "./principal.ts";
import {
  CLAUDE_CREDENTIAL_CHECK_PATH,
  handleClaudeCredentialCheck,
} from "./claude-credential-check.ts";
import { MAIL_LIVE_PATH, notifyMailLive, notifyMailLiveLater, openMailLive } from "./mail-live.ts";

type App = { Bindings: Env };
// Only a route that lists accessJwt can read c.var.principal: without it the route does
// not compile.
type Authenticated = App & { Variables: { principal: MailPrincipal } };

function secured(response: Response): Response {
  const result = new Response(response.body, response);
  result.headers.set("Cache-Control", "no-store");
  result.headers.set("X-Content-Type-Options", "nosniff");
  result.headers.set("Referrer-Policy", "no-referrer");
  return result;
}

function errorResponse(error: unknown): Response {
  const status =
    error instanceof HttpError ? error.status : error instanceof MailReadError ? 404 : 500;
  const code =
    error instanceof HttpError
      ? error.code
      : error instanceof MailReadError
        ? "mail_unavailable"
        : "internal_error";
  return secured(Response.json({ error: { code } }, { status }));
}

// A request must target the configured API origin, and an Origin header, when present,
// must name it. A request without an Origin header passes (ADR 0008).
const sameOrigin: MiddlewareHandler<App> = async (c, next) => {
  const origin = apiOrigin(c.env);
  const sent = c.req.header("origin");
  if (new URL(c.req.url).origin !== origin || (sent !== undefined && sent !== origin))
    throw new HttpError(403, "origin_not_allowed");
  await next();
};

const accessJwt: MiddlewareHandler<Authenticated> = async (c, next) => {
  c.set("principal", await authenticate(c.req.raw, c.env));
  await next();
};

function allowMethods(request: Request, methods: readonly string[]): void {
  if (!methods.includes(request.method)) throw new HttpError(405, "method_not_allowed");
}

// Routes match the URL's path as the URL parser gives it, without percent-decoding.
// Under the API's own paths, a path that matches no route is a 404 before the origin and
// JWT checks.
// TrieRouter is named because Hono's default tries RegExpRouter first, which refuses
// the REST pattern below and falls back to TrieRouter on the first request.
const app = new Hono<App>({
  router: new TrieRouter(),
  getPath: (request) => new URL(request.url).pathname,
});

app.notFound(() => errorResponse(new HttpError(404, "not_found")));
app.onError((error) => errorResponse(error));

// The paths of the MCP endpoint and the HTTP API. Every other path belongs to the web
// client, and so does /api/web/.
function apiPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname === "/api" ||
    (pathname.startsWith("/api/") && !pathname.startsWith("/api/web/")) ||
    pathname.startsWith("/.well-known/")
  );
}

// Everything under a prefix: "/x/" and longer, slashes included, but not "/x"
// (Hono's "/x/*" also matches "/x").
const REST = ":rest{.*}";

/** The request's execution context, or none when a caller (a test) passed none: Hono
 * throws on reading a missing one. */
function executionContext(c: Context<App>): Pick<ExecutionContext, "waitUntil"> | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

// The three routes without an Access JWT. Access bypasses these paths (and their
// subpaths) in risu729/infra; none answers a CORS preflight.
// ADR 0009: the single-use upload token is the credential.
app.all(`${UPLOAD_PATH_PREFIX}${REST}`, sameOrigin, (c) =>
  handleAttachmentUpload(c.req.raw, c.env),
);
// ADR 0028: the single-use download token is the credential.
app.all(`${DOWNLOAD_PATH_PREFIX}${REST}`, sameOrigin, (c) =>
  handleAttachmentDownload(c.req.raw, c.env),
);
// ADR 0010: the HMAC signature from the owner's phone is the credential.
// A newly stored SMS is offered to owners after the answer, in waitUntil (ADR 0014).
app.all(SMS_INGEST_PATH, sameOrigin, (c) => {
  const ctx = executionContext(c);
  return handleSmsIngest(
    c.req.raw,
    c.env,
    undefined,
    ctx
      ? (rawKey, receivedAt) => {
          ctx.waitUntil(notifyMailLive(c.env));
          // An owner's answer is the outcome the list shows.
          ctx.waitUntil(
            offerStoredSms(c.env, rawKey, receivedAt).then(() => notifyMailLive(c.env)),
          );
        }
      : undefined,
  );
});

app.all(`/api/admin/archive/retry/${REST}`, sameOrigin, accessJwt, (c) =>
  handleProcessingRetry(c.req.raw, c.env, c.var.principal),
);
app.all(`/api/admin/archive/reextract/${REST}`, sameOrigin, accessJwt, (c) =>
  handleProcessingRetry(c.req.raw, c.env, c.var.principal),
);
app.all("/api/admin/archive/repair", sameOrigin, accessJwt, (c) =>
  handleArchiveRepair(c.req.raw, c.env, c.var.principal),
);
app.all(`/api/admin/routing/${REST}`, sameOrigin, accessJwt, async (c) => {
  const response = await handleRoutingAdmin(c.req.raw, c.env, c.var.principal);
  // A retry, reconciliation or receipt can change the outcome the list shows.
  if (c.req.method === "POST" && response.ok) notifyMailLiveLater(c.env);
  return response;
});
app.all(CLAUDE_CREDENTIAL_CHECK_PATH, sameOrigin, accessJwt, (c) =>
  handleClaudeCredentialCheck(c.req.raw, c.env, c.var.principal),
);
app.all(LINK_SELECTION_COMPARE_PATH, sameOrigin, accessJwt, (c) =>
  handleLinkSelectionCompare(c.req.raw, c.env, c.var.principal),
);
app.all(ROUTING_COMPARE_PATH, sameOrigin, accessJwt, (c) =>
  handleRoutingCompare(c.req.raw, c.env, c.var.principal),
);
app.all(`/api/admin/gmail-import/${REST}`, sameOrigin, accessJwt, (c) => {
  const principal = c.var.principal;
  if (!principal.scopes.includes("mail:import")) throw new HttpError(403, "forbidden");
  if (new URL(c.req.url).pathname === CONNECTOR_STAGE_PATH)
    return handleConnectorStage(c.req.raw, c.env, principal);
  return handleGmailImport(c.req.raw, c.env, principal, gmailImportRuntime(c.env));
});

app.all("/mcp", sameOrigin, accessJwt, (c) => {
  allowMethods(c.req.raw, ["POST", "GET", "DELETE"]);
  return handleMcp(c.req.raw, { ...c.env, eventRuntime: eventRuntime(c.env) }, c.var.principal);
});

app.all(`/api/mail/${REST}`, sameOrigin, accessJwt, (c) => {
  allowMethods(c.req.raw, ["GET"]);
  const pathname = new URL(c.req.url).pathname;
  const conversion =
    /^\/api\/mail\/([^/]+)\/conversions\/((?:part|link)_\d+)\/([a-f0-9]{64})(?:\/members\/([0-7])\/([a-f0-9]{64}))?$/.exec(
      pathname,
    );
  if (conversion)
    return readAttachmentConversion(
      c.req.raw,
      c.env,
      c.var.principal,
      conversion[1]!,
      conversion[2]!,
      conversion[3]!,
      conversion[4] === undefined
        ? undefined
        : { index: Number(conversion[4]), sha: conversion[5]! },
    );
  const match = /^\/api\/mail\/([^/]+)\/(raw|body|text|attachments\/([^/]+))$/.exec(pathname);
  if (!match) throw new HttpError(404, "not_found");
  return handleMailResource(
    c.req.raw,
    c.env,
    c.var.principal,
    match[1]!,
    match[3] ? "attachment" : match[2] === "raw" ? "raw" : match[2] === "text" ? "text" : "body",
    match[3],
  );
});

// The open lists' WebSocket (ADR 0026). It imports none of the UI code.
app.all(MAIL_LIVE_PATH, sameOrigin, accessJwt, (c) =>
  openMailLive(c.req.raw, c.env, c.var.principal),
);

// The web client (ADR 0013): its pages, their files and its server functions under
// /api/web/. The UI code is imported only here, for a request that has passed the origin
// and JWT checks, so the email, queue, cron and Workflow handlers never evaluate it.
app.all(
  "*",
  (c, next) => (apiPath(new URL(c.req.url).pathname) ? c.notFound() : next()),
  sameOrigin,
  accessJwt,
  async (c) => {
    const { handleWeb } = await import("./web-app.ts");
    return handleWeb(c.req.raw, c.env, c.var.principal);
  },
);

// Hono passes whatever a middleware or handler throws to onError above.
export async function handleHttp(
  request: Request,
  env: Env,
  ctx?: Parameters<typeof app.fetch>[2],
): Promise<Response> {
  const response = await app.fetch(request, env, ctx);
  // The web client sets its own cache and security headers (src/web-app.ts).
  return apiPath(new URL(request.url).pathname) ? secured(response) : response;
}
