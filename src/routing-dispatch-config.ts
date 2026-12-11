import * as v from "valibot";
import { compileShadowRouter } from "./routing.ts";
import {
  adapterSchema,
  notificationAdapterSchema,
  dispatchDigest,
  readDispatchBytes,
} from "./plugin-offer.ts";

export const DISPATCH_CONFIG_KEY = "config/routing-dispatch-v1.json";
export const offerFieldSchema = v.picklist([
  "subject",
  "from",
  "to",
  "hasAttachments",
  "channel",
  "envelope",
  "text",
  "signIn",
  "authenticatedDomain",
]);
export type OfferField = v.InferOutput<typeof offerFieldSchema>;
/** Offer fields that only an exclusive owner may be granted (ADR 0014). */
export const OWNER_ONLY_FIELDS = ["signIn", "authenticatedDomain"] as const;
const id = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
const positive = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const grant = v.pipe(
  v.array(offerFieldSchema),
  v.maxLength(9),
  v.check((fields) => new Set(fields).size === fields.length),
);
/** A UTC instant in `Date.prototype.toISOString` form, the form of `received_at`. */
const instant = v.pipe(
  v.string(),
  v.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  v.check((value) => {
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value;
  }),
);
const artifactSchema = v.strictObject({
  schemaVersion: v.literal(1),
  revision: positive,
  generation: positive,
  enabled: v.boolean(),
  routing: v.strictObject({
    configJson: v.pipe(v.string(), v.maxLength(64 * 1024)),
    manifests: v.pipe(
      v.array(
        v.strictObject({
          json: v.pipe(v.string(), v.maxLength(8192)),
          // Absent for an owner named once (ADR 0015): its binding authenticates it.
          authenticatedOrigin: v.optional(v.pipe(v.string(), v.maxLength(256))),
        }),
      ),
      v.maxLength(16),
    ),
  }),
  destination: v.nullable(
    v.strictObject({ id, adapter: notificationAdapterSchema, offerFields: grant }),
  ),
  /** Mail received before this instant is never notified. */
  notifyReceivedAfter: v.optional(instant),
  /** Owners of legacy adoptions only. An owner named once (ADR 0015) is derived from
   * its adoption and pinned manifest, so it has no entry here. */
  owners: v.optional(
    v.pipe(
      v.array(v.strictObject({ handlerRef: id, adapter: adapterSchema, offerFields: grant })),
      v.maxLength(16),
    ),
    [],
  ),
});
/** The RPC deadline of an owner named once (ADR 0015). */
export const NAMED_OWNER_TIMEOUT_MS = 5000;

/** The dispatch artifact or its activation state could not be read from storage. */
export class DispatchConfigurationUnavailableError extends Error {
  constructor() {
    super("Dispatch configuration unavailable");
  }
}

export async function loadDispatchConfiguration(bucket: R2Bucket) {
  let object: R2ObjectBody | null;
  try {
    object = await bucket.get(DISPATCH_CONFIG_KEY);
  } catch {
    throw new DispatchConfigurationUnavailableError();
  }
  if (!object) return null;
  if (object.size > 256 * 1024) {
    await Promise.race([object.body.cancel().catch(() => undefined), Promise.resolve()]);
    throw new Error("Invalid dispatch configuration");
  }
  const json = await readDispatchBytes(object.body, 256 * 1024, 5000);
  const artifact = v.parse(artifactSchema, JSON.parse(json) as unknown);
  const router = await compileShadowRouter(artifact.routing.configJson, artifact.routing.manifests);
  const adoptions = router.adoptions;
  // An enabled owner named once is offered what its pinned manifest asks for, through the
  // binding its `ref` names (ADR 0015).
  const owners: DispatchOwner[] = [
    ...artifact.owners,
    ...adoptions.flatMap((adoption) =>
      adoption.ref !== undefined && adoption.enabled
        ? [
            {
              handlerRef: adoption.handlerRef,
              adapter: {
                kind: "rpc" as const,
                serviceRef: adoption.ref,
                timeoutMs: NAMED_OWNER_TIMEOUT_MS,
              },
              offerFields: [...adoption.offerInputFields],
            },
          ]
        : [],
    ),
  ];
  if (new Set(owners.map((owner) => owner.handlerRef)).size !== owners.length)
    throw new Error("Invalid dispatch configuration");
  // Without a cutoff, configuring a destination would notify every held backlog source.
  if (artifact.destination && artifact.notifyReceivedAfter === undefined)
    throw new Error("Invalid dispatch configuration");
  // A generic webhook carries identifiers and classification only; its receiver
  // reads mail through fumi's MCP tools (ADR 0003).
  if (
    artifact.destination?.adapter.kind === "webhook" &&
    artifact.destination.offerFields.length > 0
  )
    throw new Error("Invalid dispatch configuration");
  // Codes, sign-in links and the authenticated domain go only to an exclusive owner,
  // never into a notification (ADR 0014).
  if (
    artifact.destination?.offerFields.some((field) =>
      (OWNER_ONLY_FIELDS as readonly string[]).includes(field),
    )
  )
    throw new Error("Invalid dispatch configuration");
  const enabledRefs = adoptions
    .filter((adoption) => adoption.enabled)
    .map((adoption) => adoption.handlerRef);
  if (new Set(enabledRefs).size !== enabledRefs.length)
    throw new Error("Invalid dispatch configuration");
  for (const owner of artifact.owners) {
    const adoption = adoptions.find((item) => item.handlerRef === owner.handlerRef && item.enabled);
    const manifest = adoption
      ? artifact.routing.manifests
          .map(
            (entry) =>
              JSON.parse(entry.json) as {
                pluginId: string;
                offerInputFields?: OfferField[];
                inputFields: OfferField[];
              },
          )
          .find((entry) => entry.pluginId === adoption.pluginId)
      : undefined;
    if (
      !adoption ||
      // A named adoption's owner is derived, never listed.
      adoption.ref !== undefined ||
      !manifest ||
      owner.offerFields.some(
        (field) =>
          !adoption.offerInputFields.some((allowed) => allowed === field) ||
          !(manifest.offerInputFields ?? manifest.inputFields).includes(field),
      ) ||
      // An owner evaluated for SMS receives `channel` with every offer (ADR 0014).
      (manifest.inputFields.includes("channel") && !owner.offerFields.includes("channel"))
    )
      throw new Error("Invalid dispatch configuration");
  }
  const configurationSha256 = await dispatchDigest(JSON.stringify(artifact));
  const destinationSha256 = await dispatchDigest(JSON.stringify(artifact.destination));
  return {
    artifact,
    router,
    adoptions,
    owners,
    configurationSha256,
    destinationSha256,
    uploaded: object.uploaded,
  };
}
interface DispatchOwner {
  handlerRef: string;
  adapter: v.InferOutput<typeof adapterSchema>;
  offerFields: OfferField[];
}
export type DispatchConfiguration = NonNullable<
  Awaited<ReturnType<typeof loadDispatchConfiguration>>
>;
