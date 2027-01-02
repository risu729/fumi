import { SUBMISSION_LIMITS } from "./outbound-limits.ts";
import * as v from "valibot";
import { reconcileOutboundReceipts } from "./outbound-submission.ts";
import { OutboundError, withOutboundErrors } from "./outbound-error.ts";
import type { OutboundContext } from "./outbound-input.ts";

const text = (maxLength = 1024) =>
  v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(maxLength),
    v.check((value) =>
      Array.from(value).every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
      ),
    ),
  );
const address = v.pipe(text(254), v.regex(/^[^\s<>@]+@[^\s<>@]+$/));

/** What fumi reads of Cloudflare's event; it may say more, which is ignored. */
const deliveryEventSchema = v.pipe(
  v.object({
    type: v.string(),
    source: v.object({
      type: v.literal("email.sending"),
      zoneId: text(),
      domain: text(253),
    }),
    payload: v.object({
      eventId: v.pipe(text(160), v.regex(/^[A-Za-z0-9_-]+$/)),
      messageId: text(),
      sender: address,
      recipient: address,
      terminal: v.boolean(),
      delivery: v.object({
        status: v.picklist([
          "delivered",
          "deferred",
          "bounced",
          "failed",
          "rejected",
          "complained",
        ]),
      }),
    }),
    metadata: v.object({
      accountId: text(),
      eventSubscriptionId: text(),
      eventSchemaVersion: v.literal(1),
      eventTimestamp: v.pipe(
        text(40),
        v.regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/),
        v.transform((value) => Date.parse(value)),
        v.finite(),
      ),
    }),
  }),
  v.check(
    ({ type, source, payload }) =>
      type === `cf.email.sending.message.${payload.delivery.status}` &&
      payload.terminal === (payload.delivery.status !== "deferred") &&
      payload.sender.split("@")[1]?.toLowerCase() === source.domain.toLowerCase(),
  ),
  v.transform(({ payload, metadata }) => ({
    event_id: payload.eventId,
    provider_message_id: payload.messageId,
    sender: payload.sender,
    recipient: payload.recipient,
    state: payload.delivery.status,
    event_timestamp: metadata.eventTimestamp,
  })),
);
type DeliveryEvent = v.InferOutput<typeof deliveryEventSchema>;

/** Only invoke with a trusted provider Queue event. HTTP/MCP input is not a receipt. */
async function applyProviderEventImpl(ctx: OutboundContext, value: unknown) {
  const parsed = v.safeParse(deliveryEventSchema, value);
  if (!parsed.success) throw new OutboundError("invalid_provider_event");
  const event = parsed.output;
  const session = ctx.MAIL_CATALOG.withSession("first-primary");
  await session
    .prepare(`INSERT OR IGNORE INTO outbound_provider_events
    (event_id,provider_message_id,sender,recipient,state,event_timestamp,received_at)
    VALUES (?,?,?,?,?,?,?)`)
    .bind(
      event.event_id,
      event.provider_message_id,
      event.sender,
      event.recipient,
      event.state,
      event.event_timestamp,
      Date.now(),
    )
    .run();
  const saved = await session
    .prepare("SELECT * FROM outbound_provider_events WHERE event_id = ?")
    .bind(event.event_id)
    .first<DeliveryEvent>();
  if (
    !saved ||
    ["provider_message_id", "sender", "recipient", "state", "event_timestamp"].some(
      (key) => saved[key as keyof DeliveryEvent] !== event[key as keyof DeliveryEvent],
    )
  )
    throw new OutboundError("provider_event_conflict");
  await reconcileProviderEvents(ctx, event.provider_message_id);
  return { event_id: event.event_id, retained: true };
}

/** Retry projection after receipt persistence; this never calls the sending API. */
async function reconcileProviderEventsImpl(ctx: OutboundContext, providerId?: string) {
  await reconcileOutboundReceipts(ctx);
  return projectProviderEvents(ctx, providerId);
}

/** Gives the stored events that name a known send to it. */
export async function projectProviderEvents(ctx: OutboundContext, providerId?: string) {
  const session = ctx.MAIL_CATALOG.withSession("first-primary");
  const rows = await session
    .prepare(`SELECT e.* FROM outbound_provider_events e
    WHERE e.operation_id IS NULL ${providerId ? "AND e.provider_message_id = ?" : ""}
    AND EXISTS (SELECT 1 FROM outbound_operations o JOIN outbound_recipients r ON r.operation_id = o.operation_id
      WHERE o.provider_message_id = e.provider_message_id AND lower(o.from_address) = lower(e.sender)
      AND lower(r.address) = lower(e.recipient))
    ORDER BY e.event_timestamp,e.event_id LIMIT ${SUBMISSION_LIMITS.events}`)
    .bind(...(providerId ? [providerId] : []))
    .all<DeliveryEvent>();
  for (const event of rows.results) {
    // oxlint-disable-next-line no-await-in-loop -- Each event projects transactionally in provider order.
    const operation = await session
      .prepare("SELECT operation_id FROM outbound_operations WHERE provider_message_id = ?")
      .bind(event.provider_message_id)
      .first<{ operation_id: string }>();
    if (!operation) continue;
    const op = operation.operation_id;
    // Every terminal delivery fact outranks a deferred fact regardless of arrival
    // order. Terminal facts stay settled; a later complaint can follow delivery.
    // oxlint-disable-next-line no-await-in-loop -- Batch is one atomic projection.
    await session.batch([
      session
        .prepare(`UPDATE outbound_recipients SET state = ?, event_timestamp = ?, event_id = ?
        WHERE operation_id = ? AND lower(address) = lower(?) AND (
          (state = 'pending') OR
          (state = 'deferred' AND (? != 'deferred' OR event_timestamp < ? OR (event_timestamp = ? AND coalesce(event_id,'') < ?))) OR
          (state = 'delivered' AND ? = 'complained'))`)
        .bind(
          event.state,
          event.event_timestamp,
          event.event_id,
          op,
          event.recipient,
          event.state,
          event.event_timestamp,
          event.event_timestamp,
          event.event_id,
          event.state,
        ),
      session
        .prepare(
          "UPDATE outbound_operations SET state = 'accepted', failure_code = NULL, updated_at = ? WHERE operation_id = ? AND state IN ('submitting','unknown')",
        )
        .bind(Date.now(), op),
      session
        .prepare(
          "UPDATE outbound_provider_events SET operation_id = ? WHERE event_id = ? AND EXISTS (SELECT 1 FROM outbound_recipients WHERE operation_id = ? AND lower(address) = lower(?))",
        )
        .bind(op, event.event_id, op, event.recipient),
    ]);
  }
  return { processed: rows.results.length };
}

export const applyProviderEvent = withOutboundErrors(applyProviderEventImpl);
export const reconcileProviderEvents = withOutboundErrors(reconcileProviderEventsImpl);
