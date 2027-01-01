/**
 * Copies of new live mail for adopted observers
 * ([ADR 0031](../../docs/adr/0031-give-observers-a-copy-of-mail.md);
 * [routing dispatch: observers](../../docs/routing-dispatch.md#observers)).
 *
 * An observer is a plugin whose pinned manifest has `mode: "observer"`. It gets the same
 * offer as an exclusive owner, over the same kind of binding, but its answer decides
 * nothing: this module reads what routing wrote and keeps its rows in
 * `mail_observer_copies`, which routing, the push and the mail state never read.
 *
 * Runs as a Workflow step beside routing. A mail an exclusive owner may still take is
 * asked about again later, and one an owner handled is never copied. The scheduled pass
 * retries what is due and looks once an hour for mail the step left. Only fixed states,
 * counts, IDs, and sanitized error summaries (`safeErrorSummary`) are logged.
 */
import { canonicalOfferJson, dispatchDigest, exchangeOffer } from "./plugin-offer.ts";
import { safeErrorSummary, type SafeErrorSummary } from "../shared/error-summary.ts";
import { routingSignals } from "./routing-auth.ts";
import { loadDispatchConfiguration } from "./routing-dispatch-config.ts";
import type { DispatchConfiguration, DispatchOwner } from "./routing-dispatch-config.ts";
import { GrantUnavailableError, projectedInput } from "./routing-dispatch-input.ts";
import { routingOperationId } from "./routing-dispatch-outbox.ts";
import { LIVE_SOURCE_SQL, liveMailSource, routingMetadata } from "./routing-dispatch-source.ts";
import { ready, transportFor } from "./routing-dispatch-transport.ts";
import type { RoutingDispatchSource } from "./routing-dispatch-source.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "./routing-dispatch-transport.ts";
import type { RoutingMetadata, ShadowCandidate } from "./routing.ts";
import { closeScan, openScan, requestFullScan } from "../shared/scan-schedule.ts";

export const MAIL_OBSERVERS = {
  /** Mail received longer ago is never copied, and a copy is given up this long after it
   * was made. */
  keepMs: 24 * 60 * 60_000,
  /** Waits after each try without an answer that ends the copy; the last one repeats. The
   * scheduled pass makes the retries, so each is up to five minutes later. */
  retryDelaysMs: [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 60 * 60_000],
  /** Copies one scheduled pass retries, and mails it copies for the first time. */
  batch: 5,
  /** Mails one scheduled pass looks at in full, each some ten D1 queries. */
  lookLimit: 20,
  /** Live mails the hourly look reads, newest first. */
  scanRows: 1000,
  /** The largest request body, as for an owner's offer. */
  payloadBytes: 32 * 1024,
} as const;

export type MailCopyStatus =
  /** Not a complete new live mail, or no enabled observer matches it. */
  | "none"
  /** Dispatch is off, paused or moving to a newer rule set: nothing leaves fumi. */
  | "inactive"
  /** An exclusive owner of the mail has not settled yet: ask again later. */
  | "owner_pending"
  /** An exclusive owner handled the mail, or may have: its answer was lost and asking for
   * it again was given up. */
  | "owner_handled"
  /** Every matching observer has its row; one without an answer is retried by schedule. */
  | "copied";

type Runtime = Pick<RoutingDispatchRuntime, "transport" | "now">;
type Session = D1DatabaseSession;

interface Copy {
  operation_id: string;
  raw_key: string;
  plugin_id: string;
  grant_fields_json: string;
  payload_json: string;
  request_sha256: string;
  attempts: number;
}

/** Owner lane states after which the owner can no longer handle the mail. */
const PASSED_LANE = new Set(["not_applicable", "rejected", "dead"]);
/** Lanes an owner may still act on, until routing went on without it: it does not offer a
 * decided mail again. */
const UNSENT_LANE = new Set(["ready", "retry", "revoked"]);
/** Job states in which routing is done with the mail and offers it to nobody again. */
const DECIDED_JOB = new Set(["ignored", "complete", "dead"]);

