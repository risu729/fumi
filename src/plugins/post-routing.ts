/**
 * Gives new live mail and SMS to the plugins that act on it once routing is done with its owners
 * ([plugins](../../docs/plugins.md);
 * [routing dispatch: observers](../../docs/routing-dispatch.md#observers)).
 *
 * This reads what routing wrote and keeps its own rows in `plugin_deliveries`, which
 * routing and the mail state never read, so no answer changes either.
 *
 * Runs as a Workflow step beside routing. A mail an exclusive owner may still take is
 * asked about again later, and one an owner handled is never given. The sweep of
 * messages retries what is due and looks once an hour for mail the step left. Only fixed states,
 * counts, IDs, and sanitized error summaries (`safeErrorSummary`) are logged.
 */
import { BUILTIN_PLUGIN_IDS, TAYORI_WEBHOOK_PLUGIN } from "../routing/builtin-plugins.ts";
import { logStageError, safeErrorSummary } from "../shared/error-summary.ts";
import {
  ownerLaneSql,
  ownerStanding,
  ownerStandingStatements,
  TAKEN_SQL,
} from "../routing/owner-standing.ts";
import { loadDispatchConfiguration } from "../routing/routing-dispatch-config.ts";
import type { DispatchConfiguration } from "../routing/routing-dispatch-config.ts";
import { routingOperationId, SIGN_IN_KEEP_MS } from "../routing/routing-dispatch-outbox.ts";
import { allNeeds } from "../routing/routing-fields.ts";
import {
  LIVE_SOURCE_SQL,
  liveMailSource,
  neededMetadata,
  routingMetadata,
  SMS_PREFIX,
  SMS_SOURCE_COLUMNS,
  smsItem,
  smsSource,
  type SmsSourceRow,
  type StoredFields,
  storedFields,
} from "../routing/routing-dispatch-source.ts";
import { ready, transportFor } from "../routing/routing-dispatch-transport.ts";
import type { RoutingDispatchSource } from "../routing/routing-dispatch-source.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "../routing/routing-dispatch-transport.ts";
import type { RoutingMetadata, ShadowCandidate } from "../routing/routing.ts";
import { closeScan, openScan, requestFullScan } from "../shared/scan-schedule.ts";
import {
  claimDelivery,
  DELIVERY_LIMITS,
  DELIVERY_COLUMNS,
  endDelivery,
  expireDeliveries,
  expireSignInDeliveries,
  insertDelivery,
  logDelivery,
  recordAnswer,
  STALE_SIGN_IN_SQL,
  type PluginDelivery,
} from "./deliveries.ts";
import { adoptedPlugins, BUILTIN_PLUGINS } from "./registry.ts";
import { observerPayload, type RpcObserver } from "./rpc-observer.ts";
import { retryNotifications } from "./tayori-webhook.ts";

export const POST_ROUTING_LIMITS = {
  /** Deliveries one sweep retries, and mails it gives for the first time.
   * From: at 5 s for an answer, with the retries at once and the mails one by one, 30 s at
   * most. A full run has another 15 s later. */
  batch: 5,
  /** Mails one sweep looks at in full.
   * From: each makes some ten D1 queries of about 0.1 s, so 20 s. */
  lookLimit: 20,
  /** Live mails the hourly look reads, newest first.
   * Measured 2027-01-02: the busiest day had 205, and the look goes back one day. */
  scanRows: 1000,
} as const;

export type PostRoutingStatus =
  /** Not a complete new live mail, or no plugin wants it. */
  | "none"
  /** Dispatch is off, paused or moving to a newer rule set: nothing leaves fumi. */
  | "inactive"
  /** An exclusive owner of the mail has not settled yet: ask again later. */
  | "owner_pending"
  /** An exclusive owner has the mail (src/routing/owner-standing.ts). */
  | "owner_handled"
  /** Every plugin that wants it has its row; one without an answer is retried by schedule. */
  | "given";

