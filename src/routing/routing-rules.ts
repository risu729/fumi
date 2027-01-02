import * as v from "valibot";
import {
  type RoutingAdoption,
  type RoutingConfig,
  type RuleOutcome,
  type ShadowRouter,
  routingReceivedAt,
  routingRuleSchema,
  suppressesPushOnlyRules,
} from "./routing.ts";
import { TAYORI_WEBHOOK_PLUGIN } from "./builtin-plugins.ts";
import { jobOutcome, ROUTING_OUTCOMES, type RoutingOutcome } from "./routing-outcome.ts";
import {
  AuthDomainUnavailableError,
  repliedIds,
  routingAnswersSentMail,
  routingSignals,
  routingSignIn,
} from "./routing-auth.ts";
import { allNeeds } from "./routing-fields.ts";
import type { FieldNeeds } from "./routing-fields.ts";
import { storedSignIn } from "./sign-in-offer.ts";
import {
  DispatchConfigurationUnavailableError,
  compileRuleSet,
  loadDispatchConfiguration,
} from "./routing-dispatch-config.ts";
import { routingMetadata, storedFields } from "./routing-dispatch-source.ts";
import type { StoredFields } from "./routing-dispatch-source.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { MAIL_SOURCE_SQL } from "../shared/mail-record.ts";
import { sha256Hex } from "../shared/model-request.ts";
import { loadRoutingPolicy, routingPolicyConfigSchema } from "./routing-policy.ts";
import { listRuleSets, readRuleSet, type StoredRuleSet } from "./routing-config-store.ts";

/**
 * Authorized read layer for private routing rules and their recorded decisions.
 *
 * Rule bodies (match expressions) are private administrator configuration. They are
 * returned only to an authenticated `mail:routing` principal, through the MCP tools and
 * the web client's mail and SMS pages, and never logged. Every input is a closed
 * enumeration, a bounded number, a rule set id or a `mail_` or `sms_` ID; mail content and
 * model output select nothing here.
 */
export interface RoutingRulesEnvironment {
  MAIL_CATALOG: D1Database;
  /** Read for the signals (`authDomain`, `dmarc`) of mail routing has not read yet
   * (rule usage). */
  MAIL_ARCHIVE?: R2Bucket;
}

/** Live and imported raw keys are `ingest/<UTC day>/<uuid>/raw.eml`; '0' follows '/'. */
const INGEST_END = "ingest0";
const DAY_MS = 86_400_000;
export const ROUTING_USAGE_LIMITS = {
  maxWindowDays: 90,
  defaultWindowDays: 30,
  maxDecisions: 2000,
  maxSamples: 10,
  defaultSamples: 3,
  explainRows: 16,
  /** Originals one usage call reads for signals routing has not stored yet. */
  authReads: 50,
} as const;

/** A stored rule set (ADR 0020) as the rule tools read it. */
export interface RuleSet {
  /** `unavailable`: storage could not be read, so a retry may succeed. `unreadable`: the
   * stored rows are invalid. `not_found`: no rule set has the requested id. */
  status: "configured" | "absent" | "not_found" | "unreadable" | "unavailable";
  stored: StoredRuleSet | null;
  configurationSha256: string | null;
  config: RoutingConfig | null;
  /** The adoptions as the router reads them, version and fields from the pinned manifest
   * for an owner named once (ADR 0015). */
  adoptions: readonly RoutingAdoption[];
  router: ShadowRouter | null;
  /** Whether dispatch runs this set now: it is the newest, enabled, and the control row
   * accepts its revision. null when it could not be read. */
  activated: boolean | null;
}
const empty = (status: RuleSet["status"]): RuleSet => ({
  status,
  stored: null,
  configurationSha256: null,
  config: null,
  adoptions: [],
  router: null,
  activated: null,
});

/** Read the newest rule set, or the one with `id`. Unreadable or unavailable
 * configuration is reported, never guessed. */
