import {
  DISPATCH_CONFIG_KEY,
  loadDispatchConfiguration,
  parseDispatchArtifact,
} from "./routing-dispatch-config.ts";
import { fetchOwnerManifest, ownerBinding } from "./routing-owner-manifest.ts";
import { ruleSetFromArtifact, ruleSetStatements } from "./routing-config-store.ts";
import { pinCandidateManifest } from "./routing-rule-changes.ts";

/**
 * fumi applies an owner's manifest update by itself (ADR 0015 decisions 4 and 5).
 *
 * Each scheduled pass reads every enabled owner's `manifest()` through the binding its
 * adoption names. New bytes are pinned only after two consecutive reads, at most fifteen
 * minutes apart, return the same SHA-256; never unless their `version` is above the pinned
 * one, never with another `pluginId` or a mode other than `exclusive`, never when the
 * loader would refuse them; and only while dispatch is active on the stored revision, not paused,
 * with no outbox row `sending` or `uncertain`. The next revision of the dispatch artifact
 * keeps its generation and destination, passes the loader's full check before it is
 * written, and is written on the etag that was read. It is never activated here: the
 * next repair moves to it as for any revision. An unreadable owner keeps its pinned copy.
 */
export interface OwnerRepinEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_CATALOG: D1Database;
}

export type OwnerRepinOutcome =
  | "unchanged"
  | "unreadable"
  | "first_sighting"
  | "waiting"
  | "pinned"
  | "refused_plugin_id"
  | "refused_mode"
  | "refused_version"
  | "refused_invalid";

/** Why the pass wrote nothing even though an owner's new bytes were confirmed. */
type Hold = "not_active" | "in_flight" | "conflict" | null;

interface Control {
  revision: number;
  configuration_sha256: string;
  accepting: number;
  paused: number;
}

/** One dot-separated part: numbers as numbers (any length, leading zeros ignored) and
 * below text, text by code unit. */