type Runtime = Pick<RoutingDispatchRuntime, "transport" | "now">;
type Session = D1DatabaseSession;

const clock = (runtime: Runtime) => runtime.now?.() ?? Date.now();

/** What the matches of observers, and of the owners that come first, name beside the
 * message's own headers. */
const matchNeeds = ({ router: { needs } }: DispatchConfiguration) =>
  allNeeds(needs.exclusive, needs.observer);

/** The adopted plugins that want the mail. */
function wanted(config: DispatchConfiguration, metadata: RoutingMetadata) {
  // Only the candidates are read, and a manifest's match has no expiry.
  const { candidates } = config.router.evaluate(metadata, "live", null);
  const plugins = adoptedPlugins(config).filter((plugin) =>
    plugin.wants({ candidates, push: false, notify: false }),
  );
  return { candidates, plugins };
}

/** Whether the observer may be given a message of this age now: codes and links only for the
 * first 15 minutes, as an owner is offered them (ADR 0014). */
const fresh = ({ observer }: RpcObserver, received: number, now: number) =>
  !observer.offerFields.includes("signIn") || now < received + SIGN_IN_KEEP_MS;

/** A new message as plugins are given it, or null: a mail whose processing failed, and an SMS
 * of an unknown line, which no owner is offered either, go to none. */
async function givenSource(db: Session, rawKey: string) {
  if (!rawKey.startsWith(SMS_PREFIX)) return liveMailSource(db, rawKey);
  const sms = await smsSource(db, rawKey);
  return sms?.envelope ? sms : null;
}

/** Whether dispatch runs exactly this rule set now; takes its ID twice. */
const ACTIVE_SQL = `(SELECT max(id) FROM routing_rule_sets)=?
  AND EXISTS(SELECT 1 FROM routing_dispatch_control c WHERE c.id=1 AND c.accepting=1
    AND c.paused=0 AND c.revision=?)`;

/** When the plugin was adopted: the time of the oldest rule set since which every one
 * has been enabled with the plugin enabled in it as an observer. Mail received before is
 * past mail. */
const ADOPTED_SINCE_SQL = `SELECT MIN(created_at) AS since FROM routing_rule_sets
  WHERE id>COALESCE((SELECT MAX(s.id) FROM routing_rule_sets s WHERE s.enabled=0
    OR NOT EXISTS(SELECT 1 FROM routing_owner_versions o
      WHERE o.plugin_id=? AND o.first_rule_set_id<=s.id
      AND (o.last_rule_set_id IS NULL OR o.last_rule_set_id>=s.id) AND o.enabled=1
      AND json_extract(o.manifest_json,'$.mode')='observer')),0)`;

const adoptedSince = (row: Record<string, unknown> | undefined) =>
  typeof row?.["since"] === "number" ? row["since"] : Number.POSITIVE_INFINITY;