/** An owner lane `o` that rules a copy out for good. */
const TAKEN_SQL = `(o.state='handled'
  OR (o.state='uncertain' AND o.failure_code='reconciliation_exhausted'))`;
const ownerLanes = (rawKey: string, condition: string) =>
  `EXISTS(SELECT 1 FROM routing_dispatch_outbox o WHERE o.raw_key=${rawKey}
    AND o.lane LIKE 'owner:%' AND ${condition})`;

const clock = (runtime: Runtime) => runtime.now?.() ?? Date.now();

/** The enabled observers whose manifest matches the mail. */
function matchingObservers(config: DispatchConfiguration, metadata: RoutingMetadata) {
  // Only the candidates are read, and a manifest's match has no expiry.
  const { candidates } = config.router.evaluate(metadata, "live", null);
  const observers = candidates.flatMap((candidate) => {
    const observer = config.observers.find((entry) => entry.pluginId === candidate.pluginId);
    return observer ? [{ candidate, observer }] : [];
  });
  return { candidates, observers };
}

/** Whether dispatch runs exactly this rule set now; takes its ID and configuration hash. */
const ACTIVE_SQL = `(SELECT max(id) FROM routing_rule_sets)=?
  AND EXISTS(SELECT 1 FROM routing_dispatch_control c WHERE c.id=1 AND c.accepting=1
    AND c.paused=0 AND c.configuration_sha256=?)`;

/** When the observer was adopted: the time of the oldest rule set since which every one
 * has been enabled with the plugin enabled in it as an observer. Mail received before is
 * past mail. */
const ADOPTED_SINCE_SQL = `SELECT MIN(created_at) AS since FROM routing_rule_sets
  WHERE id>COALESCE((SELECT MAX(s.id) FROM routing_rule_sets s WHERE s.enabled=0
    OR NOT EXISTS(SELECT 1 FROM routing_owners o
      WHERE o.rule_set_id=s.id AND o.plugin_id=? AND o.enabled=1
      AND json_extract(o.manifest_json,'$.mode')='observer')),0)`;

const adoptedSince = (row: Record<string, unknown> | undefined) =>
  typeof row?.["since"] === "number" ? row["since"] : Number.POSITIVE_INFINITY;