function compareParts(x: string, y: string): number {
  const xNumber = /^\d+$/.test(x);
  const yNumber = /^\d+$/.test(y);
  if (xNumber && yNumber) {
    const a = x.replace(/^0+(?=\d)/, "");
    const b = y.replace(/^0+(?=\d)/, "");
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (xNumber !== yNumber) return xNumber ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Semantic-version order on any manifest version: the part before the first `-` compares
 * part by part on `.`, a missing part counting as `0` (`1.0` equals `1.0.0`, `1.10.0` is
 * above `1.9.0`); a version with a prerelease after `-` is below the same version without
 * one (`1.0.0-rc.1` is below `1.0.0`), and prereleases compare part by part, a shorter one
 * being lower when it is a prefix of the other.
 */
export function compareManifestVersions(a: string, b: string): number {
  const [leftCore, leftPre] = split(a);
  const [rightCore, rightPre] = split(b);
  for (let index = 0; index < Math.max(leftCore.length, rightCore.length); index++) {
    const order = compareParts(leftCore[index] ?? "0", rightCore[index] ?? "0");
    if (order !== 0) return order;
  }
  if (leftPre === undefined || rightPre === undefined) {
    if (leftPre === rightPre) return 0;
    return leftPre === undefined ? 1 : -1;
  }
  for (let index = 0; index < Math.max(leftPre.length, rightPre.length); index++) {
    const x = leftPre[index];
    const y = rightPre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const order = compareParts(x, y);
    if (order !== 0) return order;
  }
  return 0;
}
function split(version: string): [string[], string[] | undefined] {
  const dash = version.indexOf("-");
  if (dash < 0) return [version.split("."), undefined];
  return [version.slice(0, dash).split("."), version.slice(dash + 1).split(".")];
}

/** A sighting older than this no longer counts as the previous read. */
export const SIGHTING_MAX_AGE_MS = 15 * 60 * 1000;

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
  const pinned = new Map(
    config.artifact.routing.manifests.map((entry) => [
      (JSON.parse(entry.json) as { pluginId: string }).pluginId,
      entry.json,
    ]),
  );
  const owners: { pluginId: string; outcome: OwnerRepinOutcome }[] = [];
  const enabled = config.adoptions.filter((adoption) => adoption.enabled);
  // A sighting belongs to an enabled adopted owner; any other is stale.
  await db
    .prepare(
      `DELETE FROM routing_owner_manifest_sightings WHERE plugin_id NOT IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(enabled.map((adoption) => adoption.pluginId)))
    .run();
  const forget = (pluginId: string) =>
    db
      .prepare("DELETE FROM routing_owner_manifest_sightings WHERE plugin_id=?")
      .bind(pluginId)
      .run();
  /** Confirmed new bytes, by plugin ID. */
  const confirmed = new Map<string, string>();
  for (const adoption of enabled) {
    const current = pinned.get(adoption.pluginId)!;
    // oxlint-disable-next-line no-await-in-loop -- At most sixteen owners, each bounded.
    const publication = await fetchOwnerManifest(ownerBinding(env, adoption.ref));
    if (!publication) {
      owners.push({ pluginId: adoption.pluginId, outcome: "unreadable" });
      continue;
    }
    if (publication.json === current) {
      // oxlint-disable-next-line no-await-in-loop -- One small statement per owner.
      await forget(adoption.pluginId);
      // oxlint-disable-next-line no-await-in-loop -- Keeps the candidate on the same bytes.
      await syncCandidate(env.MAIL_ARCHIVE, adoption.pluginId, current, now);
      owners.push({ pluginId: adoption.pluginId, outcome: "unchanged" });
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- Checked alone, so one owner's bad bytes never hold another's.
    const outcome = await refusal(config, publication.json, adoption);
    if (outcome) {
      // A refused read breaks the run of identical reads.
      // oxlint-disable-next-line no-await-in-loop -- One small statement per owner.
      await forget(adoption.pluginId);
      owners.push({ pluginId: adoption.pluginId, outcome });
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- One small statement per owner.
    const seen = await db
      .prepare("SELECT sha256,seen_at FROM routing_owner_manifest_sightings WHERE plugin_id=?")
      .bind(adoption.pluginId)
      .first<{ sha256: string; seen_at: number }>();
    if (
      seen?.sha256 !== publication.sha256 ||
      now - seen.seen_at > SIGHTING_MAX_AGE_MS ||
      now < seen.seen_at
    ) {
      // oxlint-disable-next-line no-await-in-loop -- One small statement per owner.
      await db
        .prepare(
          `INSERT INTO routing_owner_manifest_sightings(plugin_id,sha256,seen_at) VALUES(?,?,?)
          ON CONFLICT(plugin_id) DO UPDATE SET sha256=excluded.sha256,seen_at=excluded.seen_at`,
        )
        .bind(adoption.pluginId, publication.sha256, now)
        .run();
      owners.push({ pluginId: adoption.pluginId, outcome: "first_sighting" });
      continue;
    }
    // The window runs from the previous read, so a long hold never restarts the count.
    // oxlint-disable-next-line no-await-in-loop -- One small statement per owner.
    await db
      .prepare("UPDATE routing_owner_manifest_sightings SET seen_at=? WHERE plugin_id=?")
      .bind(now, adoption.pluginId)
      .run();
    confirmed.set(adoption.pluginId, publication.json);
    owners.push({ pluginId: adoption.pluginId, outcome: "waiting" });
  }
  if (confirmed.size === 0) return { status: "checked", owners };

  const hold = await holdReason(db, config);
  if (hold) return { status: "held", hold, owners };
  const next = await nextArtifact(config, confirmed);
  if (!next) {
    // Each owner's bytes passed alone; together they do not (the size bound, say). As for
    // any refusal, the sightings go, so the next reads start the count again.
    for (const owner of owners)
      if (confirmed.has(owner.pluginId)) owner.outcome = "refused_invalid";
    for (const pluginId of confirmed.keys())
      // oxlint-disable-next-line no-await-in-loop -- One small statement per owner.
      await forget(pluginId);
    return { status: "checked", owners };
  }
  if (!(await writeNext(env, db, config, next, now)))
    return { status: "held", hold: "conflict", owners };
  for (const owner of owners) if (confirmed.has(owner.pluginId)) owner.outcome = "pinned";
  await db.batch(
    [...confirmed.keys()].map((pluginId) =>
      db.prepare("DELETE FROM routing_owner_manifest_sightings WHERE plugin_id=?").bind(pluginId),
    ),
  );
  for (const [pluginId, json] of confirmed)
    // oxlint-disable-next-line no-await-in-loop -- The candidate is one object.
    await syncCandidate(env.MAIL_ARCHIVE, pluginId, json, now);
  return { status: "pinned", owners };
}

type LoadedDispatch = NonNullable<Awaited<ReturnType<typeof loadDispatchConfiguration>>>;

/** Store the next revision: a new rule set in D1 once the configuration lives there
 * (ADR 0020), else the R2 object on the etag that was read. False when another writer
 * came first. */
async function writeNext(
  env: OwnerRepinEnvironment,
  db: D1DatabaseSession,
  config: LoadedDispatch,
  next: string,
  now: number,
): Promise<boolean> {
  if (config.stored) {
    const parsed = await parseDispatchArtifact(next);
    const times = new Map(config.stored.rules.map((rule) => [rule.id, rule]));
    const set = ruleSetFromArtifact(
      parsed.artifact,
      {
        createdAt: now,
        createdBy: "fumi",
        operation: "manifest",
        ruleId: null,
        rolledBackTo: null,
      },
      times,
    );
    try {
      await db.batch(ruleSetStatements(db, set, config.stored.id));
      return true;
    } catch {
      return false;
    }
  }
  if (config.etag === null) return false;
  return !!(await env.MAIL_ARCHIVE.put(DISPATCH_CONFIG_KEY, next, {
    onlyIf: { etagMatches: config.etag },
    httpMetadata: { contentType: "application/json" },
  }));
}

/** The stored artifact with these snapshots replaced and the next revision, or null when
 * the loader refuses it or it would change the generation or the destination. */
async function nextArtifact(
  config: LoadedDispatch,
  replacements: Map<string, string>,
): Promise<string | null> {
  const stored = JSON.parse(config.json) as {
    revision: number;
    routing: { manifests: { json: string }[] };
  };
  stored.revision += 1;
  stored.routing.manifests = stored.routing.manifests.map((entry) => {
    const pluginId = (JSON.parse(entry.json) as { pluginId: string }).pluginId;
    return { json: replacements.get(pluginId) ?? entry.json };
  });
  const next = JSON.stringify(stored);
  try {
    const parsed = await parseDispatchArtifact(next);
    // Only the pinned manifests may change: never the generation or the destination.
    if (
      parsed.artifact.generation !== config.artifact.generation ||
      parsed.destinationSha256 !== config.destinationSha256
    )
      return null;
  } catch {
    return null;
  }
  return next;
}

/** Bytes fumi never pins, whatever the owner publishes. */
async function refusal(
  config: LoadedDispatch,
  json: string,
  adoption: { pluginId: string; version: string },
): Promise<OwnerRepinOutcome | null> {
  // The owner's binding already checked the manifest contract and its SHA-256.
  const manifest = JSON.parse(json) as { pluginId: string; mode: string; version: string };
  // The plugin ID names the owner's lane and its operation IDs.
  if (manifest.pluginId !== adoption.pluginId) return "refused_plugin_id";
  if (manifest.mode !== "exclusive") return "refused_mode";
  // A gradual deployment can serve old and new bytes in turn: never go back, and new
  // bytes need a new version, so two deployments cannot take turns being pinned.
  if (compareManifestVersions(manifest.version, adoption.version) <= 0) return "refused_version";
  // Everything else the loader checks for an adopted owner, with only this one changed.
  if (!(await nextArtifact(config, new Map([[adoption.pluginId, json]])))) return "refused_invalid";
  return null;
}

/** Writing now could cut an attempt short or clear a deliberate pause. */
async function holdReason(db: D1DatabaseSession, config: LoadedDispatch): Promise<Hold> {
  const control = await db
    .prepare(
      "SELECT revision,configuration_sha256,accepting,paused FROM routing_dispatch_control WHERE id=1",
    )
    .first<Control>();
  if (
    !config.artifact.enabled ||
    !control ||
    control.revision !== config.artifact.revision ||
    control.configuration_sha256 !== config.configurationSha256 ||
    control.accepting !== 1 ||
    control.paused !== 0
  )
    return "not_active";
  const busy = await db
    .prepare(
      "SELECT 1 AS busy FROM routing_dispatch_outbox WHERE state IN ('sending','uncertain') LIMIT 1",
    )
    .first<{ busy: number }>();
  return busy ? "in_flight" : null;
}

/** The candidate follows the bytes the dispatch artifact pins; it never dispatches. */
async function syncCandidate(bucket: R2Bucket, pluginId: string, json: string, now: number) {
  try {
    await pinCandidateManifest(bucket, pluginId, json, new Date(now));
  } catch {
    // A conflict or an outage: the next pass tries again.
  }
}