export async function loadRuleSet(env: RoutingRulesEnvironment, id?: number): Promise<RuleSet> {
  let loaded;
  try {
    if (id === undefined) loaded = await loadDispatchConfiguration(env);
    else {
      let stored;
      try {
        stored = await readRuleSet(env.MAIL_CATALOG, id);
      } catch {
        throw new DispatchConfigurationUnavailableError();
      }
      if (!stored) return empty("not_found");
      // Invalid rows read as unreadable, without any of their fields, as for the newest.
      loaded = await compileRuleSet(stored);
    }
  } catch (error) {
    return empty(
      error instanceof DispatchConfigurationUnavailableError ? "unavailable" : "unreadable",
    );
  }
  if (!loaded) return empty("absent");
  let control;
  let newest;
  try {
    [control, newest] = await Promise.all([
      env.MAIL_CATALOG.prepare(
        "SELECT revision,accepting,paused FROM routing_dispatch_control WHERE id=1",
      ).first<{
        revision: number;
        accepting: number;
        paused: number;
      }>(),
      id === undefined
        ? Promise.resolve(loaded.stored.id)
        : env.MAIL_CATALOG.prepare("SELECT max(id) AS id FROM routing_rule_sets")
            .first<{ id: number | null }>()
            .then((row) => row?.id ?? null),
    ]);
  } catch {
    control = undefined;
  }
  const { stored, router } = loaded;
  return {
    status: "configured",
    stored,
    configurationSha256: router.configurationSha256,
    config: router.config,
    adoptions: router.adoptions,
    router,
    activated:
      control === undefined
        ? null
        : newest === stored.id &&
          stored.enabled &&
          control?.revision === stored.id &&
          control.accepting === 1 &&
          control.paused === 0,
  };
}

const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());

function publicRuleSet(set: RuleSet, now: number) {
  const stored = set.stored;
  const times = new Map((stored?.rules ?? []).map((rule) => [rule.id, rule]));
  return {
    status: set.status,
    id: stored?.id ?? null,
    created_at: iso(stored?.createdAt ?? null),
    created_by: stored?.createdBy ?? null,
    operation: stored?.operation ?? null,
    rule_id: stored?.ruleId ?? null,
    rolled_back_to: stored?.rolledBackTo ?? null,
    generation: stored?.generation ?? null,
    enabled: stored?.enabled ?? null,
    activated: set.activated,
    notify_received_after: stored?.notifyReceivedAfter ?? null,
    configuration_sha256: set.configurationSha256,
    fallback: set.config?.fallback ?? null,
    fallback_suppresses_push_only_rules: set.config
      ? suppressesPushOnlyRules({ outcome: set.config.fallback })
      : null,
    rules: (set.config?.rules ?? []).map((rule) => ({
      id: rule.id,
      priority: rule.priority,
      match: rule.match,
      // null for a push-only rule (ADR 0017 item 15).
      outcome: rule.outcome ?? null,
      category: rule.category ?? null,
      urgent: rule.urgent ?? null,
      label: rule.label ?? null,
      push: rule.push ?? null,
      suppresses_push_only_rules: suppressesPushOnlyRules(rule),
      spam: rule.spam ?? null,
      // An expired rule stays listed until it is retired; it decides no mail received
      // since (fumi#500).
      expires_at: rule.expiresAt ?? null,
      expired: rule.expiresAt !== undefined && now >= Date.parse(rule.expiresAt),
      // null when the rule existed before the rule sets moved to D1 (ADR 0020).
      added_at: iso(times.get(rule.id)?.addedAt ?? null),
      changed_at: iso(times.get(rule.id)?.changedAt ?? null),
    })),
    adoptions: set.adoptions.map((adoption) => ({
      plugin_id: adoption.pluginId,
      mode: adoption.mode,
      version: adoption.version,
      manifest_sha256: adoption.manifestSha256,
      enabled: adoption.enabled,
      priority: adoption.priority,
      input_fields: adoption.inputFields,
    })),
  };
}

const ROUTING_RULE_SET_HISTORY = 20;

/** `list_routing_rules`: the newest rule set, or `rule_set_id`, and the latest history. */
export async function listRoutingRules(env: RoutingRulesEnvironment, ruleSetId?: number) {
  const [set, ruleSets] = await Promise.all([
    loadRuleSet(env, ruleSetId),
    listRuleSets(env.MAIL_CATALOG, ROUTING_RULE_SET_HISTORY).catch(() => null),
  ]);
  return {
    rule_set: publicRuleSet(set, Date.now()),
    // The rule sets in D1, newest first; empty when none is stored, null when storage
    // could not be read. The first id is the expected_rule_set_id of the next change.
    rule_sets: ruleSets,
  };
}

const categorySchema = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_-]{0,63}$/));
const evidenceSchema = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_]{0,63}$/));
const resolutionSchema = v.object({
  outcome: v.picklist(ROUTING_OUTCOMES),
  category: v.nullable(categorySchema),
  urgent: v.boolean(),
  evidenceCode: evidenceSchema,
});
/** Stored rows are fumi's own output, but parsing stays closed: an unexpected
 * value is reported as unreadable rather than passed through. */
