// Dispatch as a whole: which configuration is active, pausing it, its status, and the
// lookup of offers without a known outcome.
import * as v from "valibot";
import { requestFullScan } from "../shared/scan-schedule.ts";
import { dispatchDigest, exchangeOffer, offerAdapterSchema } from "./plugin-offer.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import {
  ATTEMPTED_WEBHOOK,
  MAX_ATTEMPTS,
  logExpiredSignInRows,
  logPluginError,
  saveReceipt,
  signInExpiry,
} from "./routing-dispatch-outbox.ts";
import {
  bindDestinationIdentity,
  credentialIdentity,
  ready,
  snapshotRuntime,
  transportFor,
} from "./routing-dispatch-transport.ts";
import type { OfferReceipt } from "./plugin-offer.ts";
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { Outbox } from "./routing-dispatch-outbox.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "./routing-dispatch-transport.ts";

interface Control {
  revision: number;
  generation: number;
  configuration_sha256: string;
  destination_sha256: string;
  accepting: number;
  paused: number;
}

/** The sources one pass routes, the offers it sends, and the rows one of its reconciliations
 * looks up, at most. */
export const PASS_LIMIT = 3;

const MAX_RECONCILIATIONS = 5;

/** Lower revisions, generation rollback, changed bytes under one revision and a
 * destination change without a generation advance cannot replace `row`. */
function staleAgainst(config: DispatchConfiguration, row: Control): boolean {
  const set = config.stored;
  return (
    set.id < row.revision ||
    set.generation < row.generation ||
    (set.id === row.revision && config.configurationSha256 !== row.configuration_sha256) ||
    (set.generation === row.generation && config.destinationSha256 !== row.destination_sha256)
  );
}

/** A newer desired revision revokes what no attempt has claimed and becomes active at
 * once, never closing offers, when it keeps the generation, and so the destination: a row
 * still in flight or unknown keeps its operation and holds only its own source. A new generation closes
 * offers and cannot activate until all such outcomes have durable receipt reconciliation. */
