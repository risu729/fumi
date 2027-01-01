import * as v from "valibot";
import { dispatchDigest } from "./plugin-offer.ts";
import { ROUTING_LIMITS, validateRoutingManifest } from "./routing.ts";
import { routingRpcOwnerBindings } from "./routing-rpc-owners.ts";

const publicationSchema = v.strictObject({
  json: v.pipe(v.string(), v.maxLength(ROUTING_LIMITS.manifestBytes)),
  sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
});

/** An owner's manifest as its binding returns it: exact bytes and their SHA-256. */
export interface OwnerManifestPublication {
  json: string;
  sha256: string;
}

/** Read and check an owner's manifest through its binding under a five-second deadline.
 * Null when the binding is missing or the publication is unavailable or invalid. */
export async function fetchOwnerManifest(
  binding: unknown,
): Promise<OwnerManifestPublication | null> {
  if ((typeof binding !== "object" && typeof binding !== "function") || binding === null)
    return null;
  const manifest: unknown = Reflect.get(binding, "manifest");
  if (typeof manifest !== "function") return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Owner manifest deadline")), 5000);
  });
  try {
    const read = async () => {
      const result: unknown = await Reflect.apply(manifest, binding, []);
      const publication = v.parse(publicationSchema, result);
      validateRoutingManifest(publication.json);
      if ((await dispatchDigest(publication.json)) !== publication.sha256)
        throw new Error("Owner manifest integrity");
      return { json: publication.json, sha256: publication.sha256 };
    };
    return await Promise.race([read(), deadline]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The binding an adoption's `ref` names: `default` or a named RPC owner. */
export function ownerBinding(env: object, ref: string): unknown {
  if (ref === "default") return Reflect.get(env, "ROUTING_DISPATCH_RPC");
  return routingRpcOwnerBindings(env).find((owner) => owner.ref === ref)?.binding;
}

/** Only an administrator-configured RPC capability is eligible; no URL lookup. */
export async function readRoutingOwnerManifest(
  binding: unknown,
  reference: { serviceRef: string; name: string } = {
    serviceRef: "default",
    name: "ROUTING_DISPATCH_RPC",
  },
): Promise<Response> {
  if (
    (typeof binding !== "object" && typeof binding !== "function") ||
    binding === null ||
    typeof Reflect.get(binding, "manifest") !== "function"
  )
    return Response.json({ error: { code: "owner_binding_unavailable" } }, { status: 503 });
  const publication = await fetchOwnerManifest(binding);
  if (!publication)
    return Response.json({ error: { code: "owner_manifest_unavailable" } }, { status: 502 });
  return Response.json({ ...publication, binding: { kind: "rpc", ...reference } });
}