function parsed<T extends v.GenericSchema>(schema: T, json: string | null) {
  if (json === null || json.length > 16_384) return null;
  try {
    const result = v.safeParse(schema, JSON.parse(json) as unknown);
    return result.success ? (result.output as v.InferOutput<T>) : null;
  } catch {
    return null;
  }
}
const evidence = (value: string | null) => (value && v.is(evidenceSchema, value) ? value : null);
const ruleId = (value: string | null) =>
  value && v.is(routingRuleSchema.entries.id, value) ? value : null;
const receivedAt = (value: string | null, rawKey: string) =>
  value ?? `${rawKey.slice("ingest/".length, "ingest/".length + 10)}T00:00:00.000Z`;

export interface RoutingUsageInput {
  rule_set_id?: number | undefined;
  window_days: number;
  max_decisions: number;
  samples_per_rule: number;
}

function counter<K>(key: (value: K) => string) {
  const counts = new Map<string, { value: K; count: number }>();
  return {
    add(value: K) {
      const id = key(value);
      const entry = counts.get(id);
      if (entry) entry.count++;
      else counts.set(id, { value, count: 1 });
    },
    list() {
      return [...counts.values()]
        .sort((a, b) => b.count - a.count || (key(a.value) < key(b.value) ? -1 : 1))
        .map((entry) => ({ ...entry.value, count: entry.count }));
    },
  };
}

/** Each scan is a descending range over a primary-key or unique index that starts
 * with raw_key, so the newest receipt days come first without a sort. The row cap
 * bounds what is returned. Exported for the query-plan test. */
export const USAGE_SQL = {
  // Live sources of the window with their `mime-v1` extraction and processing job, if
  // any. Unary + keeps the planner on the raw_key range, not the primary key's source_kind.
  sources: `SELECT s.raw_key,s.external_id,s.received_at,e.status,e.metadata_json,e.attachment_count,
    e.raw_sha256 IS s.raw_sha256 AS current,p.state AS job_state,s.raw_sha256,s.receipt_snapshot,
    a.auth_domain,a.dmarc,a.has_code,a.has_sign_in_link,a.sign_in_link_host,a.answers_sent_mail,
    e.body_text_key,e.body_html_key
    FROM archive_sources s LEFT JOIN mail_extractions e
    ON e.raw_key=s.raw_key AND e.extractor_version='mime-v1'
    LEFT JOIN processing_jobs p ON p.raw_key=s.raw_key AND p.pipeline_version='mime-v1'
    LEFT JOIN routing_auth_domains a ON a.raw_key=s.raw_key AND a.raw_sha256=s.raw_sha256
    WHERE s.raw_key>=? AND s.raw_key<? AND +s.source_kind='email_routing' AND s.notify_events=1
    AND s.raw_state='present'
    ORDER BY s.raw_key DESC LIMIT ?`,
  classifications: `SELECT state,failure_code,result_json FROM routing_classifications
    WHERE raw_key>=? AND raw_key<? ORDER BY raw_key DESC LIMIT ?`,
  jobs: `SELECT state,failure_code FROM routing_dispatch_jobs
    WHERE raw_key>=? AND raw_key<? ORDER BY raw_key DESC LIMIT ?`,
  offers: `SELECT lane,state FROM routing_dispatch_outbox
    WHERE raw_key>=? AND raw_key<? ORDER BY raw_key DESC LIMIT ?`,
  deliveries: `SELECT plugin_id,state FROM plugin_deliveries
    WHERE raw_key>=? AND raw_key<? ORDER BY raw_key DESC LIMIT ?`,
} as const;

interface UsageSource extends StoredFields {
  external_id: string;
  status: string | null;
  attachment_count: number | null;
  current: number;
  job_state: string | null;
  body_text_key: string | null;
  body_html_key: string | null;
}

/** The rows of the window that `routingRuleUsage` counts, newest first. The stored mail is
 * read only when a rule set is there to be `evaluated` on it. */
function readUsageRows(db: D1Database, lower: string, cap: number, evaluated: boolean) {
  // One extra row per scan detects truncation.
  return Promise.all([
    !evaluated
      ? Promise.resolve([])
      : db
          .prepare(USAGE_SQL.sources)
          .bind(lower, INGEST_END, cap + 1)
          .all<UsageSource>()
          .then((rows) => rows.results),
    db
      .prepare(USAGE_SQL.classifications)
      .bind(lower, INGEST_END, cap + 1)
      .all<{ state: string; failure_code: string | null; result_json: string | null }>()
      .then((rows) => rows.results),
    db
      .prepare(USAGE_SQL.jobs)
      .bind(lower, INGEST_END, cap + 1)
      .all<{ state: string; failure_code: string | null }>()
      .then((rows) => rows.results),
    db
      .prepare(USAGE_SQL.offers)
      .bind(lower, INGEST_END, cap + 1)
      .all<{ lane: string; state: string }>()
      .then((rows) => rows.results),
    db
      .prepare(USAGE_SQL.deliveries)
      .bind(lower, INGEST_END, cap + 1)
      .all<{ plugin_id: string; state: string }>()
      .then((rows) => rows.results),
  ]);
}

