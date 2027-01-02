import type { Context } from "hono";
import { handleMcp } from "../mcp/mcp.ts";
import { DOWNLOAD_PATH_PREFIX, handleAttachmentDownload } from "../mail/attachment-download.ts";
import {
  MAIL_LIVE_PATH,
  notifyMailLive,
  notifyMailLiveLater,
  openMailLive,
} from "../mail/mail-live.ts";
import { handleAttachmentUpload, UPLOAD_PATH_PREFIX } from "../outbound/attachment-upload.ts";
import {
  accessJwt,
  allowMethods,
  apiSecurityHeaders,
  type Authenticated,
  createApp,
  requireScope,
  REST,
  sameOrigin,
} from "../shared/http.ts";
import { handleSmsIngest, SMS_INGEST_PATH } from "../sms/sms-ingest.ts";
import { offerStoredSms } from "../sms/sms-owner.ts";
import { archiveRepairRoutes } from "./archive-repair-http.ts";
import { mailRoutes } from "./mail-http.ts";
import { processingRetryRoutes } from "./processing-retry-http.ts";
import { routingAdminRoutes } from "./routing-admin-http.ts";

type App = { Bindings: Env };

// These three are exported for test/http-architecture.test.ts, which finds a route that is
// not behind the sign-in.
export const app = createApp<App>();
export const origin = sameOrigin();
export const unknownPath = (c: Context<App>) => c.notFound();

// The web client (ADR 0013): its pages, their files and its server functions under
// /api/web/. The UI code is imported only here, for a request that has passed the origin
// and JWT checks, so the email, queue, cron and Workflow handlers never evaluate it. It
// sets its own cache and security headers.
const webClient = async (c: Context<Authenticated>) => {
  const { webApp } = await import("../web/web-app.ts");
  return webApp.fetch(c.req.raw, { worker: c.env, principal: c.var.principal });
};

// The open lists' WebSocket (ADR 0026). It imports none of the UI code. The browser applies
// no same-origin policy to a WebSocket, so the Origin header must be there too (ADR 0008).
app.all(
  MAIL_LIVE_PATH,
  origin,
  accessJwt,
  allowMethods("GET"),
  sameOrigin({ requireOriginHeader: true }),
  requireScope("mail:read"),
  (c) => openMailLive(c.req.raw, c.env),
);
app.all(`/api/web/${REST}`, origin, accessJwt, webClient);

// The paths of the MCP endpoint and the HTTP API. One that matches no route below is a 404
// before the origin and JWT checks. Every other path belongs to the web client.
const API_PATHS = ["/mcp/*", "/api/*", `/.well-known/${REST}`];
for (const path of API_PATHS) app.use(path, apiSecurityHeaders);

// The three routes without an Access JWT. Access bypasses these paths (and their
// subpaths) in risu729/infra; none answers a CORS preflight.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// ADR 0009: the single-use upload token is the credential.
app.use(UPLOAD_PATH_PREFIX + REST, origin);
app.all(`${UPLOAD_PATH_PREFIX}:id{att_${UUID}}`, (c) =>
  handleAttachmentUpload(c.req.raw, c.env, c.req.param("id")),
);
// ADR 0028: the single-use download token is the credential.
app.use(DOWNLOAD_PATH_PREFIX + REST, origin);
app.all(`${DOWNLOAD_PATH_PREFIX}:id{dl_${UUID}}`, (c) =>
  handleAttachmentDownload(c.req.raw, c.env, c.req.param("id")),
);
// ADR 0010: the HMAC signature from the owner's phone is the credential.
// A newly stored SMS is offered to owners after the answer, in waitUntil (ADR 0014).
app.all(SMS_INGEST_PATH, origin, (c) => {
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

/** The request's execution context, or none when a caller (a test) passed none: Hono
 * throws on reading a missing one. */
function executionContext(c: Context<App>): Pick<ExecutionContext, "waitUntil"> | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

// Every other route of the API is behind the Access JWT. The apps mounted below check their
// own scopes, methods and input; the sign-in to all of them is checked here.
app.all("/mcp", origin, accessJwt, allowMethods("POST", "GET", "DELETE"), (c) =>
  handleMcp(c.req.raw, c.env, c.var.principal),
);
for (const path of [
  `/api/mail/${REST}`,
  "/api/admin/archive/repair",
  `/api/admin/archive/retry/${REST}`,
  `/api/admin/archive/reextract/${REST}`,
  `/api/admin/routing/${REST}`,
])
  app.use(path, origin, accessJwt);

app.route("/api/mail", mailRoutes);
app.route("/api/admin/archive/repair", archiveRepairRoutes);
app.route("/api/admin/archive", processingRetryRoutes);
app.use(`/api/admin/routing/${REST}`, async (c, next) => {
  await next();
  // A retry, reconciliation or receipt can change the outcome the list shows.
  if (c.req.method === "POST" && c.res.ok) notifyMailLiveLater(c.env);
});
app.route("/api/admin/routing", routingAdminRoutes);

for (const path of API_PATHS) app.all(path, unknownPath);
app.all("*", origin, accessJwt, webClient);

export const handleHttp = (
  request: Request,
  env: Env,
  ctx?: Parameters<typeof app.fetch>[2],
): Promise<Response> => Promise.resolve(app.fetch(request, env, ctx));
