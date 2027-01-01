import { getGlobalStartContext } from "@tanstack/react-start";
import type { WebContext } from "../src/web/web-context.ts";

/**
 * What src/web/web-app.ts passed to Start for this request. Server code only: call it inside
 * a server function or the server half of an isomorphic function.
 */
export function requestContext(): WebContext {
  // Start's own type for this value collapses once start.ts is registered, so the type
  // is stated here; src/web/web-app.ts is checked against the same interface.
  const context = getGlobalStartContext() as WebContext | undefined;
  if (!context) throw new Error("No request context");
  return context;
}