const metadataOf = ({ metadata_json, attachment_count }: UsageSource) =>
  metadata_json === null || attachment_count === null
    ? null
    : routingMetadata({ metadata_json, attachment_count });

/** Reads what `needs` names in mail that routing decided before a match named it: such mail
 * is never routed again, so it is read here, a bounded number per call, and stored as
 * routing would. */
async function readMissingSignals(
  env: RoutingRulesEnvironment,
  scanned: UsageSource[],
  needs: FieldNeeds,
  now: number,
): Promise<void> {
  if (!env.MAIL_ARCHIVE) return;
  const auth = { MAIL_ARCHIVE: env.MAIL_ARCHIVE, MAIL_CATALOG: env.MAIL_CATALOG };
  const missing = scanned
    .filter((row) => row.status === "complete" && row.current === 1 && !storedFields(row, needs))
    .slice(0, ROUTING_USAGE_LIMITS.authReads);
  for (let index = 0; index < missing.length; index += 5)
    // oxlint-disable-next-line no-await-in-loop -- At most five originals read at once.
    await Promise.all(
      missing.slice(index, index + 5).map(async (row) => {
        try {
          const signals = await routingSignals(auth, row.raw_key, row.raw_sha256, now);
          row.auth_domain = signals.authDomain;
          row.dmarc = signals.dmarc;
          if (needs.reply)
            row.answers_sent_mail = Number(
              await routingAnswersSentMail(
                auth,
                row.raw_key,
                row.raw_sha256,
                repliedIds(row.metadata_json ?? "{}"),
                now,
              ),
            );
          if (!needs.signIn) return;
          const facts = await routingSignIn(
            auth,
            row.raw_key,
            row.raw_sha256,
            {
              reading: () =>
                storedSignIn(auth.MAIL_ARCHIVE, {
                  subject: metadataOf(row)?.subject ?? "",
                  textKey: row.body_text_key,
                  htmlKey: row.body_html_key,
                }),
            },
            now,
          );
          row.has_code = Number(facts.hasCode);
          row.has_sign_in_link = Number(facts.hasSignInLink);
          row.sign_in_link_host = facts.signInLinkHost;
        } catch (error) {
          // Left unread: counted as auth_domain_unread.
          if (!(error instanceof AuthDomainUnavailableError)) throw error;
        }
      }),
    );
}

/** `routing_rule_usage`: the rule set evaluated now on the stored metadata of the most
 * recent live mail (ADR 0020 decision 2), plus bounded scans of the stored classifier
 * and dispatch rows. The router is a pure function of the metadata, so a rule that was
 * never applied to that mail is counted too. */
