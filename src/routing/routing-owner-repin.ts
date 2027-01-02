import {
  compileRuleSet,
  type DispatchConfiguration,
  loadDispatchConfiguration,
} from "./routing-dispatch-config.ts";
import { fetchOwnerManifest, ownerBinding } from "./routing-owner-manifest.ts";
import { ruleSetStatements, type StoredRuleSet } from "./routing-config-store.ts";
import { type RoutingAdoption, validateRoutingManifest } from "./routing.ts";
import { type MailTaskEnvironment, queueMessageSweep } from "../shared/mail-tasks.ts";

/**
 * fumi applies an owner's manifest update by itself (ADR 0015, amendment 2027-01-02).
 *
 * The five-minute cron reads every enabled owner's `manifest()` through the binding its
 * adoption names, and pins bytes that differ from the pinned copy the first time it reads
 * them: never with another `pluginId` or another mode than the pinned one, never when the
 * loader would refuse them, and only while dispatch is active on the stored revision and not
 * paused. The next rule set is the newest with only these manifests replaced, passes the
 * loader's full check before it is written, and is stored behind the newest-id fence
 * (ADR 0020).
 * It is never activated here: the sweep that is queued moves to it as for any revision. An
 * unreadable owner keeps its pinned copy.
 */
export interface OwnerRepinEnvironment extends MailTaskEnvironment {
  MAIL_CATALOG: D1Database;
}

export type OwnerRepinOutcome =
  | "unchanged"
  | "unreadable"
  | "waiting"
  | "pinned"
  | "refused_plugin_id"
  | "refused_mode"
  | "refused_invalid";

/** Why the pass wrote nothing even though an owner has new bytes. */
type Hold = "not_active" | "conflict" | null;

interface Control {
  revision: number;
  accepting: number;
  paused: number;
}

export async function repinOwnerManifests(
  env: OwnerRepinEnvironment,
  now = Date.now(),
): Promise<{
  status: "disabled" | "invalid_config" | "checked" | "pinned" | "held";
  hold?: Hold;
  owners: { pluginId: string; outcome: OwnerRepinOutcome }[];
}> {
  let config;
  try {
    config = await loadDispatchConfiguration(env);
  } catch {
    return { status: "invalid_config", owners: [] };
  }
  if (!config) return { status: "disabled", owners: [] };
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const pinned = new Map(config.stored.owners.map((owner) => [owner.pluginId, owner.manifestJson]));
  const owners: { pluginId: string; outcome: OwnerRepinOutcome }[] = [];
  /** New bytes to pin, by plugin ID. */
  const updates = new Map<string, string>();
  for (const adoption of config.adoptions.filter((item) => item.enabled)) {
    const current = pinned.get(adoption.pluginId)!;
    // oxlint-disable-next-line no-await-in-loop -- At most sixteen owners, each bounded.
    const publication = await fetchOwnerManifest(ownerBinding(env, adoption.ref));
    if (!publication) {
      owners.push({ pluginId: adoption.pluginId, outcome: "unreadable" });
      continue;
    }
    if (publication.json === current) {
      owners.push({ pluginId: adoption.pluginId, outcome: "unchanged" });
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- Checked alone, so one owner's bad bytes never hold another's.
    const outcome = await refusal(config, publication.json, adoption, now);
    if (outcome) {
      owners.push({ pluginId: adoption.pluginId, outcome });
      continue;
    }
    updates.set(adoption.pluginId, publication.json);
    owners.push({ pluginId: adoption.pluginId, outcome: "waiting" });
  }
  if (updates.size === 0) return { status: "checked", owners };

  const hold = await holdReason(db, config);
  if (hold) return { status: "held", hold, owners };
  const next = await nextRuleSet(config, updates, now);
  if (!next) {
    // Each owner's bytes passed alone; together they do not (the size bound, say).
    for (const owner of owners) if (updates.has(owner.pluginId)) owner.outcome = "refused_invalid";
    return { status: "checked", owners };
  }
  if (!(await writeNext(db, config, next))) return { status: "held", hold: "conflict", owners };
  for (const owner of owners) if (updates.has(owner.pluginId)) owner.outcome = "pinned";
  await queueMessageSweep(env);
  return { status: "pinned", owners };
}

/** Store the next rule set (ADR 0020). False when another writer came first. */
async function writeNext(
  db: D1DatabaseSession,
  config: DispatchConfiguration,
  next: StoredRuleSet,
): Promise<boolean> {
  try {
    await db.batch(ruleSetStatements(db, next, config.stored.id));
    return true;
  } catch {
    return false;
  }
}

/** The stored rule set with these manifests replaced, as the next one, or null when the
 * loader refuses it. */
async function nextRuleSet(
  config: DispatchConfiguration,
  replacements: Map<string, string>,
  now: number,
): Promise<StoredRuleSet | null> {
  const next: StoredRuleSet = {
    ...config.stored,
    id: config.stored.id + 1,
    createdAt: now,
    createdBy: "fumi",
    operation: "manifest",
    ruleId: null,
    rolledBackTo: null,
    owners: config.stored.owners.map((owner) => ({
      ...owner,
      manifestJson: replacements.get(owner.pluginId) ?? owner.manifestJson,
    })),
  };
  try {
    await compileRuleSet(next);
    return next;
  } catch {
    return null;
  }
}

/** Bytes fumi never pins, whatever the owner publishes. */
async function refusal(
  config: DispatchConfiguration,
  json: string,
  adoption: Pick<RoutingAdoption, "pluginId" | "mode">,
  now: number,
): Promise<OwnerRepinOutcome | null> {
  // The owner's binding already checked these bytes, so this does not throw.
  const manifest = await validateRoutingManifest(json);
  // The plugin ID names the owner's lane and its operation IDs.
  if (manifest.pluginId !== adoption.pluginId) return "refused_plugin_id";
  // Only a person makes an owner of an observer or the reverse (ADR 0031).
  if (manifest.mode !== adoption.mode) return "refused_mode";
  // Everything else the loader checks for an adopted owner, with only this one changed.
  if (!(await nextRuleSet(config, new Map([[adoption.pluginId, json]]), now)))
    return "refused_invalid";
  return null;
}

/** Only dispatch that runs on the stored rule set gets a next one: never a paused one. */
async function holdReason(db: D1DatabaseSession, config: DispatchConfiguration): Promise<Hold> {
  const control = await db
    .prepare("SELECT revision,accepting,paused FROM routing_dispatch_control WHERE id=1")
    .first<Control>();
  if (
    !config.stored.enabled ||
    !control ||
    control.revision !== config.stored.id ||
    control.accepting !== 1 ||
    control.paused !== 0
  )
    return "not_active";
  return null;
}
