import * as v from "valibot";
import { sha256Hex } from "../shared/model-request.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import {
  listPolicies,
  policyJson,
  policyStatements,
  readPolicy,
  type SenderNote,
  type StoredPolicy,
} from "./routing-config-store.ts";
import { POLICY_BYTES, routingPolicyConfigSchema } from "./routing-policy.ts";
import { RuleChangeError } from "./routing-rule-changes.ts";
import { routingInstantSchema } from "./routing.ts";

/** Sender notes as the tools take them, with `expires_at` as a `toISOString` instant,
 * as stored notes (milliseconds). A date that does not exist is `invalid_arguments`. */
export function senderNotesFromInput(
  notes: readonly (Omit<SenderNote, "expiresAt"> & { expires_at?: string | undefined })[],
): SenderNote[] {
  return notes.map(({ expires_at, ...note }) => {
    if (expires_at === undefined) return { ...note, ignore: [...note.ignore] };
    if (!v.is(routingInstantSchema, expires_at))
      throw new RuleChangeError("invalid_arguments", "sender_notes");
    return { ...note, ignore: [...note.ignore], expiresAt: Date.parse(expires_at) };
  });
}

/**
 * The live classifier policy over MCP (ADR 0020). Each change reads the newest policy,
 * builds the whole next one, checks it with the policy validator the classifier uses,
 * and inserts it as id `expected + 1`; another writer that came first makes the insert
 * fail and nothing is written. The next classification uses the new policy. The
 * instructions are private configuration and are never logged.
 */
export interface PolicyFields {
  enabled?: boolean | undefined;
  model?: string | undefined;
  instructions?: string | undefined;
  minimumConfidence?: number | undefined;
  maxCallsPerDay?: number | undefined;
  allowModelIgnore?: boolean | undefined;
  allowSpamIgnore?: boolean | undefined;
  /** Null removes it. */
  closeCheckModel?: string | null | undefined;
  linkSelectionEnabled?: boolean | undefined;
  /** The whole list, replacing the current notes; empty removes them all. */
  senderNotes?: SenderNote[] | undefined;
}
export type PolicyChange =
  | ({ operation: "update"; expectedPolicyId: number } & PolicyFields)
  | { operation: "rollback"; expectedPolicyId: number; toPolicyId: number };

const POLICY_LIST_LIMIT = 20;

/** The content columns, compared to tell an unchanged policy and the call's own write. */
const content = (policy: StoredPolicy) => policyJson(policy);

function publicPolicy(policy: StoredPolicy, policySha256: string, now: number) {
  return {
    id: policy.id,
    created_at: new Date(policy.createdAt).toISOString(),
    created_by: policy.createdBy,
    operation: policy.operation,
    rolled_back_to: policy.rolledBackTo,
    enabled: policy.enabled,
    provider: policy.provider,
    model: policy.model,
    instructions: policy.instructions,
    minimum_confidence: policy.minimumConfidence,
    max_calls_per_day: policy.maxCallsPerDay,
    allow_model_ignore: policy.allowModelIgnore,
    allow_spam_ignore: policy.allowSpamIgnore,
    close_check_model: policy.closeCheckModel,
    link_selection_enabled: policy.linkSelectionEnabled,
    // An expired note stays listed until it is removed; the classifier reads it for no
    // mail received since (fumi#500).
    sender_notes: policy.senderNotes.map(({ expiresAt, ...note }) => ({
      ...note,
      ignore: [...note.ignore],
      expires_at: expiresAt === undefined ? null : new Date(expiresAt).toISOString(),
      expired: expiresAt !== undefined && now >= expiresAt,
    })),
    policy_sha256: policySha256,
  };
}

/** The policy as the classifier reads it, or null when it would not accept it; its hash
 * is the classification cache key. */
async function checked(policy: StoredPolicy) {
  const text = content(policy);
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength > POLICY_BYTES) return null;
  if (!v.is(routingPolicyConfigSchema, JSON.parse(text) as unknown)) return null;
  return sha256Hex(bytes);
}

/** The newest policy, or the one with `policyId`, and the newest 20 policies. */
export async function getRoutingPolicy(
  database: D1Database,
  policyId: number | undefined,
): Promise<{
  status: "configured" | "absent" | "not_found" | "unreadable" | "unavailable";
  policy: ReturnType<typeof publicPolicy> | null;
  policies: Awaited<ReturnType<typeof listPolicies>> | null;
}> {
  let policy, policies;
  try {
    policy = await readPolicy(database, policyId);
    policies = await listPolicies(database, POLICY_LIST_LIMIT);
  } catch {
    return { status: "unavailable", policy: null, policies: null };
  }
  if (!policy)
    return { status: policyId === undefined ? "absent" : "not_found", policy: null, policies };
  const sha = await checked(policy);
  if (!sha) return { status: "unreadable", policy: null, policies };
  return { status: "configured", policy: publicPolicy(policy, sha, Date.now()), policies };
}

