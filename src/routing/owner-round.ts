/**
 * Exclusive owners are asked in the order of their priority, and those of one priority at
 * once ([plugins: owners of one priority](../../docs/plugins.md#owners-of-one-priority)).
 */
import { attemptOffer } from "./routing-dispatch-delivery.ts";
import type { LaneState, RoutingOffer, RoutingTurn } from "./routing-dispatch-delivery.ts";
import type { DispatchOwner } from "./routing-dispatch-config.ts";

/** The owners asked at once, in turn. They come in the order of their priority. One that is
 * no longer adopted has no priority and is alone. */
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
 * all of them out or none: it may go below zero. */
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
  return ended.map((one) => {
    if (one.status === "rejected") throw one.reason;
    return one.value;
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
