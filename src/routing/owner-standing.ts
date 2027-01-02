/**
 * Whether an exclusive owner has taken a mail, or still may: the one reading of the owner
 * lanes for everything that acts on a mail without being asked by routing (src/plugins/,
 * [routing dispatch: plugins](../../docs/routing-dispatch.md#observers)).
 */
import type { DispatchConfiguration } from "./routing-dispatch-config.ts";
import type { ShadowCandidate } from "./routing.ts";

export type OwnerStanding =
  /** An owner handled the mail. */
  | "handled"
  /** An owner may have handled it: its answer was lost and asking for it again was given
   * up. Routing goes on with its rules, and asks no other owner. */
  | "lost"
  /** An owner was asked and has not answered, or is asked next. */
  | "pending"
  /** No owner takes the mail. */
  | "passed";

/** An owner lane `o` that makes the mail `handled` or `lost`. */
export const TAKEN_SQL = `(o.state IN ('handled','accepted')
  OR (o.state='uncertain' AND o.failure_code='reconciliation_exhausted'))`;

/** Whether the mail has an owner lane `o` that meets the condition. */
export const ownerLaneSql = (rawKey: string, condition: string) =>
  `EXISTS(SELECT 1 FROM routing_dispatch_outbox o WHERE o.raw_key=${rawKey}
    AND o.lane LIKE 'owner:%' AND ${condition})`;

/** Lanes an owner may be acting on now. */
const IN_FLIGHT = new Set(["sending", "uncertain"]);
/** Lanes of an owner that will not handle the mail. */
const PASSED = new Set(["not_applicable", "rejected", "dead"]);
/** Jobs routing is done with: it offers the mail to nobody again. */
const DECIDED = new Set(["ignored", "complete", "dead"]);

/** What `ownerStanding` reads, as two statements for the caller's batch. */
export const ownerStandingStatements = (db: D1DatabaseSession, rawKey: string) => [
  db
    .prepare(
      `SELECT o.lane,o.state,o.failure_code FROM routing_dispatch_outbox o
        WHERE o.raw_key=? AND o.lane LIKE 'owner:%'`,
    )
    .bind(rawKey),
  db.prepare("SELECT state FROM routing_dispatch_jobs WHERE raw_key=?").bind(rawKey),
];

/** Takes the results of `ownerStandingStatements`, in order. */
export function ownerStanding(
  config: { owners: readonly Pick<DispatchConfiguration["owners"][number], "pluginId">[] },
  candidates: readonly ShadowCandidate[],
  [laneRows, jobRows]: readonly { results: unknown[] }[],
): OwnerStanding {
  const lanes = laneRows!.results as {
    lane: string;
    state: string;
    failure_code: string | null;
  }[];
  if (lanes.some(({ state }) => state === "handled" || state === "accepted")) return "handled";
  const givenUp = lanes.filter(
    (lane) => lane.state === "uncertain" && lane.failure_code === "reconciliation_exhausted",
  );
  // Also one the configuration no longer names: routing holds the mail for its answer.
  if (lanes.some((lane) => IN_FLIGHT.has(lane.state) && !givenUp.includes(lane))) return "pending";
  if (givenUp.length) return "lost";
  const job = (jobRows!.results as { state: string }[])[0];
  if (job && DECIDED.has(job.state)) return "passed";
  // Routing asks each of these before its rules, one that was `revoked` or is to be
  // retried again.
  const asked = candidates.filter(
    (candidate) =>
      candidate.mode === "exclusive" &&
      config.owners.some((owner) => owner.pluginId === candidate.pluginId),
  );
  return asked.every(({ pluginId }) =>
    lanes.some((lane) => lane.lane === `owner:${pluginId}` && PASSED.has(lane.state)),
  )
    ? "passed"
    : "pending";
}
