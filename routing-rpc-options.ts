import {
  ROUTING_RPC_OWNER_LIMIT,
  ROUTING_RPC_OWNER_REF,
} from "./src/routing/routing-rpc-owners.ts";

/** Trusted deployment metadata only; absent pairs add no service capability. */
export function routingRpcOptions(values: Record<string, string | undefined>) {
  const worker = values["FUMI_ROUTING_RPC_WORKER"] ?? "";
  const exportName = values["FUMI_ROUTING_RPC_ENTRYPOINT"] ?? "";
  if (!worker && !exportName) return null;
  if (
    !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(worker) ||
    !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(exportName)
  )
    throw new Error("Invalid paired routing RPC configuration");
  return { worker, exportName };
}

/** The audience of the token that names fumi to an offer receiver (docs/routing-dispatch.md). */
export const offerAudience = (worker: string) => `${worker}/fumi-offer-v1`;

const workerName = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const exportName = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;

/**
 * Named RPC owners (ADR 0014) from `FUMI_ROUTING_RPC_OWNERS`, a JSON list of
 * `{"ref","worker","entrypoint"}`. Absent or empty adds no capability; anything
 * malformed fails the build. `default` stays the paired variables' reference.
 */
export function routingRpcOwners(value: string | undefined) {
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Invalid routing RPC owner configuration");
  }
  if (!Array.isArray(parsed) || parsed.length > ROUTING_RPC_OWNER_LIMIT)
    throw new Error("Invalid routing RPC owner configuration");
  const refs = new Set<string>();
  return parsed.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      throw new Error("Invalid routing RPC owner configuration");
    const { ref, worker, entrypoint, ...rest } = entry as Record<string, unknown>;
    if (
      Object.keys(rest).length > 0 ||
      typeof ref !== "string" ||
      typeof worker !== "string" ||
      typeof entrypoint !== "string" ||
      !ROUTING_RPC_OWNER_REF.test(ref) ||
      ref === "default" ||
      refs.has(ref) ||
      !workerName.test(worker) ||
      !exportName.test(entrypoint)
    )
      throw new Error("Invalid routing RPC owner configuration");
    refs.add(ref);
    return { ref, worker, exportName: entrypoint };
  });
}
