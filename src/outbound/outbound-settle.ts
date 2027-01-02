/** Settles a send after the request that made it: its acceptance receipt, the delivery events
 * that came before its provider ID was stored, and the index of its body. It never sends. */
import { SUBMISSION_LIMITS } from "./outbound-limits.ts";
import { indexSentBody } from "../search/sent-body-search.ts";
import { projectProviderEvents } from "./outbound-events.ts";
import { db, type OutboundContext } from "./outbound-input.ts";
import type { Operation } from "./outbound-sent.ts";
import { reconcileOutboundReceipts } from "./outbound-submission.ts";

const SETTLE_LIMITS = {
  /** The ages, since the send was made, at which one without a known result is looked at. The
   * hourly sweep looks at it after the last one.
   * Choice: an event of its delivery comes within minutes, or after the server it went to was
   * away for some time. */
  looksMs: [SUBMISSION_LIMITS.settleMs, 5 * 60_000, 30 * 60_000],
} as const;

const readSend = (ctx: OutboundContext, operationId: string) =>
  db(ctx)
    .prepare(
      "SELECT state,provider_message_id,created_at FROM outbound_operations WHERE operation_id = ?",
    )
    .bind(operationId)
    .first<Pick<Operation, "state" | "provider_message_id" | "created_at">>();

/** Milliseconds until the send is to be looked at again; null when nothing is left to wait for.
 * Throws when something could not be read or written. */
export async function settleSend(
  ctx: OutboundContext,
  operationId: string,
  now = Date.now(),
): Promise<number | null> {
  await reconcileOutboundReceipts(ctx, operationId);
  const send = await readSend(ctx, operationId);
  if (!send) return null;
  if (send.provider_message_id) await projectProviderEvents(ctx, send.provider_message_id);
  if ((await indexSentBody(ctx, operationId)) === "deferred")
    throw new Error("The sent body was not indexed");
  // An event above may have shown that it was accepted.
  const state = (await readSend(ctx, operationId))?.state;
  if (state !== "submitting" && state !== "unknown") return null;
  const age = now - send.created_at;
  const next = SETTLE_LIMITS.looksMs.find((look) => look > age);
  return next === undefined ? null : next - age;
}
