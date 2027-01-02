/** Submits scheduled sends at their time (ADR 0025). D1 `outbound_schedules` alone says what
 * is to be sent and when: the object keeps nothing but its alarm, which is set for the
 * earliest of them. */
import { DurableObject } from "cloudflare:workers";
import { logStageError } from "../shared/error-summary.ts";
import { dispatchScheduledSends, nextScheduledSend } from "./outbound-schedule.ts";
import type { OutboundContext } from "./outbound-input.ts";
import { armScheduledSends } from "./schedule-alarm.ts";

/** The first pause after a wake that failed as a whole, such as when D1 cannot be read; it
 * doubles with each further one. */
const AGAIN_MS = 5_000;
const AGAIN_MOST_MS = 60_000;
/** The pause before a wake for work that a wake left behind when its time was up. */
const REST_MS = 1_000;
/** An alarm that is this long past has failed and waits for the runtime to try it again. */
const STALE_MS = 5_000;
/** How late a send must be before the scheduled handler submits it itself. */
const LATE_MS = 2 * 60_000;

export class OutboundScheduler extends DurableObject<Env> {
  /** Wakes that failed in a row. Lost with the object, which only shortens the next pause. */
  private failures = 0;

  /** Wakes the object at `at`, unless it wakes before that anyway. */
  async arm(at: number): Promise<void> {
    // Null also while alarm() runs, until something sets the next one.
    const alarm = await this.ctx.storage.getAlarm();
    const now = Date.now();
    if (alarm === null || alarm > at) await this.ctx.storage.setAlarm(at);
    // Its work is still to be done, so the new one is due at once.
    else if (alarm < now - STALE_MS) await this.ctx.storage.setAlarm(Math.min(at, now));
  }

  /**
   * The runtime gives up on an alarm that throws after six retries, so a failure sets the next
   * one itself. One that stops halfway runs again, unless a later one was asked for meanwhile:
   * then the scheduled handler wakes it. What it claimed is never sent twice.
   */
  override async alarm(): Promise<void> {
    let next: number | null;
    try {
      const sends = await dispatchScheduledSends(this.env);
      const line = JSON.stringify({ event: "scheduled_sends", by: "alarm", ...sends });
      if (sends.deferred) console.error(line);
      else console.log(line);
      next = await nextScheduledSend(this.env);
      if (next !== null && next <= Date.now()) next = Date.now() + REST_MS;
      this.failures = 0;
    } catch (error) {
      logStageError("scheduled_sends", "deferred", error);
      const now = Date.now();
      next = now + Math.min(AGAIN_MS * 2 ** this.failures, AGAIN_MOST_MS);
      this.failures += 1;
      // What failed may have nothing to do with a send that is due before that.
      const due = await nextScheduledSend(this.env).catch(() => null);
      if (due !== null && due > now) next = Math.min(next, due);
    }
    // Not setAlarm: a send scheduled meanwhile may have asked for an earlier one.
    if (next !== null) await this.arm(next);
  }
}

/**
 * The scheduled handler's part, for what the alarm missed: it asks for the wake again, which a
 * lost call left out, and submits what is late all the same. Every five minutes, so a send
 * that lost its alarm still goes within the 15 minutes that its approval holds.
 */
export async function repairScheduledSends(
  env: OutboundContext & { MAIL_GRANTS: string },
  clock: () => number = Date.now,
  wait?: (ms: number) => Promise<unknown>,
) {
  const next = await nextScheduledSend(env);
  const armed = next === null ? null : await armScheduledSends(env, next, wait);
  return { ...(await dispatchScheduledSends(env, clock, LATE_MS)), armed };
}
