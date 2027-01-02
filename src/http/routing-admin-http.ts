import { Hono } from "hono";
import * as v from "valibot";
import { HttpError } from "../shared/auth.ts";
import {
  allowMethods,
  type Authenticated,
  emptyBody,
  noQueryParams,
  requireScope,
  REST,
} from "../shared/http.ts";
import { MAIL_SOURCE_SQL } from "../shared/mail-record.ts";
import { routingRuntime } from "../routing/routing-runtime.ts";
import {
  activateRoutingDispatch,
  drainRoutingDispatch,
  routingDispatchStatus,
  reconcileRoutingDispatch,
  recordRoutingDispatchReceipt,
} from "../routing/routing-dispatch-control.ts";
import { dispatchRoutingSource } from "../routing/routing-dispatch.ts";
import { readDispatchBytes } from "../routing/plugin-offer.ts";
import { readRoutingOwnerManifest } from "../routing/routing-owner-manifest.ts";
import { routingRpcOwnerBindings } from "../routing/routing-rpc-owners.ts";
import { repinOwnerManifests } from "../routing/routing-owner-repin.ts";

const digest = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const receiptSchema = v.strictObject({
  schemaVersion: v.literal(1),
  operationId: digest,
  requestSha256: digest,
  result: v.picklist(["handled", "not_applicable", "rejected", "not_found", "retryable_error"]),
});

async function policyStatus(db: D1Database) {
  const rows = await db
    .prepare(
      `SELECT state,failure_code,COUNT(*) AS count FROM routing_classifications GROUP BY state,failure_code`,
    )
    .all();
  const budget = await db
    .prepare("SELECT calls FROM routing_model_budget WHERE utc_day=?")
    .bind(new Date().toISOString().slice(0, 10))
    .first<{ calls: number }>();
  return { classifications: rows.results, modelCallsToday: budget?.calls ?? 0 };
}

async function readReceipt(request: Request) {
  try {
    const body = await readDispatchBytes(request.body, 2048, 1000);
    if (request.headers.get("content-type")?.split(";")[0]?.trim() === "application/json")
      return v.parse(receiptSchema, JSON.parse(body) as unknown);
  } catch {
    // Refused below, as another content type is.
  }
  throw new HttpError(400, "invalid_request");
}

/** `/api/admin/routing/…`: the operator's controls of routing (docs/routing-dispatch.md). */
export const routingAdminRoutes = new Hono<Authenticated>();

routingAdminRoutes.use(`/${REST}`, requireScope("mail:routing"), noQueryParams);

routingAdminRoutes.all("/status", allowMethods("GET"), async (c) =>
  Response.json(await routingDispatchStatus(c.env.MAIL_CATALOG)),
);
routingAdminRoutes.all("/policy/status", allowMethods("GET"), emptyBody, async (c) =>
  Response.json(await policyStatus(c.env.MAIL_CATALOG)),
);
routingAdminRoutes.all("/owner-manifest/:ref{[^%]*}", allowMethods("GET"), emptyBody, async (c) => {
  const ref = c.req.param("ref");
  const owner = routingRpcOwnerBindings(c.env).find((entry) => entry.ref === ref);
  if (!owner) throw new HttpError(404, "not_found");
  return readRoutingOwnerManifest(owner.binding, { serviceRef: owner.ref, name: owner.name });
});

routingAdminRoutes.all("/receipt", allowMethods("POST"), async (c) => {
  const receipt = await readReceipt(c.req.raw);
  try {
    await recordRoutingDispatchReceipt(c.env.MAIL_CATALOG, receipt);
  } catch {
    throw new HttpError(409, "receipt_conflict");
  }
  return Response.json({ recorded: true });
});
routingAdminRoutes.all("/drain", allowMethods("POST"), emptyBody, async (c) => {
  await drainRoutingDispatch(c.env.MAIL_CATALOG);
  return Response.json({ status: "draining" });
});
routingAdminRoutes.all("/activate", allowMethods("POST"), emptyBody, async (c) => {
  const status = await activateRoutingDispatch(c.env, routingRuntime(c.env));
  const { mode } = await routingDispatchStatus(c.env.MAIL_CATALOG);
  return Response.json({ status, mode });
});
// The scheduled owner-manifest pass, run now: it counts as one of the two reads.
routingAdminRoutes.all("/repin", allowMethods("POST"), emptyBody, async (c) =>
  Response.json(await repinOwnerManifests(c.env)),
);
routingAdminRoutes.all("/reconcile", allowMethods("POST"), emptyBody, async (c) =>
  Response.json(await reconcileRoutingDispatch(c.env, routingRuntime(c.env))),
);
routingAdminRoutes.all(
  "/retry/:mail{mail_[a-zA-Z0-9-]{1,128}}",
  allowMethods("POST"),
  emptyBody,
  async (c) => {
    const source = await c.env.MAIL_CATALOG.prepare(
      `SELECT s.raw_key FROM archive_sources s WHERE s.external_id=? AND ${MAIL_SOURCE_SQL}`,
    )
      .bind(c.req.param("mail").slice("mail_".length))
      .first<{ raw_key: string }>();
    if (!source) throw new HttpError(404, "not_found");
    return Response.json(await dispatchRoutingSource(c.env, source.raw_key, routingRuntime(c.env)));
  },
);
