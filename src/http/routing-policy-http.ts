import { hasScope, type MailPrincipal } from "../shared/principal.ts";

/** The parent HTTP handler must first enforce the existing origin and JWT boundary. */
export async function handleRoutingPolicy(
  request: Request,
  db: D1Database,
  principal: MailPrincipal,
): Promise<Response> {
  const error = (code: string, status: number) => Response.json({ error: { code } }, { status });
  if (!hasScope(principal, "mail:routing")) return error("forbidden", 403);
  const url = new URL(request.url);
  if (url.search) return error("invalid_request", 400);
  if (url.pathname === "/api/admin/routing/policy/status") {
    if (request.method !== "GET" || request.body) return error("method_not_allowed", 405);
    const rows = await db
      .prepare(
        `SELECT state,failure_code,COUNT(*) AS count FROM routing_classifications GROUP BY state,failure_code`,
      )
      .all();
    const budget = await db
      .prepare("SELECT calls FROM routing_model_budget WHERE utc_day=?")
      .bind(new Date().toISOString().slice(0, 10))
      .first<{ calls: number }>();
    return Response.json({ classifications: rows.results, modelCallsToday: budget?.calls ?? 0 });
  }
  return error("not_found", 404);
}