/** Gives one live mail to each observer that matches it and has no copy yet. */
export async function copyToObservers(
  env: RoutingDispatchEnvironment,
  rawKey: string,
  runtime: Runtime = {},
  /** The newest rule set, when the caller has read it. */
  loaded?: DispatchConfiguration,
): Promise<{ status: MailCopyStatus }> {
  const config = loaded ?? (await loadDispatchConfiguration(env));
  if (!config?.artifact.enabled || !config.observers.length) return { status: "none" };
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const item = await liveMailSource(db, rawKey);
  const received = item?.receivedAt ? Date.parse(item.receivedAt) : Number.NaN;
  const now = clock(runtime);
  if (!item || !(received > now - MAIL_OBSERVERS.keepMs)) return { status: "none" };
  const { candidates, observers } = matchingObservers(config, item.metadata);
  if (!observers.length) return { status: "none" };

  const [active, lanes, jobs, ...adopted] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT ${ACTIVE_SQL} AS active`).bind(config.stored.id, config.configurationSha256),
    db
      .prepare(
        `SELECT o.lane,o.state,${TAKEN_SQL} AS taken FROM routing_dispatch_outbox o
          WHERE o.raw_key=? AND o.lane LIKE 'owner:%'`,
      )
      .bind(rawKey),
    db.prepare("SELECT state FROM routing_dispatch_jobs WHERE raw_key=?").bind(rawKey),
    ...observers.map(({ observer }) => db.prepare(ADOPTED_SINCE_SQL).bind(observer.pluginId)),
  ]);
  const due = observers.filter((_, index) => received >= adoptedSince(adopted[index]?.results[0]));
  if (!due.length) return { status: "none" };

  const owners = lanes!.results as { lane: string; state: string; taken: number }[];
  if (owners.some((lane) => lane.taken === 1)) return { status: "owner_handled" };
  if (active!.results[0]?.["active"] !== 1) {
    await requestFullScan(db, "mail_observers");
    return { status: "inactive" };
  }
  const decided = DECIDED_JOB.has(String(jobs!.results[0]?.["state"]));
  const waiting =
    owners.some(
      (lane) => !PASSED_LANE.has(lane.state) && !(decided && UNSENT_LANE.has(lane.state)),
    ) ||
    (!decided &&
      candidates.some(
        (candidate) =>
          candidate.mode === "exclusive" &&
          !owners.some((lane) => lane.lane === `owner:${candidate.pluginId}`),
      ));
  if (waiting) {
    await requestFullScan(db, "mail_observers");
    return { status: "owner_pending" };
  }
  await Promise.all(
    due.map(async ({ candidate, observer }) => {
      const copy = await openCopy(env, db, config, item, candidate, observer, now);
      if (copy) await send(env, db, config, observer, copy, runtime);
    }),
  );
  return { status: "copied" };
}

/** Builds the copy's row, or reads the one that is there; null when it needs no try now. */
async function openCopy(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  item: RoutingDispatchSource,
  candidate: ShadowCandidate,
  observer: DispatchOwner,
  now: number,
): Promise<Copy | null> {
  const operationId = await routingOperationId(item.rawKey, `observer:${observer.pluginId}`);
  const read = db
    .prepare(`SELECT operation_id,raw_key,plugin_id,grant_fields_json,payload_json,request_sha256,attempts
      FROM mail_observer_copies WHERE operation_id=? AND state='pending' AND next_attempt_at<=?`)
    .bind(operationId, now);
  const known = await db
    .prepare("SELECT 1 FROM mail_observer_copies WHERE operation_id=?")
    .bind(operationId)
    .first();
  if (known) return read.first<Copy>();
  let input: Record<string, unknown> | null;
  try {
    input = await copyInput(env, item, observer);
  } catch (error) {
    // No row yet: the next pass looks again, for as long as the mail is new.
    log(item.rawKey, observer.pluginId, "input_deferred", 0, undefined, safeErrorSummary(error));
    await requestFullScan(db, "mail_observers");
    throw error;
  }
  // The request of an owner's offer, so that a receiver needs no second protocol.
  const payload =
    input &&
    canonicalOfferJson({
      schemaVersion: 1,
      kind: "owner",
      operationId,
      source: {
        eventId: await dispatchDigest(JSON.stringify(["fumi-event-v1", item.rawKey])),
        rawSha256: item.rawSha256,
        receivedAt: item.receivedAt,
      },
      pluginId: candidate.pluginId,
      manifestVersion: candidate.manifestVersion,
      manifestSha256: candidate.manifestSha256,
      input,
    });
  const body =
    payload && new TextEncoder().encode(payload).byteLength <= MAIL_OBSERVERS.payloadBytes
      ? payload
      : null;
  if (!body) log(item.rawKey, observer.pluginId, "input_unavailable", 0);
  const [, opened] = await db.batch<Copy>([
    db
      .prepare(`INSERT OR IGNORE INTO mail_observer_copies(operation_id,raw_key,raw_sha256,plugin_id,
        rule_set_id,grant_fields_json,payload_json,request_sha256,state,failure_code,next_attempt_at,
        created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(
        operationId,
        item.rawKey,
        item.rawSha256,
        observer.pluginId,
        config.stored.id,
        JSON.stringify(observer.offerFields),
        body,
        body && (await dispatchDigest(body)),
        body ? "pending" : "dead",
        body ? null : "input_unavailable",
        now,
        now,
        now,
      ),
    read,
  ]);
  return opened?.results[0] ?? null;
}

