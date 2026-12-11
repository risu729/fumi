import {
  DISPATCH_CONFIG_KEY,
  loadDispatchConfiguration,
  parseDispatchArtifact,
} from "./routing-dispatch-config.ts";
import { fetchOwnerManifest, ownerBinding } from "./routing-owner-manifest.ts";
import { pinCandidateManifest } from "./routing-rule-changes.ts";
import { validateRoutingManifest } from "./routing.ts";

/**
 * fumi applies an owner's manifest update by itself (ADR 0015 decisions 4 and 5).
 *
 * Each scheduled pass reads every enabled owner's `manifest()` through the binding its
 * adoption names. New bytes are pinned only after two consecutive passes return the
 * same SHA-256, never at a lower `version`, never with another `pluginId` or a mode other
 * than `exclusive`, and only while dispatch is active on the stored revision, not paused,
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

/** Dotted versions compare part by part, numbers as numbers; other parts as text. */
export function compareManifestVersions(a: string, b: string): number {
  const left = a.split(/[.-]/);
  const right = b.split(/[.-]/);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const x = left[index];
    const y = right[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) return Number(x) - Number(y);
    return x < y ? -1 : 1;
  }
  return 0;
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
    config = await loadDispatchConfiguration(env.MAIL_ARCHIVE);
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
  /** Confirmed new bytes, by plugin ID. */
  const confirmed = new Map<string, string>();
  for (const adoption of config.adoptions) {
    if (!adoption.enabled) continue;
    const current = pinned.get(adoption.pluginId)!;
    // oxlint-disable-next-line no-await-in-loop -- At most sixteen owners, each bounded.
    const publication = await fetchOwnerManifest(ownerBinding(env, adoption.ref));
    if (!publication) {
      owners.push({ pluginId: adoption.pluginId, outcome: "unreadable" });
      continue;
    }
    if (publication.json === current) {
      // oxlint-disable-next-line no-await-in-loop -- One small statement per owner.
      await db
        .prepare("DELETE FROM routing_owner_manifest_sightings WHERE plugin_id=?")
        .bind(adoption.pluginId)
        .run();
      // oxlint-disable-next-line no-await-in-loop -- Keeps the candidate on the same bytes.
      await syncCandidate(env.MAIL_ARCHIVE, adoption.pluginId, current, now);
      owners.push({ pluginId: adoption.pluginId, outcome: "unchanged" });
      continue;
    }
    const outcome = refusal(publication.json, adoption.pluginId, adoption.version);
    if (outcome) {
      owners.push({ pluginId: adoption.pluginId, outcome });
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- One small statement per owner.
    const seen = await db
      .prepare("SELECT sha256 FROM routing_owner_manifest_sightings WHERE plugin_id=?")
      .bind(adoption.pluginId)
      .first<{ sha256: string }>();
    if (seen?.sha256 !== publication.sha256) {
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
    confirmed.set(adoption.pluginId, publication.json);
    owners.push({ pluginId: adoption.pluginId, outcome: "waiting" });
  }
  if (confirmed.size === 0) return { status: "checked", owners };

  const hold = await holdReason(db, config);
  if (hold) return { status: "held", hold, owners };
  const stored = JSON.parse(config.json) as {
    revision: number;
    routing: { manifests: { json: string }[] };
  };
  stored.revision += 1;
  stored.routing.manifests = stored.routing.manifests.map((entry) => {
    const pluginId = (JSON.parse(entry.json) as { pluginId: string }).pluginId;
    return { json: confirmed.get(pluginId) ?? entry.json };
  });
  const next = JSON.stringify(stored);
  try {
    const parsed = await parseDispatchArtifact(next);
    // Only the pinned manifests may change: never the generation or the destination.
    if (
      parsed.artifact.generation !== config.artifact.generation ||
      parsed.destinationSha256 !== config.destinationSha256
    )
      throw new Error("Invalid dispatch configuration");
  } catch {
    for (const owner of owners)
      if (confirmed.has(owner.pluginId)) owner.outcome = "refused_invalid";
    return { status: "checked", owners };
  }
  const written = await env.MAIL_ARCHIVE.put(DISPATCH_CONFIG_KEY, next, {
    onlyIf: { etagMatches: config.etag },
    httpMetadata: { contentType: "application/json" },
  });
  if (!written) return { status: "held", hold: "conflict", owners };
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

/** Bytes fumi never pins, whatever the owner publishes. */
function refusal(json: string, pluginId: string, version: string): OwnerRepinOutcome | null {
  let manifest;
  try {
    manifest = validateRoutingManifest(json);
  } catch {
    return "refused_invalid";
  }
  // The plugin ID names the owner's lane and its operation IDs.
  if (manifest.pluginId !== pluginId) return "refused_plugin_id";
  if (manifest.mode !== "exclusive") return "refused_mode";
  // A gradual deployment can serve old and new bytes in turn: never go back.
  if (compareManifestVersions(manifest.version, version) < 0) return "refused_version";
  return null;
}

/** Writing now could cut an attempt short or clear a deliberate pause. */
async function holdReason(
  db: D1DatabaseSession,
  config: NonNullable<Awaited<ReturnType<typeof loadDispatchConfiguration>>>,
): Promise<Hold> {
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
