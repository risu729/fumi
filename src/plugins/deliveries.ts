/** The one table of what plugins are given, `plugin_deliveries` (migration 0085), and the
 * log line of each try. */
import type { SafeErrorSummary } from "../shared/error-summary.ts";
import { PLUGIN_RETRIES, type PluginAnswer, type RoutingPlugin } from "./plugin.ts";

export const DELIVERIES = {
  /** A delivery is given up this long after it was made, and its body is dropped. */
  keepMs: 24 * 60 * 60_000,
  /** A try that is never repeated counts as lost when it has not ended after this. */
  lostMs: 5 * 60_000,
} as const;

type Session = D1DatabaseSession;
/** The retry policy and the name are all that the table reads of a plugin. */
type Plugin = Pick<RoutingPlugin, "id" | "retry">;

export interface PluginDelivery {
  operation_id: string;
  raw_key: string;
  plugin_id: string;
  grant_fields_json: string | null;
  payload_json: string | null;
  request_sha256: string | null;
  attempts: number;
}
export const DELIVERY_COLUMNS =
  "operation_id,raw_key,plugin_id,grant_fields_json,payload_json,request_sha256,attempts";

interface NewDelivery {
  operationId: string;
  rawKey: string;
  rawSha256: string;
  ruleSetId: number | null;
  grantFields?: readonly string[];
  payload?: string | null;
  requestSha256?: string | null;
  dedupeKey?: string | null;
  facts?: PluginAnswer["facts"];
  /** Why there is nothing to deliver; the row then only records that. */
  deadCode?: string | undefined;
  now: number;
}

/**
 * Inserts a delivery, unless the source or one with the same `dedupeKey` has one for this
 * plugin: `meta.changes` is then 0. One that is never retried is inserted with its only try
 * claimed, so whoever inserts the row makes it.
 */
export function insertDelivery(db: Session, plugin: Plugin, delivery: NewDelivery) {
  const { now } = delivery;
  const once = plugin.retry === "none";
  return db
    .prepare(`INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,
      grant_fields_json,payload_json,request_sha256,dedupe_key,state,failure_code,attempts,
      next_attempt_at,result_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`)
    .bind(
      delivery.operationId,
      delivery.rawKey,
      delivery.rawSha256,
      plugin.id,
      delivery.ruleSetId,
      delivery.grantFields ? JSON.stringify(delivery.grantFields) : null,
      delivery.payload ?? null,
      delivery.requestSha256 ?? null,
      delivery.dedupeKey ?? null,
      delivery.deadCode ? "dead" : "pending",
      delivery.deadCode ?? null,
      once ? 1 : 0,
      once ? now + DELIVERIES.lostMs : now,
      delivery.facts ? JSON.stringify(delivery.facts) : null,
      now,
      now,
    );
}

/** Takes the next try of a delivery that is due, when `guard` holds too; it may name the
 * row as `plugin_deliveries`. The claim makes this try the only one until the next is due. */
export async function claimDelivery(
  db: Session,
  plugin: Plugin,
  delivery: PluginDelivery,
  now: number,
  guard: { sql: string; values: unknown[] },
): Promise<boolean> {
  const delays = PLUGIN_RETRIES[plugin.retry];
  const attempts = delivery.attempts + 1;
  const delay = delays[Math.min(attempts, delays.length) - 1] ?? DELIVERIES.lostMs;
  const due = "operation_id=? AND state='pending' AND attempts=? AND next_attempt_at<=?";
  const claimed = await db
    .prepare(`UPDATE plugin_deliveries SET attempts=attempts+1,next_attempt_at=?,updated_at=?
      WHERE ${due} AND ${guard.sql}`)
    .bind(now + delay, now, delivery.operation_id, delivery.attempts, now, ...guard.values)
    .run();
  if (claimed.meta.changes > 0) return true;
  // Behind the other due deliveries, unless another Worker has made this try.
  await db
    .prepare(`UPDATE plugin_deliveries SET next_attempt_at=? WHERE ${due}`)
    .bind(now + (delays[0] ?? DELIVERIES.lostMs), delivery.operation_id, delivery.attempts, now)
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
 * to its next try, if the plugin has one. */
export async function recordAnswer(
  db: Session,
  plugin: Plugin,
  delivery: Pick<PluginDelivery, "operation_id">,
  { result, facts }: PluginAnswer,
  now: number,
): Promise<"ended" | "retry"> {
  if (result === "handled" || result === "not_applicable" || result === "rejected") {
    await endDelivery(db, delivery, result, null, now, facts);
    return "ended";
  }
  const failureCode = result === "retryable_error" ? "retryable_error" : "outcome_uncertain";
  if (!PLUGIN_RETRIES[plugin.retry].length) {
    await endDelivery(db, delivery, "dead", failureCode, now, facts);
    return "ended";
  }
  await db
    .prepare("UPDATE plugin_deliveries SET failure_code=? WHERE operation_id=? AND state='pending'")
    .bind(failureCode, delivery.operation_id)
    .run();
  return "retry";
}

/** Ends what is too old, and what a Worker that stopped left of a try that is never
 * repeated. Mail text leaves D1 after a day even while the configuration cannot be read. */
export async function expireDeliveries(
  db: Session,
  onceOnly: readonly string[],
  now: number,
): Promise<number> {
  const end = (failureCode: string, condition: string, ...values: unknown[]) =>
    db
      .prepare(`UPDATE plugin_deliveries SET state='dead',failure_code=?,payload_json=NULL,
        updated_at=? WHERE state='pending' AND ${condition} RETURNING raw_key,plugin_id,attempts`)
      .bind(failureCode, now, ...values);
  const [lost, expired] = await db.batch<
    Pick<PluginDelivery, "raw_key" | "plugin_id" | "attempts">
  >([
    end(
      "outcome_uncertain",
      "next_attempt_at<=? AND plugin_id IN (SELECT value FROM json_each(?))",
      now,
      JSON.stringify(onceOnly),
    ),
    end("retry_expired", "created_at<=?", now - DELIVERIES.keepMs),
  ]);
  for (const row of lost!.results)
    logDelivery(row.raw_key, row.plugin_id, "uncertain", row.attempts);
  for (const row of expired!.results)
    logDelivery(row.raw_key, row.plugin_id, "retry_expired", row.attempts);
  return lost!.results.length + expired!.results.length;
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