export async function routingRuleUsage(
  env: RoutingRulesEnvironment,
  input: RoutingUsageInput,
  now = Date.now(),
) {
  const set = await loadRuleSet(env, input.rule_set_id);
  const startDay = new Date(now - (input.window_days - 1) * DAY_MS).toISOString().slice(0, 10);
  const lower = `ingest/${startDay}/`;
  const cap = input.max_decisions;
  const [sources, classifications, jobs, offers, deliveries] = await readUsageRows(
    env.MAIL_CATALOG,
    lower,
    cap,
    set.router !== null,
  );
  const scanned = sources.slice(0, cap);
  const rules = new Map(
    (set.config?.rules ?? []).map((rule) => [
      rule.id,
      { first: null as string | null, last: null as string | null, matches: [] as string[][] },
    ]),
  );
  let defaultMatches = 0;
  // Mail still waiting for its extraction, which a rule may match once it is done.
  let pending = 0;
  let oldest: string | null = null;
  const notEvaluated = counter<{ reason: string }>((value) => value.reason);
  const plugins = counter<{ plugin_id: string; mode: string }>((value) =>
    JSON.stringify([value.plugin_id, value.mode]),
  );
  const needs = allNeeds(...Object.values(set.router?.needs ?? {}));
  if (needs.sender || needs.signIn) await readMissingSignals(env, scanned, needs, now);
  for (const row of scanned) {
    const time = receivedAt(row.received_at, row.raw_key);
    if (oldest === null || time < oldest) oldest = time;
    if (row.status !== "complete" || row.current !== 1 || row.metadata_json === null) {
      // As dispatch decides (FAILED_SOURCE_SQL): a failed MIME job without a complete
      // current extraction is notified as a failure, never by a rule. Anything else, a
      // retried job included, may still produce metadata a rule matches.
      if (row.job_state === "failed") notEvaluated.add({ reason: "processing_failed" });
      else {
        pending++;
        notEvaluated.add({ reason: "extraction_pending" });
      }
      continue;
    }
    // As routing stored them; a match that names one cannot be evaluated for mail that
    // routing has not read for it yet (ADR 0017 item 9).
    const stored = storedFields(row, needs);
    if (!stored) {
      // It may match once routing reads it, like mail still being extracted.
      pending++;
      notEvaluated.add({ reason: "auth_domain_unread" });
      continue;
    }
    const metadata = metadataOf(row);
    const decision = metadata
      ? set.router!.evaluate({ ...metadata, ...stored }, "live", routingReceivedAt(row.received_at))
      : null;
    if (!decision || decision.status !== "shadow") {
      notEvaluated.add({
        reason: decision?.status === "evaluation_error" ? "evaluation_error" : "invalid_metadata",
      });
      continue;
    }
    for (const candidate of decision.candidates)
      plugins.add({ plugin_id: candidate.pluginId, mode: candidate.mode });
    const usage = decision.fallback.ruleId === null ? null : rules.get(decision.fallback.ruleId);
    if (!usage) {
      defaultMatches++;
      continue;
    }
    if (usage.first === null || time < usage.first) usage.first = time;
    if (usage.last === null || time > usage.last) usage.last = time;
    usage.matches.push([time, `mail_${row.external_id}`]);
  }
  const truncated = sources.length > cap;
  const ruleUsage = [...rules].map(([id, usage]) => ({
    rule_id: id,
    matches: usage.matches.length,
    first_matched_at: usage.first,
    last_matched_at: usage.last,
    sample_message_ids: usage.matches
      .sort((a, b) => (a[0]! < b[0]! ? 1 : a[0]! > b[0]! ? -1 : a[1]! < b[1]! ? -1 : 1))
      .slice(0, input.samples_per_rule)
      .map((match) => match[1]!),
  }));

  const outcomes = counter<{
    state: string;
    outcome: string | null;
    category: string | null;
    evidence_code: string | null;
  }>((value) => JSON.stringify([value.state, value.outcome, value.category, value.evidence_code]));
  for (const row of classifications.slice(0, cap)) {
    const result = row.state === "pending" ? null : parsed(resolutionSchema, row.result_json);
    outcomes.add({
      state: ["pending", "complete", "held"].includes(row.state) ? row.state : "unknown",
      outcome: result?.outcome ?? null,
      category: result?.category ?? null,
      evidence_code: result?.evidenceCode ?? evidence(row.failure_code),
    });
  }
  const jobStates = counter<{ state: string; reason: string | null }>((value) =>
    JSON.stringify([value.state, value.reason]),
  );
  for (const row of jobs.slice(0, cap))
    jobStates.add({ state: row.state, reason: evidence(row.failure_code) });
  const lanes = counter<{ lane: string; state: string }>((value) =>
    JSON.stringify([value.lane, value.state]),
  );
  for (const row of offers.slice(0, cap)) lanes.add({ lane: row.lane, state: row.state });
  const given = counter<{ plugin_id: string; state: string }>((value) =>
    JSON.stringify([value.plugin_id, value.state]),
  );
  for (const row of deliveries.slice(0, cap))
    given.add({ plugin_id: row.plugin_id, state: row.state });

  return {
    rule_set_id: set.stored?.id ?? null,
    status: set.status,
    configuration_sha256: set.configurationSha256,
    window: {
      days: input.window_days,
      start: `${startDay}T00:00:00.000Z`,
      end: new Date(now).toISOString(),
    },
    evaluation: {
      source: "mail_extractions",
      max_rows: cap,
      scanned: scanned.length,
      truncated,
      oldest_scanned_received_at: oldest,
      default_outcome: set.config?.fallback ?? null,
      default_matches: defaultMatches,
      not_evaluated: notEvaluated.list(),
      rules: ruleUsage,
      // "No match" covers the window only when no source was cut by the row cap and none
      // waits for its extraction. Failed or invalid mail cannot match a rule.
      // A push-only rule never decides a mail, so it never counts a match: it is not
      // left unmatched (ADR 0017 item 15).
      unmatched_rule_ids: ruleUsage
        .filter(
          (rule) =>
            rule.matches === 0 &&
            set.config?.rules.find((item) => item.id === rule.rule_id)?.outcome !== undefined,
        )
        .map((rule) => rule.rule_id),
      unmatched_covers_window: set.router !== null && !truncated && pending === 0,
      plugin_candidates: plugins.list(),
    },
    classifier: {
      source: "routing_classifications",
      max_rows: cap,
      scanned: Math.min(classifications.length, cap),
      truncated: classifications.length > cap,
      outcomes: outcomes.list(),
    },
    dispatch: {
      source: "routing_dispatch_jobs",
      max_rows: cap,
      scanned_jobs: Math.min(jobs.length, cap),
      jobs_truncated: jobs.length > cap,
      jobs: jobStates.list(),
      scanned_offers: Math.min(offers.length, cap),
      offers_truncated: offers.length > cap,
      offers: lanes.list(),
      scanned_deliveries: Math.min(deliveries.length, cap),
      deliveries_truncated: deliveries.length > cap,
      deliveries: given.list(),
    },
  };
}

