// The web client (ADR 0013). src/http.ts has verified the request's origin and Access
// JWT before it imports this module, so the email, queue, cron and Workflow handlers
// never load the UI code.
import start from "@tanstack/react-start/server-entry";
import { HttpError } from "./auth.ts";
import type { MailPrincipal } from "./principal.ts";
import type { WebContext } from "./web-context.ts";

export const SERVER_FUNCTION_PREFIX = "/api/web/fn/";

// Scripts run only with the nonce of this response; everything else comes from this
// origin. Mail HTML is never part of a page: it gets its own document and policy.
function pagePolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function withHeaders(response: Response, headers: Record<string, string>): Response {
  const result = new Response(response.body, response);
  result.headers.set("X-Content-Type-Options", "nosniff");
  result.headers.set("Referrer-Policy", "no-referrer");
  for (const [name, value] of Object.entries(headers)) result.headers.set(name, value);
  return result;
}

/**
 * A server function call must be a script's same-origin request: a navigation, a form, a
 * frame or an image cannot send these three headers together. A call that changes state
 * also names its origin (ADR 0008).
 */
function requireScriptCall(request: Request): void {
  const safe = request.method === "GET";
  if (!safe && request.method !== "POST") throw new HttpError(405, "method_not_allowed");
  if (
    request.headers.get("sec-fetch-site") !== "same-origin" ||
    request.headers.get("sec-fetch-dest") !== "empty" ||
    request.headers.get("x-requested-with") !== "XMLHttpRequest" ||
    (!safe && request.headers.get("origin") !== new URL(request.url).origin)
  )
    throw new HttpError(403, "cross_site_request");
}

export async function handleWeb(
  request: Request,
  env: Pick<Env, "ASSETS">,
  principal: MailPrincipal,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const context: WebContext = { principal, nonce };

  if (pathname.startsWith(SERVER_FUNCTION_PREFIX)) {
    requireScriptCall(request);
    return withHeaders(await start.fetch(request, { context }), { "Cache-Control": "no-store" });
  }
  // No other web route exists under /api/ yet.
  if (pathname.startsWith("/api/")) throw new HttpError(404, "not_found");
  if (request.method !== "GET" && request.method !== "HEAD")
    throw new HttpError(405, "method_not_allowed");

  const file = await env.ASSETS.fetch(request);
  if (file.status !== 404)
    return withHeaders(file, {
      // Vite names the files under /assets/ by their content, so they never change.
      "Cache-Control": pathname.startsWith("/assets/")
        ? "private, max-age=31536000, immutable"
        : "no-cache",
    });

  return withHeaders(await start.fetch(request, { context }), {
    "Cache-Control": "no-store",
    "Content-Security-Policy": pagePolicy(nonce),
  });
}