/** The granted fields, or null when the mail can never supply its text. Anything that a
 * later try may read throws. */
async function copyInput(
  env: RoutingDispatchEnvironment,
  item: RoutingDispatchSource,
  observer: DispatchOwner,
) {
  const fields = observer.offerFields.filter((field) => field !== "authenticatedDomain");
  try {
    const input = await projectedInput(env, item, fields);
    if (!input || fields.length === observer.offerFields.length) return input;
    // Read as rules read it: an original that cannot be read throws, where an owner's
    // offer would say `null`, which an observer takes for an unauthenticated sender.
    const { authDomain } = await routingSignals(env, item.rawKey, item.rawSha256);
    return { ...input, authenticatedDomain: authDomain || null };
  } catch (error) {
    if (error instanceof GrantUnavailableError) return null;
    throw error;
  }
}

type Sent = "handled" | "not_applicable" | "rejected" | "retry" | "grant_changed" | "not_sent";

/** One try of a copy that is due. An unknown result (a timeout, a lost connection, an
 * unreadable answer) is retried with the same body, like `retryable_error`. */
async function send(
  env: RoutingDispatchEnvironment,
  db: Session,
  config: DispatchConfiguration,
  observer: DispatchOwner,
  copy: Copy,
  runtime: Runtime,
): Promise<Sent> {
  // The body never changes, so one with a field no longer granted cannot be sent again.
  const fields = JSON.parse(copy.grant_fields_json) as string[];
  if (!fields.every((field) => (observer.offerFields as string[]).includes(field))) {
    await finish(db, copy, "dead", "grant_changed", clock(runtime));
    return "grant_changed";
  }
  const transport = transportFor(env, runtime);
  if (!ready(observer.adapter, transport)) return "not_sent";
  const now = clock(runtime);
  const attempts = copy.attempts + 1;
  const delays = MAIL_OBSERVERS.retryDelaysMs;
  const delay = delays[Math.min(attempts, delays.length) - 1]!;
  // Stamped before the claim, as for an owner's offer.
  const expiresAt = Date.now() + observer.adapter.timeoutMs;
  // Nothing leaves once the observer is turned off, dispatch is paused, or an exclusive
  // owner took the mail or may be taking it. The claim also makes this try the only one
  // until the next is due.
  const claimed = await db
    .prepare(`UPDATE mail_observer_copies SET attempts=attempts+1,next_attempt_at=?,updated_at=?
      WHERE operation_id=? AND state='pending' AND attempts=? AND next_attempt_at<=?
      AND ${ACTIVE_SQL} AND EXISTS(SELECT 1 FROM archive_sources s
        WHERE s.raw_key=mail_observer_copies.raw_key AND ${LIVE_SOURCE_SQL}
        AND s.raw_sha256=mail_observer_copies.raw_sha256)
      AND NOT ${ownerLanes("mail_observer_copies.raw_key", "o.state IN ('handled','sending','uncertain')")}`)
    .bind(
      now + delay,
      now,
      copy.operation_id,
      copy.attempts,
      now,
      config.stored.id,
      config.configurationSha256,
    )
    .run();
  if (claimed.meta.changes === 0) {
    // Behind the other due copies, unless another Worker has made this try.
    await db
      .prepare(`UPDATE mail_observer_copies SET next_attempt_at=?
        WHERE operation_id=? AND state='pending' AND attempts=? AND next_attempt_at<=?`)
      .bind(now + delays[0], copy.operation_id, copy.attempts, now)
      .run();
    return "not_sent";
  }
  const { result } = await exchangeOffer(
    observer.adapter,
    transport,
    copy.operation_id,
    copy.request_sha256,
    copy.payload_json,
    false,
    { generation: config.artifact.generation, expiresAt },
  );
  const received = (JSON.parse(copy.payload_json) as { source: { receivedAt: string } }).source
    .receivedAt;
  log(copy.raw_key, copy.plugin_id, result, attempts, clock(runtime) - Date.parse(received));
  if (result === "handled" || result === "not_applicable" || result === "rejected") {
    await finish(db, copy, result, null, clock(runtime));
    return result;
  }
  await db
    .prepare(
      "UPDATE mail_observer_copies SET failure_code=? WHERE operation_id=? AND state='pending'",
    )
    .bind(result === "retryable_error" ? "retryable_error" : "outcome_uncertain", copy.operation_id)
    .run();
  return "retry";
}

