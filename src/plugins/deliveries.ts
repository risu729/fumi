/** The one table of what plugins are given, `plugin_deliveries` (migration 0085), and the
 * log line of each try. */
import type { SafeErrorSummary } from "../shared/error-summary.ts";
import { SIGN_IN_KEEP_MS, SIGN_IN_ROW_SQL } from "../routing/routing-dispatch-outbox.ts";
import type { SqlCondition } from "../routing/routing-notification.ts";
import {
  PLUGIN_RETRY_LIMITS,
  PLUGIN_TRY_LIMITS,
  type PluginAnswer,
  type RoutingPlugin,
} from "./plugin.ts";

export const DELIVERY_LIMITS = {
  /** A delivery is given up this long after it was made, and its body is dropped.
   * Choice: ADR 0031. It is the longest that text of a mail stays in D1 for a plugin. */
  keepMs: 24 * 60 * 60_000,
  /** A try that is never repeated counts as lost when it has not ended after this.
   * From: a push takes `WEB_PUSH_LIMITS.requestMs` (10 s) at most, for devices at once. */
  lostMs: 5 * 60_000,
  /** A try under way keeps its body this long.
   * From: well above the 5 s that a plugin has to answer (`OWNER_TIMEOUT_MS`). */
  tryMs: 60_000,
} as const;

/** A delivery that may still be sent although its code and links are to leave D1 by now
 * (ADR 0014 decision 9). Takes the time `SIGN_IN_KEEP_MS` ago. */
export const STALE_SIGN_IN_SQL = `(${SIGN_IN_ROW_SQL} AND created_at<=?)`;

type Session = D1DatabaseSession;
/** The retry policy and the name are all that the table reads of a plugin. */
type Plugin = Pick<RoutingPlugin, "id" | "retry">;

export interface PluginDelivery {
  operation_id: string;
  raw_key: string;
  plugin_id: string;
  grant_fields_json: string | null;
  payload_json: string | null;
  attempts: number;
}
export const DELIVERY_COLUMNS =
  "operation_id,raw_key,plugin_id,grant_fields_json,payload_json,attempts";

interface NewDelivery {
  operationId: string;
  rawKey: string;
  rawSha256: string;
  ruleSetId: number | null;
  grantFields?: readonly string[];
  payload?: string | null;
  dedupeKey?: string | null;
  facts?: PluginAnswer["facts"];
  /** With its first try claimed, so that whoever inserts the row makes it. */
  claimed?: boolean;
  /** Why there is nothing to deliver; the row then only records that. */
  ended?: { state: "dead" | "not_applicable"; failureCode: string } | undefined;
  now: number;
  /** Inserts only while this holds too. */
  condition?: SqlCondition;
}

/**
 * Inserts a delivery, unless the source or one with the same `dedupeKey` has one for this
 * plugin: `meta.changes` is then 0.
 */
export function insertDelivery(db: Session, plugin: Plugin, delivery: NewDelivery) {
  const { now, claimed = false } = delivery;
  return db
    .prepare(`INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,
      grant_fields_json,payload_json,dedupe_key,state,failure_code,attempts,
      next_attempt_at,result_json,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
      WHERE ${delivery.condition?.sql ?? "TRUE"}
      ON CONFLICT DO NOTHING`)
    .bind(
      delivery.operationId,
      delivery.rawKey,
      delivery.rawSha256,
      plugin.id,
      delivery.ruleSetId,
      delivery.grantFields ? JSON.stringify(delivery.grantFields) : null,
      delivery.payload ?? null,
      delivery.dedupeKey ?? null,
      delivery.ended?.state ?? "pending",
      delivery.ended?.failureCode ?? null,
      claimed ? 1 : 0,
      claimed ? now + DELIVERY_LIMITS.lostMs : now,
      delivery.facts ? JSON.stringify(delivery.facts) : null,
      now,
      now,
      ...(delivery.condition?.binds ?? []),
    );
}

/** Takes the next try of a delivery that is due, when `guard` holds too; it may name the
 * row as `plugin_deliveries`. The claim makes this try the only one until the next is due.
 * `failure_code` is NULL while a try is under way. */
export async function claimDelivery(
  db: Session,
  plugin: Plugin,
  delivery: PluginDelivery,
  now: number,
  guard: SqlCondition,
): Promise<boolean> {
  // The last try was made: `expireDeliveries` ends the delivery when its answer is overdue.
  if (delivery.attempts >= PLUGIN_TRY_LIMITS[plugin.retry]) return false;
  const delays = PLUGIN_RETRY_LIMITS[plugin.retry];
  const attempts = delivery.attempts + 1;
  const delay = delays[Math.min(attempts, delays.length) - 1] ?? DELIVERY_LIMITS.lostMs;
  const due = "operation_id=? AND state='pending' AND attempts=? AND next_attempt_at<=?";
  const claimed = await db
    .prepare(`UPDATE plugin_deliveries SET attempts=attempts+1,failure_code=NULL,
      next_attempt_at=?,updated_at=?
      WHERE ${due} AND ${guard.sql}`)
    .bind(now + delay, now, delivery.operation_id, delivery.attempts, now, ...guard.binds)
    .run();
  if (claimed.meta.changes > 0) return true;
  // Behind the other due deliveries, unless another Worker has made this try.
  await db
    .prepare(`UPDATE plugin_deliveries SET next_attempt_at=? WHERE ${due}`)
    .bind(
      now + (delays[0] ?? DELIVERY_LIMITS.lostMs),
      delivery.operation_id,
      delivery.attempts,
      now,
    )
    .run();
  return false;
}

