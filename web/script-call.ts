/**
 * A server function call must be a script's same-origin request: a navigation, a form, a
 * frame or an image cannot send these three headers together. A call that changes state
 * also names its origin (ADR 0008). Returns why the request is refused, if it is.
 *
 * Two places ask: src/web/web-app.ts, by the path as sent, and web/start.ts, for whatever
 * Start itself treats as a server function. Start decodes the path first, so
 * /%61pi/web/fn/ is a page path to the first and a server function to the second.
 */
export function scriptCallRefusal(
  request: Request,
):
  | { status: 403; code: "cross_site_request" }
  | { status: 405; code: "method_not_allowed" }
  | undefined {
  const safe = request.method === "GET";
  if (!safe && request.method !== "POST") return { status: 405, code: "method_not_allowed" };
  if (
    request.headers.get("sec-fetch-site") !== "same-origin" ||
    request.headers.get("sec-fetch-dest") !== "empty" ||
    request.headers.get("x-requested-with") !== "XMLHttpRequest" ||
    (!safe && request.headers.get("origin") !== new URL(request.url).origin)
  )
    return { status: 403, code: "cross_site_request" };
  return undefined;
}
