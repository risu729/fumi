import type { Hono } from "hono";
import { apiSecurityHeaders, type Authenticated, createApp } from "../src/shared/http.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";

/**
 * Calls routes of the API at the path where src/http/http.ts mounts them, as a principal the
 * test names instead of by an Access JWT.
 */
export const mounted =
  (path: string, routes: Hono<Authenticated>) =>
  async (request: Request, env: object, principal: MailPrincipal): Promise<Response> => {
    const app = createApp<Authenticated>();
    app.use("*", apiSecurityHeaders, async (c, next) => {
      c.set("principal", principal);
      await next();
    });
    app.route(path, routes);
    return app.fetch(request, env);
  };
