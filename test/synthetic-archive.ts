import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { clearMail } from "./synthetic-live-mail.ts";

// Mail and SMS as their requests leave them in R2, and a Worker whose Workflows and Queue only
// note what they are given (#778). Synthetic mail and SMS only.
const bytes = new TextEncoder().encode("Subject: Synthetic\r\n\r\nBody\r\n");

export const created = vi.fn(async (_instance: { id: string }) => ({}));
export const queued = vi.fn(async (_task: unknown, _options: unknown) => ({}));
/** No Workflow runs here: each start is only noted. */
export const bindings = {
  ...env,
  MAIL_TASKS: { send: queued },
  MAIL_PROCESSING: {
    create: created,
    createBatch: async ({ instances }: { instances: { id: string }[] }) => {
      await Promise.all(instances.map((instance) => created(instance)));
      return { created: instances, errors: [] };
    },
    get: async () => ({ status: async () => ({ status: "queued" }) }),
  },
} as unknown as Env;

async function digest(body: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", body)).toHex();
}

/** A mail of a UTC day as its request leaves it in R2. */
export async function putMail(
  day: string,
  { receipt = true, id = crypto.randomUUID() as string } = {},
) {
  const prefix = `ingest/${day}/${id}`;
  const rawKey = `${prefix}/raw.eml`;
  const receivedAt = `${day}T00:00:00.000Z`;
  const sha256 = await digest(bytes);
  const envelope = { from: "sender@example.invalid", to: "recipient@example.invalid" };
  await env.MAIL_ARCHIVE.put(rawKey, bytes, {
    sha256: await crypto.subtle.digest("SHA-256", bytes),
    customMetadata: {
      schemaVersion: "1",
      ingestId: id,
      receivedAt,
      sha256,
      envelopeFrom: envelope.from,
      envelopeTo: envelope.to,
      eventNotifications: "1",
    },
  });
  if (receipt)
    await env.MAIL_ARCHIVE.put(
      `${prefix}/receipt.json`,
      JSON.stringify({
        schemaVersion: 1,
        ingestId: id,
        receivedAt,
        envelope,
        reportedRawSize: bytes.byteLength,
        archive: { status: "stored", key: rawKey, size: bytes.byteLength, sha256 },
        forward: { status: "forwarded" },
      }),
    );
  return rawKey;
}

/** The body of an SMS as its request stores it first, before the receipt and the row. */
export async function putSmsBody(envelopeId: string = crypto.randomUUID(), event = "sms:received") {
  const receivedAt = new Date().toISOString();
  const body = new TextEncoder().encode(
    JSON.stringify({
      deviceId: "synthetic-device",
      event,
      id: envelopeId,
      payload: {
        messageId: "synthetic-message",
        message: "Synthetic text",
        sender: "+81000000009",
        recipient: "+817000000000",
        simNumber: 1,
        receivedAt: "2026-12-10T20:15:00.000+09:00",
      },
    }),
  );
  const rawKey = `sms/${receivedAt.slice(0, 10)}/${crypto.randomUUID()}/raw.json`;
  await env.MAIL_ARCHIVE.put(rawKey, body, {
    customMetadata: {
      schemaVersion: "1",
      receivedAt,
      sha256: await digest(body),
      signature: "verified",
    },
  });
  return rawKey;
}

export const sources = async () =>
  (
    await env.MAIL_CATALOG.prepare(
      "SELECT raw_key,raw_state,receipt_state FROM archive_sources ORDER BY raw_key",
    ).all<{ raw_key: string; raw_state: string; receipt_state: string }>()
  ).results;
export const started = () => created.mock.calls.map(([{ id }]) => id);

export async function clearArchive() {
  const { objects } = await env.MAIL_ARCHIVE.list();
  if (objects.length > 0) await env.MAIL_ARCHIVE.delete(objects.map(({ key }) => key));
  await clearMail(env.MAIL_CATALOG);
  await env.MAIL_CATALOG.exec(
    "DELETE FROM archive_issues; UPDATE archive_scan SET cursor=NULL,revision=0,pass=0 WHERE id=1;",
  );
  created.mockClear();
  queued.mockClear();
}
