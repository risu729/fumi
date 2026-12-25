import * as v from "valibot";

/**
 * Named RPC owner capabilities (ADR 0014). The build writes `ROUTING_RPC_OWNERS`, a JSON
 * list of `{ref, identity}`, and binds the owner at index `i` as `ROUTING_OWNER_RPC_<i>`,
 * with its tokens as `ROUTING_OWNER_RPC_TOKEN_<i>`.
 * Neither mail nor a manifest selects these names; an adoption's `ref` picks one.
 */
export const ROUTING_RPC_OWNER_LIMIT = 16;
export const ROUTING_RPC_OWNER_REF = /^[a-z][a-z0-9-]{0,31}$/;

const ownersSchema = v.pipe(
  v.array(
    v.strictObject({
      ref: v.pipe(
        v.string(),
        v.regex(ROUTING_RPC_OWNER_REF),
        v.check((ref) => ref !== "default"),
      ),
      identity: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    }),
  ),
  v.maxLength(ROUTING_RPC_OWNER_LIMIT),
  v.check((owners) => new Set(owners.map((owner) => owner.ref)).size === owners.length),
);

export interface RoutingRpcOwnerBinding {
  ref: string;
  identity: string;
  name: string;
  binding: unknown;
  /** Issues the tokens that name the fumi Worker to this owner. */
  tokens: unknown;
}

/** Malformed or absent metadata exposes no named owner: every adoption using one is held. */
export function routingRpcOwnerBindings(env: object): RoutingRpcOwnerBinding[] {
  const text: unknown = Reflect.get(env, "ROUTING_RPC_OWNERS");
  if (typeof text !== "string" || text.length > 16 * 1024) return [];
  let owners;
  try {
    owners = v.parse(ownersSchema, JSON.parse(text) as unknown);
  } catch {
    return [];
  }
  return owners.map((owner, index) => {
    const name = `ROUTING_OWNER_RPC_${index}`;
    return {
      ...owner,
      name,
      binding: Reflect.get(env, name),
      tokens: Reflect.get(env, `ROUTING_OWNER_RPC_TOKEN_${index}`),
    };
  });
}