function nextPolicy(
  current: StoredPolicy,
  target: StoredPolicy | null,
  change: PolicyChange,
  principal: MailPrincipal,
  now: number,
): StoredPolicy {
  const base = {
    id: current.id + 1,
    createdAt: now,
    createdBy: principal.id,
  };
  if (change.operation === "rollback") {
    if (!target) throw new RuleChangeError("policy_not_found", "to_policy_id");
    return {
      ...target,
      ...base,
      operation: "rollback",
      rolledBackTo: target.id,
    };
  }
  return {
    ...current,
    ...base,
    operation: "update",
    rolledBackTo: null,
    enabled: change.enabled ?? current.enabled,
    model: change.model ?? current.model,
    instructions: change.instructions ?? current.instructions,
    minimumConfidence: change.minimumConfidence ?? current.minimumConfidence,
    maxCallsPerDay: change.maxCallsPerDay ?? current.maxCallsPerDay,
    allowModelIgnore: change.allowModelIgnore ?? current.allowModelIgnore,
    allowSpamIgnore: change.allowSpamIgnore ?? current.allowSpamIgnore,
    closeCheckModel:
      change.closeCheckModel === undefined ? current.closeCheckModel : change.closeCheckModel,
    linkSelectionEnabled: change.linkSelectionEnabled ?? current.linkSelectionEnabled,
    senderNotes: change.senderNotes ?? current.senderNotes,
  };
}

/** After a failed insert: returns when the policy at the attempted id is this call's own
 * (the batch committed and then threw), otherwise throws the matching code. */
async function failedInsert(database: D1Database, current: StoredPolicy, next: StoredPolicy) {
  let written, newest;
  try {
    written = await readPolicy(database, next.id);
    newest = await database
      .withSession("first-primary")
      .prepare("SELECT max(id) AS id FROM routing_policies")
      .first<{ id: number | null }>();
  } catch {
    throw new RuleChangeError("configuration_unavailable");
  }
  if (
    written &&
    written.createdBy === next.createdBy &&
    written.createdAt === next.createdAt &&
    written.operation === next.operation &&
    written.rolledBackTo === next.rolledBackTo &&
    content(written) === content(next)
  )
    return;
  if (written || newest?.id !== current.id)
    throw new RuleChangeError("configuration_conflict", "expected_policy_id");
  throw new RuleChangeError("configuration_unavailable");
}

export async function changeRoutingPolicy(
  database: D1Database,
  principal: MailPrincipal,
  change: PolicyChange,
  now = Date.now(),
) {
  // A lone surrogate would be stored as U+FFFD and change the hash the classifier keys
  // its cache by.
  if (change.operation === "update" && change.instructions?.isWellFormed() === false)
    throw new RuleChangeError("invalid_arguments", "instructions");
  if (
    change.operation === "update" &&
    change.senderNotes?.some((note) => !note.text.isWellFormed() || !note.value.isWellFormed())
  )
    throw new RuleChangeError("invalid_arguments", "sender_notes");
  let current, target;
  try {
    current = await readPolicy(database);
    target =
      change.operation === "rollback" && current && current.id === change.expectedPolicyId
        ? await readPolicy(database, change.toPolicyId)
        : null;
  } catch {
    throw new RuleChangeError("configuration_unavailable");
  }
  // No policy is stored: the classifier holds mail and there is nothing to change.
  if (!current) throw new RuleChangeError("configuration_absent");
  if (current.id !== change.expectedPolicyId)
    throw new RuleChangeError("configuration_conflict", "expected_policy_id");
  // A new or changed expiry must be later than now; a note may keep the one it has,
  // passed or not (fumi#500).
  if (change.operation === "update") {
    const kept = new Map(current.senderNotes.map((note) => [note.id, note.expiresAt]));
    if (
      change.senderNotes?.some(
        (note) =>
          note.expiresAt !== undefined &&
          note.expiresAt !== kept.get(note.id) &&
          note.expiresAt <= now,
      )
    )
      throw new RuleChangeError("rule_expiry_past", "sender_notes");
  }
  const next = nextPolicy(current, target, change, principal, now);
  const path =
    change.operation === "rollback"
      ? "to_policy_id"
      : change.senderNotes !== undefined && change.instructions === undefined
        ? "sender_notes"
        : "instructions";
  if (content(next) === content(current))
    throw new RuleChangeError("configuration_unchanged", path === "to_policy_id" ? path : null);
  if (new TextEncoder().encode(content(next)).byteLength > POLICY_BYTES)
    throw new RuleChangeError("configuration_too_large", path);
  const policySha256 = await checked(next);
  if (!policySha256) throw new RuleChangeError("configuration_invalid");
  const db = database.withSession("first-primary");
  try {
    await db.batch(policyStatements(db, next, current.id));
  } catch {
    await failedInsert(database, current, next);
  }
  // Who changed which policy and when; never the instructions or the model's settings.
  console.log(
    JSON.stringify({
      event: "routing_policy_change",
      operation: change.operation,
      principal_id: principal.id,
      policy_id: next.id,
      previous_policy_id: current.id,
    }),
  );
  return {
    operation: change.operation,
    policy_id: next.id,
    previous_policy_id: current.id,
    rolled_back_to: next.rolledBackTo,
    policy_sha256: policySha256,
    changed_by: principal.id,
    changed_at: new Date(now).toISOString(),
  };
}