interface OfferEvidence {
  lane: string;
  state: string;
  failure_code: string | null;
  revision: number;
  generation: number;
  attempts: number;
  /** The owner's manifest version the offer was built under. */
  manifest_version: string | null;
  updated_at: string;
}
/** What a plugin that is not an exclusive owner was given: a notification, a push or a
 * copy (ADR 0032). */
interface DeliveryEvidence {
  plugin_id: string;
  state: string;
  failure_code: string | null;
  attempts: number;
  /** The rule set it was made under. */
  revision: number | null;
  /** Why a notification was sent, and the rule that decided it; null for another plugin. */
  category: string | null;
  urgent: boolean | null;
  evidence_code: string | null;
  rule_id: string | null;
  updated_at: string;
}
interface ClassificationEvidence {
  policy_sha256: string;
  state: string;
  outcome: RoutingOutcome | null;
  category: string | null;
  urgent: boolean | null;
  evidence_code: string | null;
  failure_code: string | null;
  updated_at: string;
}
interface JobEvidence {
  state: string;
  reason: string | null;
  /** ADR 0017's outcome of the job: null for a job an owner ended and one that died before
   * any decision. */
  outcome: RoutingOutcome | null;
  /** The rule that ended the routing without a notification (migration 0035). */
  rule_id: string | null;
  revision: number;
  updated_at: string;
}

/** `explain_routing`: stored evidence for one message, newest first. */
export async function explainRouting(env: RoutingRulesEnvironment, messageId: string) {
  return explanation(env, messageId);
}

/** `explain_routing`'s answer and the newest rule set, for the mail and SMS pages. */
export async function routingEvidence(env: RoutingRulesEnvironment, messageId: string) {
  const [answer, ruleSet] = await Promise.all([explanation(env, messageId), loadRuleSet(env)]);
  return { explanation: answer, ruleSet };
}

/** What is explained: a mail's original or an SMS, by the key its routing records have. */
interface ExplainedSource {
  message_id: string;
  raw_key: string;
  received_at: string | null;
  provenance: "live" | "historical";
}

async function explainedSource(db: D1Database, messageId: string): Promise<ExplainedSource> {
  if (messageId.startsWith("sms_")) {
    const sms = await db
      .prepare("SELECT raw_key,received_at FROM sms_messages WHERE sms_id=?")
      .bind(messageId)
      .first<{ raw_key: string; received_at: string }>();
    if (!sms) throw new MailReadError("message_not_found");
    return {
      ...sms,
      message_id: messageId,
      // No SMS is imported: every one came from the phone as it arrived.
      provenance: "live",
    };
  }
  // The same lookup and conflict rule as read_messages.
  const sources = (
    await db
      .prepare(`SELECT s.raw_key,s.external_id,s.received_at,s.source_kind,s.notify_events
        FROM archive_sources s WHERE s.external_id=? AND ${MAIL_SOURCE_SQL} LIMIT 2`)
      .bind(messageId.slice("mail_".length))
      .all<{
        raw_key: string;
        external_id: string;
        received_at: string | null;
        source_kind: string;
        notify_events: number;
      }>()
  ).results;
  if (!sources.length) throw new MailReadError("message_not_found");
  if (sources.length > 1) throw new MailReadError("message_conflict");
  const source = sources[0]!;
  return {
    message_id: `mail_${source.external_id}`,
    raw_key: source.raw_key,
    received_at: source.received_at,
    provenance:
      source.source_kind === "email_routing" && source.notify_events === 1 ? "live" : "historical",
  };
}

