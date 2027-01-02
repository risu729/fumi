/** Wakes the object that submits scheduled sends (outbound-scheduler.ts) at their time. */
import { waitUntil } from "cloudflare:workers";
import { withTimeout } from "../shared/bounded-io.ts";
import { logStageError } from "../shared/error-summary.ts";
import type { OutboundScheduler } from "./outbound-scheduler.ts";

/** Optional for the callers that tests run without it; the Worker always has it. */
export interface ScheduleAlarmEnvironment {
  OUTBOUND_SCHEDULER?: DurableObjectNamespace;
}

const ARM_LIMITS = {
  /** The pauses before each try.
   * From: with `tryMs`, all of them end within 8 s, before the seconds to take a send back are
   * over (`SCHEDULE_LIMITS.undoSeconds`). */
  pausesMs: [0, 500, 1_500],
  /** How long one try may take. Choice: a Durable Object that sleeps starts in well under a
   * second. */
  tryMs: 2_000,
} as const;

/**
 * Asks for a wake at `at` or earlier. Never throws. False when no try was answered: the row in
 * D1 stands, and the scheduled handler asks again (`repairScheduledSends`).
 */
export async function armScheduledSends(
  env: ScheduleAlarmEnvironment,
  at: number,
  wait: (ms: number) => Promise<unknown> = (ms) => scheduler.wait(ms),
): Promise<boolean> {
  if (!env.OUTBOUND_SCHEDULER) return false;
  // A binding to this Worker's own class has no type of its own in the generated Env.
  const objects = env.OUTBOUND_SCHEDULER as DurableObjectNamespace<OutboundScheduler>;
  let failure: unknown;
  for (const pause of ARM_LIMITS.pausesMs) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Each try follows the one that failed.
      if (pause) await wait(pause);
      // One mailbox, so one object. The hint, near the catalog, counts only when it is first
      // made. A new stub each time: one that failed stays broken.
      const object = objects.getByName("schedule", { locationHint: "apac-ne" });
      // oxlint-disable-next-line no-await-in-loop -- See above.
      await withTimeout(
        Promise.resolve(object.arm(at)),
        ARM_LIMITS.tryMs,
        () => new Error("Arm deadline"),
      );
      return true;
    } catch (error) {
      failure = error;
    }
  }
  logStageError("scheduled_send_alarm", "failed", failure);
  return false;
}

/** `armScheduledSends` after the answer to the one who scheduled it, which does not wait. */
export function armScheduledSendsLater(env: ScheduleAlarmEnvironment, at: number): void {
  if (env.OUTBOUND_SCHEDULER) waitUntil(armScheduledSends(env, at));
}