/** Ends a delivery and drops its body. */
export const endDelivery = (
  db: Session,
  delivery: Pick<PluginDelivery, "operation_id">,
  state: string,
  failureCode: string | null,
  now: number,
  facts?: PluginAnswer["facts"],
) =>
  db
    .prepare(`UPDATE plugin_deliveries SET state=?,failure_code=?,payload_json=NULL,updated_at=?,
      result_json=COALESCE(?,result_json) WHERE operation_id=? AND state='pending'`)
    .bind(state, failureCode, now, facts ? JSON.stringify(facts) : null, delivery.operation_id)
    .run();

/** Records the answer to a claimed try: a final one ends the delivery, and another leaves it
 * to its next try, if the plugin has one. `attempts` are the tries made before this one. */
export async function recordAnswer(
  db: Session,
  plugin: Plugin,
  delivery: Pick<PluginDelivery, "operation_id" | "attempts">,
  { result, facts }: PluginAnswer,
  now: number,
): Promise<"ended" | "exhausted" | "retry"> {
  if (result === "handled" || result === "not_applicable" || result === "rejected") {
    await endDelivery(db, delivery, result, null, now, facts);
    return "ended";
  }
  const failureCode = result === "retryable_error" ? "retryable_error" : "outcome_uncertain";
  if (!PLUGIN_RETRY_LIMITS[plugin.retry].length) {
    await endDelivery(db, delivery, "dead", failureCode, now, facts);
    return "ended";
  }
  if (delivery.attempts + 1 >= PLUGIN_TRY_LIMITS[plugin.retry]) {
    await endDelivery(db, delivery, "dead", "retry_exhausted", now, facts);
    return "exhausted";
  }
  await db
    .prepare("UPDATE plugin_deliveries SET failure_code=? WHERE operation_id=? AND state='pending'")
    .bind(failureCode, delivery.operation_id)
    .run();
  return "retry";
}

/** Ends the deliveries whose codes and links are 15 minutes old, as `signInExpiry` does an
 * owner's offers. One whose try is under way is left to its answer, and to the next pass. */
export async function expireSignInDeliveries(db: Session, now: number): Promise<number> {
  const { results } = await db
    .prepare(`UPDATE plugin_deliveries SET state='dead',failure_code='sign_in_expired',
      payload_json=NULL,updated_at=? WHERE state='pending' AND ${STALE_SIGN_IN_SQL}
        AND NOT (attempts>0 AND failure_code IS NULL AND updated_at>?)
      RETURNING raw_key,plugin_id,attempts`)
    .bind(now, now - SIGN_IN_KEEP_MS, now - DELIVERY_LIMITS.tryMs)
    .all<Pick<PluginDelivery, "raw_key" | "plugin_id" | "attempts">>();
  for (const row of results)
    logDelivery(row.raw_key, row.plugin_id, "sign_in_expired", row.attempts);
  return results.length;
}

/** Ends what is too old, and what a Worker that stopped left of a last try. Mail text leaves D1
 * after a day even while the configuration cannot be read. */
export async function expireDeliveries(
  db: Session,
  plugins: readonly Plugin[],
  now: number,
  /** Only this message's. */
  rawKey?: string,
): Promise<number> {
  const ids = (retry: Plugin["retry"]) =>
    JSON.stringify(plugins.filter((plugin) => plugin.retry === retry).map(({ id }) => id));
  const end = (failureCode: string, condition: string, ...values: unknown[]) =>
    db
      .prepare(`UPDATE plugin_deliveries SET state='dead',failure_code=?,payload_json=NULL,
        updated_at=? WHERE state='pending' AND ${condition}
        ${rawKey === undefined ? "" : "AND raw_key=?"} RETURNING raw_key,plugin_id,attempts`)
      .bind(failureCode, now, ...values, ...(rawKey === undefined ? [] : [rawKey]));
  const listed = "plugin_id IN (SELECT value FROM json_each(?))";
  const [lost, exhausted, expired] = await db.batch<
    Pick<PluginDelivery, "raw_key" | "plugin_id" | "attempts">
  >([
    end("outcome_uncertain", `next_attempt_at<=? AND attempts>0 AND ${listed}`, now, ids("none")),
    end(
      "retry_exhausted",
      `next_attempt_at<=? AND attempts>=? AND ${listed}`,
      now,
      PLUGIN_TRY_LIMITS.short,
      ids("short"),
    ),
    end(
      "retry_expired",
      `created_at<=? AND NOT ${listed}`,
      now - DELIVERY_LIMITS.keepMs,
      ids("short"),
    ),
  ]);
  for (const row of lost!.results)
    logDelivery(row.raw_key, row.plugin_id, "uncertain", row.attempts);
  for (const row of exhausted!.results)
    logDelivery(row.raw_key, row.plugin_id, "retry_exhausted", row.attempts);
  for (const row of expired!.results)
    logDelivery(row.raw_key, row.plugin_id, "retry_expired", row.attempts);
  return lost!.results.length + exhausted!.results.length + expired!.results.length;
}

/** One line for each answer. The key's third part is the ingest ID, not mail content. */
export function logDelivery(
  rawKey: string,
  pluginId: string,
  result: string,
  attempts: number,
  elapsedMs?: number,
  diagnostic?: SafeErrorSummary,
) {
  const ok = result === "handled" || result === "not_applicable";
  const failureCode =
    result === "rejected"
      ? "adapter_rejected"
      : result === "uncertain"
        ? "outcome_uncertain"
        : result;
  const line = JSON.stringify({
    event: "plugin_delivery",
    mode: "observer",
    ingestId: rawKey.split("/")[2] ?? "",
    pluginId,
    result,
    ...(ok ? {} : { failureCode }),
    attempts,
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
    ...(diagnostic ?? {}),
  });
  if (ok) console.log(line);
  else console.error(line);
}