async function explanation(env: RoutingRulesEnvironment, messageId: string) {
  const db = env.MAIL_CATALOG;
  const source = await explainedSource(db, messageId);
  const limit = ROUTING_USAGE_LIMITS.explainRows;
  const [job, offerRows, deliveryRows, classificationRows] = await Promise.all([
    db
      .prepare(`SELECT state,failure_code,rule_id,outcome,revision,updated_at
        FROM routing_dispatch_jobs WHERE raw_key=?`)
      .bind(source.raw_key)
      .first<{
        state: string;
        failure_code: string | null;
        outcome: string | null;
        rule_id: string | null;
        revision: number;
        updated_at: number;
      }>(),
    // Granted mail input in a frozen payload is never selected.
    db
      .prepare(`SELECT lane,state,failure_code,attempts,revision,generation,updated_at,
        json_extract(payload_json,'$.manifestVersion') AS manifest_version
        FROM routing_dispatch_outbox WHERE raw_key=? ORDER BY lane LIMIT ?`)
      .bind(source.raw_key, limit + 1)
      .all<{
        lane: string;
        state: string;
        failure_code: string | null;
        attempts: number;
        revision: number;
        generation: number;
        updated_at: number;
        manifest_version: unknown;
      }>()
      .then((rows) => rows.results),
    db
      .prepare(`SELECT plugin_id,state,failure_code,attempts,rule_set_id,updated_at,
        json_extract(result_json,'$.category') AS category,
        json_extract(result_json,'$.urgent') AS urgent,
        json_extract(result_json,'$.evidenceCode') AS evidence_code,
        json_extract(result_json,'$.ruleId') AS rule_id
        FROM plugin_deliveries WHERE raw_key=? ORDER BY plugin_id LIMIT ?`)
      .bind(source.raw_key, limit + 1)
      .all<{
        plugin_id: string;
        state: string;
        failure_code: string | null;
        attempts: number;
        rule_set_id: number | null;
        updated_at: number;
        category: string | null;
        urgent: number | null;
        evidence_code: string | null;
        rule_id: string | null;
      }>()
      .then((rows) => rows.results),
    db
      .prepare(`SELECT policy_sha256,state,failure_code,result_json,updated_at
        FROM routing_classifications WHERE raw_key=? ORDER BY updated_at DESC,policy_sha256 LIMIT ?`)
      .bind(source.raw_key, limit + 1)
      .all<{
        policy_sha256: string;
        state: string;
        failure_code: string | null;
        result_json: string | null;
        updated_at: number;
      }>()
      .then((rows) => rows.results),
  ]);
  const offers = offerRows.slice(0, limit).map((row): OfferEvidence => ({
    lane: row.lane,
    state: row.state,
    failure_code: evidence(row.failure_code),
    revision: row.revision,
    generation: row.generation,
    attempts: row.attempts,
    manifest_version:
      typeof row.manifest_version === "string" ? row.manifest_version.slice(0, 128) : null,
    updated_at: new Date(row.updated_at).toISOString(),
  }));
  const deliveries = deliveryRows.slice(0, limit).map((row): DeliveryEvidence => ({
    plugin_id: row.plugin_id,
    state: row.state,
    failure_code: evidence(row.failure_code),
    attempts: row.attempts,
    revision: row.rule_set_id,
    category: row.category !== null && v.is(categorySchema, row.category) ? row.category : null,
    urgent: row.urgent === null ? null : row.urgent === 1,
    evidence_code: evidence(row.evidence_code),
    rule_id: ruleId(row.rule_id),
    updated_at: new Date(row.updated_at).toISOString(),
  }));
  const classifications = classificationRows.slice(0, limit).map((row): ClassificationEvidence => {
    const result = row.state === "pending" ? null : parsed(resolutionSchema, row.result_json);
    return {
      policy_sha256: row.policy_sha256,
      state: row.state,
      outcome: result?.outcome ?? null,
      category: result?.category ?? null,
      urgent: result?.urgent ?? null,
      evidence_code: result?.evidenceCode ?? null,
      failure_code: evidence(row.failure_code),
      updated_at: new Date(row.updated_at).toISOString(),
    };
  });
  const dispatchJob: JobEvidence | null = job
    ? {
        state: job.state,
        reason: evidence(job.failure_code),
        outcome: jobOutcome(job.outcome),
        rule_id: ruleId(job.rule_id),
        revision: job.revision,
        updated_at: new Date(job.updated_at).toISOString(),
      }
    : null;
  // The expiring rules of the rule set the job was decided under, and whether each still
  // applied to this mail (received before its expiry, fumi#500): null without a job or
  // when that set cannot be read.
  let expiringRules: { rule_id: string; expires_at: string; applied: boolean }[] | null = null;
  if (job) {
    try {
      const set = await readRuleSet(env.MAIL_CATALOG, job.revision);
      const received = routingReceivedAt(source.received_at);
      expiringRules = set
        ? set.rules.flatMap((rule) =>
            rule.expiresAt === undefined
              ? []
              : [
                  {
                    rule_id: rule.id,
                    expires_at: new Date(rule.expiresAt).toISOString(),
                    applied: received !== null && received < rule.expiresAt,
                  },
                ],
          )
        : null;
    } catch {
      expiringRules = null;
    }
  }
  // The same for the sender notes of the policy that classified the mail, while it is
  // still the newest policy (classifications name a policy only by its hash).
  let expiringNotes: { note_id: string; expires_at: string; applied: boolean }[] | null = null;
  if (classificationRows.length)
    try {
      const loaded = await loadRoutingPolicy(env);
      const sha = loaded ? await sha256Hex(loaded.input.bytes) : null;
      if (loaded && classificationRows.some((row) => row.policy_sha256 === sha)) {
        const policy = v.parse(routingPolicyConfigSchema, JSON.parse(loaded.input.text));
        const received = routingReceivedAt(source.received_at);
        expiringNotes = (policy.senderNotes ?? []).flatMap((note) =>
          note.expiresAt === undefined
            ? []
            : [
                {
                  note_id: note.id,
                  expires_at: note.expiresAt,
                  applied: received !== null && received < Date.parse(note.expiresAt),
                },
              ],
        );
      }
    } catch {
      expiringNotes = null;
    }

  return {
    message_id: source.message_id,
    received_at: source.received_at,
    provenance: source.provenance,
    decided_by: decidedBy(dispatchJob, offers, deliveries, classifications),
    dispatch: {
      job: dispatchJob,
      offers,
      offers_truncated: offerRows.length > limit,
      deliveries,
      deliveries_truncated: deliveryRows.length > limit,
    },
    classifications,
    classifications_truncated: classificationRows.length > limit,
    expiring_rules: expiringRules,
    expiring_sender_notes: expiringNotes,
    rule_id_note: RULE_ID_NOTE,
  };
}