/** Gives one new mail or SMS to each plugin that wants it and has not got it yet. */
export async function givePostRouting(
  env: RoutingDispatchEnvironment,
  rawKey: string,
  runtime: Runtime = {},
  /** The newest rule set, when the caller has read it. */
  loaded?: DispatchConfiguration,
): Promise<{ status: PostRoutingStatus }> {
  const config = loaded ?? (await loadDispatchConfiguration(env));
  if (!config?.stored.enabled || !config.observers.length) return { status: "none" };
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const item = await givenSource(db, rawKey);
  const received = item?.receivedAt ? Date.parse(item.receivedAt) : Number.NaN;
  const now = clock(runtime);
  if (!item || !(received > now - DELIVERY_LIMITS.keepMs)) return { status: "none" };
  let metadata: RoutingMetadata;
  try {
    metadata = await neededMetadata(env, item, matchNeeds(config), now);
  } catch (error) {
    // Looked at again, like mail whose copy cannot be built.
    await requestFullScan(db, "mail_observers");
    throw error;
  }
  const { candidates, plugins } = wanted(config, metadata);
  if (!plugins.length) return { status: "none" };

  const [active, lanes, jobs, ...adopted] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT ${ACTIVE_SQL} AS active`).bind(config.stored.id, config.stored.id),
    ...ownerStandingStatements(db, rawKey),
    ...plugins.map((plugin) => db.prepare(ADOPTED_SINCE_SQL).bind(plugin.id)),
  ]);
  const due = plugins.filter(
    (plugin, index) =>
      received >= adoptedSince(adopted[index]?.results[0]) && fresh(plugin, received, now),
  );
  if (!due.length) return { status: "none" };

  const standing = ownerStanding(config, candidates, [lanes!, jobs!]);
  if (standing === "handled" || standing === "lost") return { status: "owner_handled" };
  const isActive = active!.results[0]?.["active"] === 1;
  if (!isActive || standing === "pending") {
    await requestFullScan(db, "mail_observers");
    return { status: isActive ? "owner_pending" : "inactive" };
  }
  const read = { ...item, metadata };
  await Promise.all(
    due.map(async (plugin) => {
      const candidate = candidates.find(({ pluginId }) => pluginId === plugin.id)!;
      const delivery = await openDelivery(env, db, config, read, candidate, plugin, now);
      if (delivery) await send(env, db, config, plugin, delivery, runtime);
    }),
  );
  return { status: "given" };
}

/** Builds the delivery's row, or reads the one that is there; null when it needs no try
 * now. */
async function openDelivery(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  item: RoutingDispatchSource,
  candidate: ShadowCandidate,
  plugin: RpcObserver,
  now: number,
): Promise<PluginDelivery | null> {
  const operationId = await routingOperationId(item.rawKey, `observer:${plugin.id}`);
  const read = db
    .prepare(`SELECT ${DELIVERY_COLUMNS} FROM plugin_deliveries
      WHERE operation_id=? AND state='pending' AND next_attempt_at<=?`)
    .bind(operationId, now);
  const known = await db
    .prepare("SELECT 1 FROM plugin_deliveries WHERE operation_id=?")
    .bind(operationId)
    .first();
  if (known) return read.first<PluginDelivery>();
  let payload: Awaited<ReturnType<typeof observerPayload>>;
  try {
    payload = await observerPayload(env, item, candidate, plugin.observer, operationId);
  } catch (error) {
    // No row yet: the next pass looks again, for as long as the mail is new.
    logDelivery(item.rawKey, plugin.id, "input_deferred", 0, undefined, safeErrorSummary(error));
    await requestFullScan(db, "mail_observers");
    throw error;
  }
  const none = "none" in payload ? payload.none : null;
  if (none === "input_unavailable") logDelivery(item.rawKey, plugin.id, none, 0);
  const [, opened] = await db.batch<PluginDelivery>([
    insertDelivery(db, plugin, {
      operationId,
      rawKey: item.rawKey,
      rawSha256: item.rawSha256,
      ruleSetId: config.stored.id,
      grantFields: plugin.observer.offerFields,
      payload: "json" in payload ? payload.json : null,
      ended: none
        ? { state: none === "no_sign_in" ? "not_applicable" : "dead", failureCode: none }
        : undefined,
      now,
    }),
    read,
  ]);
  return opened?.results[0] ?? null;
}

/** One try of a delivery that is due; false when none was made. An unknown result (a
 * timeout, a lost connection, an unreadable answer) is retried with the same body, like
 * `retryable_error`. */
async function send(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  plugin: RpcObserver,
  delivery: PluginDelivery,
  runtime: Runtime,
): Promise<boolean> {
  // The body never changes, so one with a field no longer granted cannot be sent again.
  const fields = JSON.parse(delivery.grant_fields_json!) as string[];
  if (!fields.every((field) => (plugin.observer.offerFields as string[]).includes(field))) {
    await endDelivery(db, delivery, "dead", "grant_changed", clock(runtime));
    return true;
  }
  if (!ready(plugin.observer.adapter, transportFor(env, runtime))) return false;
  // Nothing leaves once the plugin is turned off, dispatch is paused, an exclusive owner took
  // the message or may be taking it, or its code is too old.
  const now = clock(runtime);
  const claimed = await claimDelivery(db, plugin, delivery, now, {
    sql: `${ACTIVE_SQL} AND NOT ${STALE_SIGN_IN_SQL}
      AND (EXISTS(SELECT 1 FROM archive_sources s
        WHERE s.raw_key=plugin_deliveries.raw_key AND ${LIVE_SOURCE_SQL}
        AND s.raw_sha256=plugin_deliveries.raw_sha256)
      OR EXISTS(SELECT 1 FROM sms_messages m
        WHERE m.raw_key=plugin_deliveries.raw_key AND m.raw_sha256=plugin_deliveries.raw_sha256))
      AND NOT ${ownerLaneSql("plugin_deliveries.raw_key", `(${TAKEN_SQL} OR o.state IN ('sending','uncertain'))`)}`,
    binds: [config.stored.id, config.stored.id, now - SIGN_IN_KEEP_MS],
  });
  if (!claimed) return false;
  const answer = await plugin.deliver({ env, runtime, delivery });
  const { receivedAt } = (JSON.parse(delivery.payload_json!) as { source: { receivedAt: string } })
    .source;
  const answered = clock(runtime);
  logDelivery(
    delivery.raw_key,
    plugin.id,
    answer.result,
    delivery.attempts + 1,
    answered - Date.parse(receivedAt),
  );
  await recordAnswer(db, plugin, delivery, { result: answer.result }, answered);
  return true;
}

/**
 * Part of the sweep of messages: retries the notifications that are due, ends deliveries that are too
 * old, whose plugin is no longer adopted or whose mail an exclusive owner took, retries the
 * other due ones, and once an hour (or at once after a new rule set, a pause or an unsettled
 * owner) looks for mail of the last day that a plugin wants and has not got.
 *
 * With `rawKey` it does all this for that message alone.
 */
export async function repairPluginDeliveries(
  env: RoutingDispatchEnvironment,
  runtime: Runtime = {},
  rawKey?: string,
) {
  const now = clock(runtime);
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const ofMessage = rawKey === undefined ? "" : "AND raw_key=?";
  const message = rawKey === undefined ? [] : [rawKey];
  const end = (failureCode: string, condition: string, ...values: unknown[]) =>
    db
      .prepare(`UPDATE plugin_deliveries SET state='dead',failure_code=?,payload_json=NULL,
        updated_at=? WHERE state='pending' AND ${condition} ${ofMessage}`)
      .bind(failureCode, now, ...values, ...message)
      .run();
  const counts = {
    expired:
      (await expireSignInDeliveries(db, now)) +
      (await expireDeliveries(db, BUILTIN_PLUGINS, now, rawKey)),
    retried: 0,
    given: 0,
  };
  let config: DispatchConfiguration | null;
  try {
    config = await loadDispatchConfiguration(env);
  } catch {
    return { status: "invalid_config", ...counts };
  }
  if (!config?.stored.enabled) return { status: "disabled", ...counts };
  try {
    counts.retried = await retryNotifications(env, db, config, runtime, rawKey);
  } catch (error) {
    // The next pass tries again, and the observers do not wait for it.
    console.error(
      JSON.stringify({
        event: "plugin_delivery",
        pluginId: TAYORI_WEBHOOK_PLUGIN,
        result: "deferred",
        ...safeErrorSummary(error),
      }),
    );
  }
  const adopted = new Map(adoptedPlugins(config).map((plugin) => [plugin.id, plugin]));
  await end(
    "observer_removed",
    "plugin_id NOT IN (SELECT value FROM json_each(?))",
    // Also a built-in plugin this Worker lacks: the next one may have left its row.
    JSON.stringify([...BUILTIN_PLUGIN_IDS, ...adopted.keys()]),
  );
  if (!adopted.size) return { status: "no_observer", ...counts };
  // What a Worker that stopped left of the last try of one that is not tried for a day.
  counts.expired += await expireDeliveries(
    db,
    [...BUILTIN_PLUGINS, ...adopted.values()],
    now,
    rawKey,
  );
  const external = "plugin_id IN (SELECT value FROM json_each(?))";
  const ids = JSON.stringify([...adopted.keys()]);
  await end(
    "owner_handled",
    `${external} AND ${ownerLaneSql("plugin_deliveries.raw_key", TAKEN_SQL)}`,
    ids,
  );
  const active = await db
    .prepare(`SELECT ${ACTIVE_SQL} AS active`)
    .bind(config.stored.id, config.stored.id)
    .first("active");
  if (active !== 1) {
    await requestFullScan(db, "mail_observers");
    return { status: "inactive", ...counts };
  }
  // A delivery that never left is made again from the manifest that is pinned now, by the
  // full look that a new rule set brings.
  await db
    .prepare(`DELETE FROM plugin_deliveries
      WHERE state='pending' AND attempts=0 AND rule_set_id<? AND ${external} ${ofMessage}`)
    .bind(config.stored.id, ids, ...message)
    .run();

  const transport = transportFor(env, runtime);
  const bound = [...adopted.values()].filter(({ observer }) => ready(observer.adapter, transport));
  const due = await db
    .prepare(`SELECT ${DELIVERY_COLUMNS} FROM plugin_deliveries
      WHERE state='pending' AND next_attempt_at<=? AND ${external}
      ${ofMessage} ORDER BY next_attempt_at LIMIT ?`)
    .bind(
      now,
      JSON.stringify(bound.map((plugin) => plugin.id)),
      ...message,
      POST_ROUTING_LIMITS.batch,
    )
    .all<PluginDelivery>();
  // At once, so that plugins that do not answer cost the pass one timeout, not five.
  const results = await Promise.all(
    due.results.map((delivery) =>
      send(env, db, config, adopted.get(delivery.plugin_id)!, delivery, runtime),
    ),
  );
  counts.retried += results.filter(Boolean).length;
  if (rawKey !== undefined) {
    try {
      await givePostRouting(env, rawKey, runtime, config);
      return { status: "complete", ...counts };
    } catch (error) {
      // A plugin could not be given the message. The others do not wait for it.
      logStageError("mail_observers", "deferred", error);
      return { status: "deferred", ...counts };
    }
  }

  const fingerprint = String(config.stored.id);
  const window = await openScan(db, "mail_observers", fingerprint, now);
  if (!window.full) return { status: "complete", ...counts };
  const mails = await ungiven(db, config, now);
  let left = mails.length > POST_ROUTING_LIMITS.lookLimit;
  for (const key of mails.slice(0, POST_ROUTING_LIMITS.lookLimit)) {
    if (counts.given >= POST_ROUTING_LIMITS.batch) {
      left = true;
      break;
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- At most five mails with an offer each.
      const { status } = await givePostRouting(env, key, runtime, config);
      if (status === "given") counts.given++;
      else if (status === "owner_pending" || status === "inactive") left = true;
    } catch {
      // One mail that cannot be read does not hold the others.
      left = true;
    }
  }
  if (!left) await closeScan(db, "mail_observers", fingerprint, window, now);
  return { status: "complete", ...counts };
}

/** Live mail and SMS of the last day that a plugin adopted by then wants and has not got, and
 * that no exclusive owner took, newest first. */
async function ungiven(db: Session, config: DispatchConfiguration, now: number) {
  const since = new Date(now - DELIVERY_LIMITS.keepMs).toISOString();
  // Keys are `ingest/<UTC day>/<uuid>/raw.eml`; '0' follows '/'.
  const needs = matchNeeds(config);
  const range = [`ingest/${since.slice(0, 10)}/`, "ingest0"];
  const [mails, messages, deliveries, ...adopted] = await db.batch<Record<string, unknown>>([
    db
      .prepare(`SELECT s.raw_key,s.raw_sha256,s.received_at,e.metadata_json,e.attachment_count,
          CASE WHEN ? THEN s.receipt_snapshot END AS receipt_snapshot,
          a.auth_domain,a.dmarc,a.has_code,a.has_sign_in_link,a.sign_in_link_host,a.answers_sent_mail
        FROM archive_sources s
        JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.extractor_version='mime-v1'
        LEFT JOIN routing_auth_domains a ON a.raw_key=s.raw_key AND a.raw_sha256=s.raw_sha256
        WHERE s.raw_key>=? AND s.raw_key<? AND +s.source_kind='email_routing' AND s.notify_events=1
        AND s.raw_state='present' AND s.received_at>? AND e.status='complete'
        AND e.raw_sha256=s.raw_sha256 AND NOT ${ownerLaneSql("s.raw_key", TAKEN_SQL)}
        ORDER BY s.received_at DESC LIMIT ?`)
      .bind(Number(needs.recipient), ...range, since, POST_ROUTING_LIMITS.scanRows),
    db
      .prepare(`SELECT ${SMS_SOURCE_COLUMNS} FROM sms_messages m WHERE m.received_at>?
        AND m.line_number IS NOT NULL AND NOT ${ownerLaneSql("m.raw_key", TAKEN_SQL)}
        ORDER BY m.received_at DESC LIMIT ?`)
      .bind(
        since,
        config.observers.some(({ readsSms }) => readsSms) ? POST_ROUTING_LIMITS.scanRows : 0,
      ),
    db
      .prepare(`SELECT raw_key,plugin_id FROM plugin_deliveries
        WHERE (raw_key>=? AND raw_key<?) OR (raw_key>=? AND raw_key<?)`)
      .bind(...range, `${SMS_PREFIX}${since.slice(0, 10)}/`, "sms0"),
    ...config.observers.map((observer) => db.prepare(ADOPTED_SINCE_SQL).bind(observer.pluginId)),
  ]);
  const given = new Set(deliveries!.results.map((row) => `${row["raw_key"]} ${row["plugin_id"]}`));
  const from = new Map(
    config.observers.map((observer, index) => [
      observer.pluginId,
      adoptedSince(adopted[index]?.results[0]),
    ]),
  );
  const rows = mails!.results as unknown as (StoredFields & {
    received_at: string;
    metadata_json: string;
    attachment_count: number;
  })[];
  const missing = (rawKey: string, receivedAt: string, plugins: readonly RpcObserver[]) =>
    plugins.some(
      (plugin) =>
        Date.parse(receivedAt) >= from.get(plugin.id)! &&
        fresh(plugin, Date.parse(receivedAt), now) &&
        !given.has(`${rawKey} ${plugin.id}`),
    );
  const sms = (messages!.results as unknown as SmsSourceRow[]).filter((row) =>
    missing(row.raw_key, row.received_at, wanted(config, smsItem(row).metadata).plugins),
  );
  const mail = rows.filter((row) => {
    const own = routingMetadata(row);
    if (!own) return false;
    const metadata = storedFields(row, needs);
    // What a match names was never read in this mail: the full look reads and stores it.
    const plugins = metadata
      ? wanted(config, { ...own, ...metadata }).plugins
      : adoptedPlugins(config);
    return missing(row.raw_key, row.received_at, plugins);
  });
  return [...sms, ...mail]
    .sort((a, b) => (a.received_at < b.received_at ? 1 : -1))
    .map(({ raw_key }) => raw_key);
}