function finish(db: Session, copy: Copy, state: string, failureCode: string | null, now: number) {
  return db
    .prepare(`UPDATE mail_observer_copies SET state=?,failure_code=?,payload_json=NULL,updated_at=?
      WHERE operation_id=? AND state='pending'`)
    .bind(state, failureCode, now, copy.operation_id)
    .run();
}

/** One line for each answer. The key's third part is the ingest ID, not mail content. */
function log(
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
    event: "mail_observer",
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

/**
 * The scheduled pass: ends copies that are too old, whose observer is no longer adopted or
 * whose mail an exclusive owner took, retries the due ones, and once an hour (or at once
 * after a new rule set, a pause or an unsettled owner) looks for matching mail of the last
 * day without a copy.
 */
export async function repairMailObservers(env: RoutingDispatchEnvironment, runtime: Runtime = {}) {
  const now = clock(runtime);
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const end = (failureCode: string, condition: string, ...values: unknown[]) =>
    db
      .prepare(`UPDATE mail_observer_copies SET state='dead',failure_code=?,payload_json=NULL,
        updated_at=? WHERE state='pending' AND ${condition}`)
      .bind(failureCode, now, ...values)
      .run();
  // Mail text leaves D1 after a day even while the configuration cannot be read.
  const expired = await db
    .prepare(`UPDATE mail_observer_copies SET state='dead',failure_code='retry_expired',
      payload_json=NULL,updated_at=? WHERE state='pending' AND created_at<=?
      RETURNING raw_key,plugin_id,attempts`)
    .bind(now, now - MAIL_OBSERVERS.keepMs)
    .all<{ raw_key: string; plugin_id: string; attempts: number }>();
  for (const row of expired.results) log(row.raw_key, row.plugin_id, "retry_expired", row.attempts);
  const counts = { expired: expired.results.length, retried: 0, copied: 0 };
  let config: DispatchConfiguration | null;
  try {
    config = await loadDispatchConfiguration(env);
  } catch {
    return { status: "invalid_config", ...counts };
  }
  if (!config?.artifact.enabled) return { status: "disabled", ...counts };
  const observers = new Map(config.observers.map((observer) => [observer.pluginId, observer]));
  await end(
    "observer_removed",
    "plugin_id NOT IN (SELECT value FROM json_each(?))",
    JSON.stringify([...observers.keys()]),
  );
  if (!observers.size) return { status: "no_observer", ...counts };
  await end("owner_handled", ownerLanes("mail_observer_copies.raw_key", TAKEN_SQL));
  const active = await db
    .prepare(`SELECT ${ACTIVE_SQL} AS active`)
    .bind(config.stored.id, config.configurationSha256)
    .first("active");
  if (active !== 1) {
    await requestFullScan(db, "mail_observers");
    return { status: "inactive", ...counts };
  }
  // A copy that never left is made again from the manifest that is pinned now, by the full
  // look that a new rule set brings.
  await db
    .prepare(
      "DELETE FROM mail_observer_copies WHERE state='pending' AND attempts=0 AND rule_set_id<?",
    )
    .bind(config.stored.id)
    .run();

  const transport = transportFor(env, runtime);
  const bound = config.observers.filter((observer) => ready(observer.adapter, transport));
  const due = await db
    .prepare(`SELECT operation_id,raw_key,plugin_id,grant_fields_json,payload_json,request_sha256,attempts
      FROM mail_observer_copies WHERE state='pending' AND next_attempt_at<=?
      AND plugin_id IN (SELECT value FROM json_each(?))
      ORDER BY next_attempt_at LIMIT ?`)
    .bind(now, JSON.stringify(bound.map((observer) => observer.pluginId)), MAIL_OBSERVERS.batch)
    .all<Copy>();
  // At once, so that observers that do not answer cost the pass one timeout, not five.
  const results = await Promise.all(
    due.results.map((copy) => send(env, db, config, observers.get(copy.plugin_id)!, copy, runtime)),
  );
  counts.retried = results.filter((result) => result !== "not_sent").length;

  const fingerprint = String(config.stored.id);
  const window = await openScan(db, "mail_observers", fingerprint, now);
  if (!window.full) return { status: "complete", ...counts };
  const mails = await uncopied(db, config, now);
  let left = mails.length > MAIL_OBSERVERS.lookLimit;
  for (const rawKey of mails.slice(0, MAIL_OBSERVERS.lookLimit)) {
    if (counts.copied >= MAIL_OBSERVERS.batch) {
      left = true;
      break;
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- At most five mails with an offer each.
      const { status } = await copyToObservers(env, rawKey, runtime, config);
      if (status === "copied") counts.copied++;
      else if (status === "owner_pending" || status === "inactive") left = true;
    } catch {
      // One mail that cannot be read does not hold the others.
      left = true;
    }
  }
  if (!left) await closeScan(db, "mail_observers", fingerprint, window, now);
  return { status: "complete", ...counts };
}

/** Live mail of the last day that an observer adopted by then matches and has no copy of,
 * and that no exclusive owner took, newest first. */
async function uncopied(db: Session, config: DispatchConfiguration, now: number) {
  const since = new Date(now - MAIL_OBSERVERS.keepMs).toISOString();
  // Keys are `ingest/<UTC day>/<uuid>/raw.eml`; '0' follows '/'.
  const range = [`ingest/${since.slice(0, 10)}/`, "ingest0"];
  const [mails, copies, ...adopted] = await db.batch<Record<string, unknown>>([
    db
      .prepare(`SELECT s.raw_key,s.received_at,e.metadata_json,e.attachment_count
        FROM archive_sources s
        JOIN mail_extractions e ON e.raw_key=s.raw_key AND e.extractor_version='mime-v1'
        WHERE s.raw_key>=? AND s.raw_key<? AND +s.source_kind='email_routing' AND s.notify_events=1
        AND s.raw_state='present' AND s.received_at>? AND e.status='complete'
        AND e.raw_sha256=s.raw_sha256 AND NOT ${ownerLanes("s.raw_key", TAKEN_SQL)}
        ORDER BY s.received_at DESC LIMIT ?`)
      .bind(...range, since, MAIL_OBSERVERS.scanRows),
    db
      .prepare("SELECT raw_key,plugin_id FROM mail_observer_copies WHERE raw_key>=? AND raw_key<?")
      .bind(...range),
    ...config.observers.map((observer) => db.prepare(ADOPTED_SINCE_SQL).bind(observer.pluginId)),
  ]);
  const copied = new Set(copies!.results.map((row) => `${row["raw_key"]} ${row["plugin_id"]}`));
  const from = new Map(
    config.observers.map((observer, index) => [
      observer.pluginId,
      adoptedSince(adopted[index]?.results[0]),
    ]),
  );
  const rows = mails!.results as {
    raw_key: string;
    received_at: string;
    metadata_json: string;
    attachment_count: number;
  }[];
  return rows.flatMap((row) => {
    const metadata = routingMetadata(row);
    return metadata &&
      matchingObservers(config, metadata).observers.some(
        ({ observer }) =>
          Date.parse(row.received_at) >= from.get(observer.pluginId)! &&
          !copied.has(`${row.raw_key} ${observer.pluginId}`),
      )
      ? [row.raw_key]
      : [];
  });
}
