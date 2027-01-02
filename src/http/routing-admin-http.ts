import { Hono } from "hono";
import * as v from "valibot";
import { HttpError } from "../shared/auth.ts";
import {
  allowMethods,
  type Authenticated,
  emptyBody,
  jsonBody,
  noQueryParams,
  requireScope,
  REST,
} from "../shared/http.ts";
import { notifyMailLiveLater } from "../mail/mail-live.ts";
import { MAIL_SOURCE_SQL } from "../shared/mail-record.ts";
import { routingRuntime } from "../plugins/routing-runtime.ts";
import {
  activateRoutingDispatch,
  drainRoutingDispatch,
  routingDispatchStatus,
  reconcileRoutingDispatch,
  recordRoutingDispatchReceipt,
} from "../routing/routing-dispatch-control.ts";
import { dispatchRoutingSource } from "../routing/routing-dispatch.ts";
import { queueNextLook } from "../processing/message-look.ts";
import { readRoutingOwnerManifest } from "../routing/routing-owner-manifest.ts";
import { routingRpcOwnerBindings } from "../routing/routing-rpc-owners.ts";
import { repinOwnerManifests } from "../routing/routing-owner-repin.ts";
import { queueMessageSweep } from "../shared/mail-tasks.ts";

const receiptSchema = v.strictObject({
  schemaVersion: v.literal(1),
  operationId: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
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

/** `/api/admin/routing/…`: the operator's controls of routing (docs/routing-dispatch.md). */
export const routingAdminRoutes = new Hono<Authenticated>();

routingAdminRoutes.use(`/${REST}`, requireScope({ all: ["mail:routing"] }), noQueryParams);
routingAdminRoutes.use(`/${REST}`, async (c, next) => {
  await next();
  // A retry, reconciliation or receipt can change the outcome the list shows.
  if (c.req.method === "POST" && c.res.ok) notifyMailLiveLater(c.env);
});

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
  const receipt = await jsonBody(c.req.raw, receiptSchema, 2048);
  try {
    await recordRoutingDispatchReceipt(c.env.MAIL_CATALOG, receipt);
  } catch {
    throw new HttpError(409, "receipt_conflict");
  }
  await queueMessageSweep(c.env);
  return Response.json({ recorded: true });
});
routingAdminRoutes.all("/drain", allowMethods("POST"), emptyBody, async (c) => {
  await drainRoutingDispatch(c.env.MAIL_CATALOG);
  return Response.json({ status: "draining" });
});
routingAdminRoutes.all("/activate", allowMethods("POST"), emptyBody, async (c) => {
  const status = await activateRoutingDispatch(c.env);
  if (status === "active") await queueMessageSweep(c.env);
  const { mode } = await routingDispatchStatus(c.env.MAIL_CATALOG);
  return Response.json({ status, mode });
});
// The scheduled owner-manifest pass, run now, such as once an owner's deployment has ended.
routingAdminRoutes.all("/repin", allowMethods("POST"), emptyBody, async (c) =>
  Response.json(await repinOwnerManifests(c.env)),
);
routingAdminRoutes.all("/reconcile", allowMethods("POST"), emptyBody, async (c) => {
  const reconciled = await reconcileRoutingDispatch(c.env, routingRuntime(c.env));
  await queueMessageSweep(c.env);
  return Response.json(reconciled);
});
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
    const result = await dispatchRoutingSource(c.env, source.raw_key, routingRuntime(c.env));
    // An owner that has not answered is asked again.
    await queueNextLook(c.env, source.raw_key, result.status);
    return Response.json(result);
  },
);
