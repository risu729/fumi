import { env } from "cloudflare:workers";

/** Records a mail sent from fumi with this Message-ID to these addresses (synthetic). */
export async function recordSent(messageId: string, ...addresses: string[]) {
  const id = crypto.randomUUID();
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(
      `INSERT INTO outbound_operations(operation_id,principal_id,idempotency_key,input_hash,request_hash,
        from_address,input_key,receipt_key,state,provider_message_id,created_at,updated_at,subject)
      VALUES(?,'synthetic-owner',?,'synthetic','synthetic','owner@example.invalid',?,'synthetic','accepted',?,0,0,'Synthetic')`,
    ).bind(id, id, `outbound/sent/${id}/input.json`, messageId),
    ...addresses.map((address) =>
      env.MAIL_CATALOG.prepare(
        "INSERT INTO outbound_recipients(operation_id,address,kind) VALUES(?,?,'to')",
      ).bind(id, address),
    ),
  ]);
}
