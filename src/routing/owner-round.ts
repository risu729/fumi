/**
 * Exclusive owners are asked in the order of their priority, and those of one priority at
 * once ([plugins: owners of one priority](../../docs/plugins.md#owners-of-one-priority)).
 */
import { logStageError } from "../shared/error-summary.ts";
import { attemptOffer } from "./routing-dispatch-delivery.ts";
import type { LaneState, RoutingOffer, RoutingTurn } from "./routing-dispatch-delivery.ts";
import type { DispatchOwner } from "./routing-dispatch-config.ts";

/** The owners asked at once, in turn, from owners in the order they are to be asked. One that
 * is no longer adopted has no priority and is alone. */
export function priorityGroups<T extends { owner?: DispatchOwner | undefined }>(
  asked: readonly T[],
): T[][] {
  const groups: T[][] = [];
  for (const one of asked) {
    const last = groups.at(-1);
    if (last && one.owner && last[0]!.owner?.priority === one.owner.priority) last.push(one);
    else groups.push([one]);
  }
  return groups;
}

/** Makes the offers at once under the turn's lease, and answers the state of each when all
 * have ended, so that none is under way when the lease is released. The turn's budget lets
 * all of them out or none: it may go below zero. One that could not be made is `held`, so
 * that it does not take back what another owner answered; it throws when none could be. */
export async function attemptOffers(
  turn: RoutingTurn,
  offers: readonly RoutingOffer[],
): Promise<LaneState[]> {
  const own = Math.min(1, Math.max(0, turn.budget.remaining));
  const turns = offers.map(() => ({ ...turn, budget: { remaining: own } }));
  const ended = await Promise.allSettled(
    offers.map((offer, index) => attemptOffer(turns[index]!, offer)),
  );
  for (const { budget } of turns) turn.budget.remaining -= own - budget.remaining;
  const made = ended.some(({ status }) => status === "fulfilled");
  return ended.map((one, index) => {
    if (one.status === "fulfilled") return one.value;
    if (!made) throw one.reason;
    const { item, targetId } = offers[index]!;
    logStageError("owner_offer", "deferred", one.reason, {
      mode: "exclusive",
      // The key's third part is the ingest ID, not mail content.
      ingestId: item.rawKey.split("/")[2] ?? "",
      pluginId: targetId,
    });
    return "held";
  });
}

/** What decides how the routing goes on, first to last. */
const DECISIVE: readonly LaneState[] = [
  "handled",
  "uncertain",
  "sending",
  "retry",
  "held",
  "ready",
  "revoked",
  "dead",
  "rejected",
  "not_applicable",
];

/** What the states of the owners asked at once amount to. */
export const roundState = (states: readonly LaneState[]): LaneState =>
  DECISIVE.find((state) => states.includes(state)) ?? "held";