/** Exported for the MCP tool's description. */
export const RULE_ID_NOTE =
  "Dispatch stores the deciding rule ID since 2026-12-11 (dispatch.job.rule_id for an outcome without a notification, the rule_id of the tayori-webhook delivery for one with); an older decision by a rule is rule_or_default. The revision is the id of the rule set the decision was made under (list_routing_rules with rule_set_id shows it, for rule sets stored since ADR 0020).";

export interface DecidedBy {
  kind: "plugin" | "rule" | "rule_or_default" | "classifier" | "unresolved" | "not_evaluated";
  plugin_id: string | null;
  rule_id: string | null;
  outcome: RuleOutcome | RoutingOutcome | null;
  category: string | null;
  evidence_code: string | null;
  revision: number | null;
}

function decidedBy(
  job: JobEvidence | null,
  offers: OfferEvidence[],
  deliveries: DeliveryEvidence[],
  classifications: ClassificationEvidence[],
): DecidedBy {
  const none: DecidedBy = {
    kind: "not_evaluated",
    plugin_id: null,
    rule_id: null,
    outcome: null,
    category: null,
    evidence_code: null,
    revision: null,
  };
  if (!job) return none;
  const base: DecidedBy = { ...none, revision: job.revision };
  const handled = offers.find(
    (offer) => offer.lane.startsWith("owner:") && offer.state === "handled",
  );
  if (handled) return { ...base, kind: "plugin", plugin_id: handled.lane.slice("owner:".length) };
  const notified =
    job.state === "ignored"
      ? undefined
      : deliveries.find((delivery) => delivery.plugin_id === TAYORI_WEBHOOK_PLUGIN);
  const code = notified?.evidence_code ?? job.reason;
  const outcome: DecidedBy["outcome"] = notified ? "notify" : job.outcome;
  if (code === "static_rule") {
    // The rule dispatch recorded beside its decision (migration 0035).
    const stored = notified ? notified.rule_id : job.rule_id;
    return {
      ...base,
      kind: stored ? "rule" : "rule_or_default",
      rule_id: stored,
      outcome,
      category: notified?.category ?? null,
      evidence_code: code,
    };
  }
  if (code?.startsWith("model_")) {
    const result = classifications.find((row) => row.evidence_code === code);
    return {
      ...base,
      kind: "classifier",
      outcome: result?.outcome ?? outcome,
      category: notified?.category ?? result?.category ?? null,
      evidence_code: code,
    };
  }
  return { ...base, kind: "unresolved", outcome, evidence_code: code };
}