export async function observe(
  db: D1DatabaseSession,
  config: DispatchConfiguration,
): Promise<"active" | "draining" | "paused" | "stale"> {
  const set = config.stored;
  const [, seeded] = await db.batch<Control>([
    db
      .prepare(`INSERT OR IGNORE INTO routing_dispatch_control(id,revision,generation,configuration_sha256,destination_sha256,accepting)
    VALUES(1,?,?,?,?,?)`)
      .bind(
        set.id,
        set.generation,
        config.configurationSha256,
        config.destinationSha256,
        set.enabled ? 1 : 0,
      ),
    db.prepare("SELECT * FROM routing_dispatch_control WHERE id=1"),
  ]);
  const current = seeded?.results[0];
  if (!current) throw new Error("Dispatch control unavailable");
  if (!set.enabled) {
    // Fenced on the revision: a pass that loaded an older disabled set must not close a
    // newer one that is enabled.
    await db
      .prepare("UPDATE routing_dispatch_control SET accepting=0 WHERE id=1 AND revision<=?")
      .bind(set.id)
      .run();
    return "paused";
  }
  if (staleAgainst(config, current)) return "stale";
  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  if (set.id > current.revision) {
    // Every control statement fences itself: another Worker may have activated a
    // different rule set since `current` was read.
    const replaceable = "revision<? AND (generation<? OR (generation=? AND destination_sha256=?))";
    statements.push(
      // Only a new generation closes acceptance, and keeps it closed while the activation
      // below waits for rows in flight. Within a generation no statement does, so an offer
      // made during a rule change never finds dispatch closed.
      db
        .prepare(
          "UPDATE routing_dispatch_control SET accepting=0 WHERE id=1 AND revision<? AND generation<?",
        )
        .bind(set.id, set.generation),
      // An attempted webhook row stays bound to its generation: it is never revoked
      // and rebuilt for another destination. It ends below once a newer generation
      // is active.
      db
        .prepare(`UPDATE routing_dispatch_outbox SET state='revoked',failure_code='configuration_revoked',updated_at=?
        WHERE state IN ('ready','retry') AND revision<? AND NOT (${ATTEMPTED_WEBHOOK})`)
        .bind(now, set.id),
      db
        .prepare(`UPDATE routing_dispatch_control SET revision=?,generation=?,configuration_sha256=?,destination_sha256=?,accepting=1
        WHERE id=1 AND ${replaceable} AND (generation=? OR NOT EXISTS(SELECT 1 FROM routing_dispatch_outbox
          WHERE state IN ('sending','uncertain')))`)
        .bind(
          set.id,
          set.generation,
          config.configurationSha256,
          config.destinationSha256,
          set.id,
          set.generation,
          set.generation,
          config.destinationSha256,
          set.generation,
        ),
    );
  }
  statements.push(
    // Checked on every observation, not only on the call that activates a newer
    // generation: a row still `sending` during handoff may reach `retry` later. A row
    // a policy ignore revoked could otherwise never be claimed again and would keep
    // its job waiting forever.
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state='dead',failure_code='destination_changed',updated_at=?
    WHERE state IN ('ready','retry','revoked') AND ${ATTEMPTED_WEBHOOK}
    AND generation<(SELECT generation FROM routing_dispatch_control WHERE id=1)`)
      .bind(now),
    db.prepare("SELECT * FROM routing_dispatch_control WHERE id=1"),
  );
  // One transaction: nobody sees dispatch between two of these statements.
  const observed = (await db.batch<Control>(statements)).at(-1);
  const active = observed?.results[0];
  if (active && staleAgainst(config, active)) return "stale";
  if (active?.paused) return "paused";
  return active?.configuration_sha256 === config.configurationSha256 &&
    active.accepting &&
    set.enabled
    ? "active"
    : "draining";
}

/**
 * The observation step of a dispatch pass alone, for a writer of a new rule set (ADR
 * 0020): it moves dispatch to the newest set as a pass would, which waits for rows in
 * flight only when the generation changes, and never clears an operator's drain or pause
 * (the activation route does).
 */
export async function observeRoutingDispatch(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime = {},
): Promise<"active" | "draining" | "paused" | "stale" | "disabled"> {
  const loaded = await loadDispatchConfiguration(env);
  if (!loaded) return "disabled";
  const config = await bindDestinationIdentity(
    loaded,
    transportFor(env, snapshotRuntime(env, runtime)),
  );
  const state = await observe(env.MAIL_CATALOG.withSession("first-primary"), config);
  // A disabled set closes acceptance; that is not an operator's pause.
  return config.stored.enabled ? state : "disabled";
}

export async function drainRoutingDispatch(database: D1Database): Promise<void> {
  await database
    .withSession("first-primary")
    .prepare("UPDATE routing_dispatch_control SET accepting=0,paused=1 WHERE id=1")
    .run();
}

export async function activateRoutingDispatch(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime = {},
): Promise<string> {
  const loaded = await loadDispatchConfiguration(env);
  if (!loaded?.stored.enabled) return "disabled";
  const config = await bindDestinationIdentity(loaded, transportFor(env, runtime));
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const state = await observe(db, config);
  if (state === "draining" || state === "stale") return state;
  const update = await db
    .prepare(`UPDATE routing_dispatch_control SET accepting=1,paused=0 WHERE id=1 AND configuration_sha256=?
    AND NOT EXISTS(SELECT 1 FROM routing_dispatch_outbox WHERE state IN ('sending','uncertain'))`)
    .bind(config.configurationSha256)
    .run();
  if (update.meta.changes === 0) return "draining";
  // Sources that arrived while dispatch was inactive have no job row.
  await requestFullScan(db, "routing_dispatch");
  return "active";
}

/** Administrative receipt recording requires authenticated operator wiring plus
 * externally verified owner evidence. It is not exposed to mail/model callers. */
export async function recordRoutingDispatchReceipt(
  database: D1Database,
  receipt: OfferReceipt,
): Promise<void> {
  const db = database.withSession("first-primary");
  const row = await db
    .prepare("SELECT * FROM routing_dispatch_outbox WHERE operation_id=? AND state='uncertain'")
    .bind(receipt.operationId)
    .first<Outbox>();
  if (
    !row ||
    !["handled", "not_applicable", "rejected", "not_found", "retryable_error"].includes(
      receipt.result,
    ) ||
    (["not_found", "retryable_error"].includes(receipt.result) &&
      row.attempt_expires_at > Date.now())
  )
    throw new Error("Invalid routing receipt");
  const adapter = v.parse(offerAdapterSchema, JSON.parse(row.adapter_json) as unknown);
  if (adapter.kind === "webhook" && !["handled", "rejected"].includes(receipt.result))
    throw new Error("Webhook outcome requires verified evidence");
  if (!(await saveReceipt(db, row, receipt, Date.now(), undefined, adapter.kind === "webhook")))
    throw new Error("Routing receipt no longer current");
}

export async function routingDispatchStatus(database: D1Database) {
  const db = database.withSession("first-primary");
  const observed = await db
    .prepare(
      "SELECT revision,generation,accepting,paused,destination_sha256 FROM routing_dispatch_control WHERE id=1",
    )
    .first<{
      revision: number;
      generation: number;
      accepting: number;
      paused: number;
      destination_sha256: string;
    }>();
  const mode = !observed
    ? "unobserved"
    : observed.destination_sha256 === (await dispatchDigest("null"))
      ? "owner_only"
      : "configured_destination";
  const control = observed
    ? {
        revision: observed.revision,
        generation: observed.generation,
        accepting: observed.accepting,
        paused: observed.paused,
      }
    : null;
  const counts = await db
    .prepare("SELECT state,COUNT(*) AS count FROM routing_dispatch_outbox GROUP BY state")
    .all<{ state: string; count: number }>();
  const held = await db
    .prepare(`SELECT operation_id,request_sha256,lane,generation,state,failure_code FROM routing_dispatch_outbox
    WHERE state IN ('dead','rejected','uncertain') ORDER BY updated_at,operation_id LIMIT 20`)
    .all();
  const heldJobs = await db
    .prepare(`SELECT raw_key,state,failure_code,revision FROM routing_dispatch_jobs
    WHERE state IN ('held','dead') ORDER BY updated_at,raw_key LIMIT 20`)
    .all();
  const jobCounts = await db
    .prepare(
      "SELECT state,failure_code,COUNT(*) AS count FROM routing_dispatch_jobs GROUP BY state,failure_code",
    )
    .all();
  return {
    mode,
    control,
    counts: counts.results,
    held: held.results,
    heldJobs: heldJobs.results,
    jobCounts: jobCounts.results,
  };
}

export async function reconcileRoutingDispatch(
  env: RoutingDispatchEnvironment,
  runtime: RoutingDispatchRuntime = {},
  rawKey?: string,
) {
  runtime = snapshotRuntime(env, runtime);
  const now = runtime.now?.() ?? Date.now();
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const transport = transportFor(env, runtime);
  // One batch, one round trip: D1 runs the statements in order, in one transaction.
  const sweep = await db.batch<Outbox>([
    // A signed webhook resend reuses its `webhook-id`, so an interrupted attempt is
    // retried rather than held for manual reconciliation.
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state=CASE WHEN attempts>=? THEN 'dead' ELSE 'retry' END,
    failure_code=CASE WHEN attempts>=? THEN 'retry_exhausted' ELSE 'interrupted_attempt' END,
    lease_token=NULL,lease_until=0,next_attempt_at=?,updated_at=? WHERE state='sending' AND lease_until<=?
    AND json_extract(adapter_json,'$.kind')='webhook' AND (? IS NULL OR raw_key=?)`)
      .bind(MAX_ATTEMPTS, MAX_ATTEMPTS, now, now, now, rawKey ?? null, rawKey ?? null),
    db
      .prepare(`UPDATE routing_dispatch_outbox SET state='uncertain',failure_code='interrupted_attempt',lease_token=NULL,
    lease_until=0 WHERE operation_id IN (SELECT operation_id FROM routing_dispatch_outbox
      WHERE state='sending' AND lease_until<=? AND (? IS NULL OR raw_key=?) ORDER BY lease_until,operation_id LIMIT ?)
    RETURNING raw_key,lane,target_id,attempts`)
      .bind(now, rawKey ?? null, rawKey ?? null, PASS_LIMIT),
    // After the interrupted attempts above became `uncertain`, so they are scrubbed now.
    ...signInExpiry(db, now),
    db
      .prepare(`SELECT * FROM routing_dispatch_outbox WHERE state='uncertain' AND lease_until<=?
    AND next_attempt_at<=? AND attempt_expires_at<=? AND reconciliation_attempts<? AND (? IS NULL OR raw_key=?)
    ORDER BY next_attempt_at,operation_id LIMIT ?`)
      .bind(now, now, now, MAX_RECONCILIATIONS, rawKey ?? null, rawKey ?? null, PASS_LIMIT),
  ]);
  for (const row of (sweep[1]?.results ?? []) as {
    raw_key: string;
    lane: string;
    target_id: string;
    attempts: number;
  }[]) {
    if (row.lane.startsWith("owner:"))
      logPluginError({
        rawKey: row.raw_key,
        pluginId: row.target_id,
        failureCode: "interrupted_attempt",
        state: "uncertain",
        attempts: row.attempts,
      });
  }
  logExpiredSignInRows(sweep[2]);
  const rows = sweep.at(-1);
  if (!rows) throw new Error("Dispatch reconciliation unavailable");
  let checked = 0;
  for (const row of rows.results) {
    const adapter = v.parse(offerAdapterSchema, JSON.parse(row.adapter_json) as unknown);
    if (adapter.kind === "webhook") {
      // oxlint-disable-next-line no-await-in-loop -- Generic providers have no status contract and require verified manual reconciliation.
      await db
        .prepare(
          "UPDATE routing_dispatch_outbox SET failure_code='manual_reconciliation_required',next_attempt_at=? WHERE operation_id=? AND state='uncertain'",
        )
        .bind(Number.MAX_SAFE_INTEGER, row.operation_id)
        .run();
      continue;
    }
    if (!ready(adapter, transport)) continue;
    // The old operation must be queried using its original account credential,
    // never a new token repurposed under the same reference.
    // oxlint-disable-next-line no-await-in-loop -- At most three local credential fingerprints per reconciliation.
    if ((await credentialIdentity(adapter, transport)) !== row.credential_sha256) {
      // oxlint-disable-next-line no-await-in-loop -- Fail closed without sending even an identity/hash status request.
      await db
        .prepare(
          `UPDATE routing_dispatch_outbox
          SET failure_code=CASE WHEN failure_code='owner_settle_timeout' THEN 'owner_settle_timeout' ELSE 'credentials_changed' END,
              next_attempt_at=?
          WHERE operation_id=? AND state='uncertain'`,
        )
        .bind(now + 60_000, row.operation_id)
        .run();
      continue;
    }
    const token = crypto.randomUUID();
    // oxlint-disable-next-line no-await-in-loop -- Sequential leases cap reconciliation fan-out.
    const lease = await db
      .prepare(`UPDATE routing_dispatch_outbox SET lease_token=?,lease_until=?,reconciliation_attempts=reconciliation_attempts+1
      WHERE operation_id=? AND state='uncertain' AND lease_until<=?`)
      .bind(token, now + 30_000, row.operation_id, now)
      .run();
    if (lease.meta.changes === 0) continue;
    checked++;
    // Status carries only stable operation identity and request hash, never new mail fields.
    // oxlint-disable-next-line no-await-in-loop -- One authenticated, bounded status call per lease.
    const receipt = await exchangeOffer(
      adapter,
      transport,
      row.operation_id,
      row.request_sha256,
      "",
      true,
    );
    // oxlint-disable-next-line no-await-in-loop -- Persist each result before advancing the bounded batch.
    await saveReceipt(db, row, receipt, now, token);
    if (receipt.result === "uncertain") {
      const exhausted = row.reconciliation_attempts + 1 >= MAX_RECONCILIATIONS;
      // oxlint-disable-next-line no-await-in-loop -- Exhausted ambiguity stops subsequent exclusive offers while allowing ordinary routing.
      const recorded = await db
        .prepare(
          `UPDATE routing_dispatch_outbox
          SET failure_code=CASE WHEN ?=1 THEN 'reconciliation_exhausted'
            WHEN failure_code='owner_settle_timeout' THEN 'owner_settle_timeout'
            ELSE 'outcome_uncertain' END,
              next_attempt_at=?
          WHERE operation_id=? AND state='uncertain'`,
        )
        .bind(
          exhausted ? 1 : 0,
          exhausted ? Number.MAX_SAFE_INTEGER : now + 60_000,
          row.operation_id,
        )
        .run();
      if (exhausted && recorded.meta.changes > 0 && row.lane.startsWith("owner:"))
        logPluginError({
          rawKey: row.raw_key,
          pluginId: row.target_id,
          failureCode: "reconciliation_exhausted",
          state: "uncertain",
          attempts: row.attempts,
        });
    }
  }
  return { checked };
}
