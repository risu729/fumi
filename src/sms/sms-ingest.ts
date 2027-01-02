// SMS from the owner's phone (ADR 0010). SMS Gateway for Android posts one signed
// webhook per received SMS to POST /api/sms/ingest. Access does not front this path: the
// HMAC signature is the only credential, so every check that needs no storage runs
// first. A verified body is kept byte for byte in R2 before its shape is trusted. Its row
// in archive_sources makes it a source of the catalog, and the one in sms_messages holds
// what only an SMS has. SMS never becomes mail.

import * as v from "valibot";
import { BoundedReadError, readStreamBytes } from "../shared/bounded-io.ts";
import { smsPreviewStatement } from "./sms-preview.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      /** Optional secrets; see parseSmsIngestConfig. Absent means the path answers 503. */
      SMS_INGEST_CONFIG?: string;
      SMS_SIGNING_KEY?: string;
      SMS_SIGNING_KEY_PREVIOUS?: string;
    }
  }
}

export const SMS_INGEST_PATH = "/api/sms/ingest";
export const SMS_LIMITS = {
  /** Largest accepted request body. */
  bodyBytes: 16 * 1024,
  /** Largest distance between X-Timestamp and the Worker clock. */
  clockSkewSeconds: 5 * 60,
  /** A raw object without a receipt is left alone this long, so the reconcile never
   * races a request still in flight. */
  reconcileGraceMs: 10 * 60 * 1000,
  /** Objects listed per page. */
  reconcileList: 1000,
  /** List pages per day's prefix. */
  reconcilePages: 4,
  /** UTC days the reconcile looks back over, today included. */
  reconcileDays: 3,
} as const;

export interface SmsIngestEnvironment extends SmsSecrets {
  MAIL_CATALOG: D1Database;
  MAIL_ARCHIVE: R2Bucket;
}
export interface SmsSecrets {
  SMS_INGEST_CONFIG?: string;
  SMS_SIGNING_KEY?: string;
  SMS_SIGNING_KEY_PREVIOUS?: string;
}

interface SmsIngestConfig {
  keys: CryptoKey[];
  devices: ReadonlySet<string>;
  /** The owner's number for an SMS from this device on this SIM index, if configured. */
  lineFor: LineLookup;
}
type LineLookup = (deviceId: string, simNumber: number | null) => string | null;
const noLines: LineLookup = () => null;
/** An E.164 number: `+`, a country code and at most 15 digits. */
export const LINE_NUMBER = /^\+[1-9][0-9]{6,14}$/;

export class SmsConfigError extends Error {
  constructor() {
    super("Invalid SMS ingest configuration");
  }
}

const encoder = new TextEncoder();

const boundedString = (max: number) => v.pipe(v.string(), v.minLength(1), v.maxLength(max));

const signingKey = v.pipe(v.string(), v.minLength(32), v.maxLength(256));
const signingKeysSchema = v.object({
  SMS_SIGNING_KEY: signingKey,
  // An empty one counts as absent.
  SMS_SIGNING_KEY_PREVIOUS: v.optional(v.union([v.literal(""), signingKey])),
});

/** What fumi writes beside the original of an SMS, after it checked the signature. */
const rawMetadataSchema = v.object({
  schemaVersion: v.literal("1"),
  receivedAt: v.string(),
  sha256: v.string(),
  signature: v.literal("verified"),
});

const ingestConfigSchema = v.object({
  deviceIds: v.pipe(v.array(boundedString(128)), v.minLength(1), v.maxLength(8)),
  lines: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          deviceId: v.string(),
          simNumber: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(8)),
          number: v.pipe(v.string(), v.regex(LINE_NUMBER)),
        }),
      ),
      v.maxLength(16),
    ),
    [],
  ),
});

/**
 * Three private Worker secrets, never in the repository:
 * - `SMS_SIGNING_KEY`: the exact signing key text entered in the app, at least 32
 *   characters. `SMS_SIGNING_KEY_PREVIOUS` holds the old key only during a rotation.
 * - `SMS_INGEST_CONFIG`: `{"deviceIds": [...], "lines": [...]}`. `deviceIds` lists the
 *   phones allowed to send. Every SMS a listed phone receives is kept, whichever SIM it
 *   arrived on (owner decision, 2026-12-10 13:20 UTC; ADR 0010). The optional `lines`
 *   maps a phone's SIM index to the owner's number on it,
 *   `{"deviceId": "...", "simNumber": 1, "number": "+81..."}`, because the phone does not
 *   report its own number; numbers never live in the repository.
 */
export async function parseSmsIngestConfig(secrets: SmsSecrets): Promise<SmsIngestConfig> {
  let config: v.InferOutput<typeof ingestConfigSchema>;
  let signing: v.InferOutput<typeof signingKeysSchema>;
  try {
    config = v.parse(ingestConfigSchema, JSON.parse(secrets.SMS_INGEST_CONFIG ?? ""));
    signing = v.parse(signingKeysSchema, secrets);
  } catch {
    // A validation issue carries its input, here a key or a phone number: never pass it on.
    throw new SmsConfigError();
  }
  const keys = [signing.SMS_SIGNING_KEY, signing.SMS_SIGNING_KEY_PREVIOUS].filter((key) => !!key);
  const devices = new Set(config.deviceIds);
  const lines = lineNumbers(config.lines, devices);
  return {
    keys: await Promise.all(
      keys.map((key) =>
        crypto.subtle.importKey(
          "raw",
          encoder.encode(key),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["verify"],
        ),
      ),
    ),
    devices,
    lineFor: (deviceId, simNumber) =>
      simNumber === null ? null : (lines.get(lineKey(deviceId, simNumber)) ?? null),
  };
}

function lineKey(deviceId: string, simNumber: number) {
  return JSON.stringify([deviceId, simNumber]);
}

/** The distinct (device, SIM index) entries of `lines`, each of a listed phone. */
function lineNumbers(
  entries: v.InferOutput<typeof ingestConfigSchema>["lines"],
  devices: ReadonlySet<string>,
) {
  const lines = new Map<string, string>();
  for (const { deviceId, simNumber, number } of entries) {
    const key = lineKey(deviceId, simNumber);
    if (!devices.has(deviceId) || lines.has(key)) throw new SmsConfigError();
    lines.set(key, number);
  }
  return lines;
}

/** One `sms:received` webhook body in the shape the gateway documents. */
export interface SmsWebhook {
  deviceId: string;
  event: string;
  envelopeId: string;
  messageId: string;
  sender: string;
  recipient: string | null;
  simNumber: number | null;
  message: string;
  deviceReceivedAt: string;
}

export type ParsedSms = { ok: true; sms: SmsWebhook } | { ok: false; reason: string };

// A field that is not listed is ignored: the signed body stays in R2 as it came.
const envelopeSchema = v.object({
  deviceId: boundedString(128),
  event: boundedString(64),
  id: boundedString(128),
  payload: v.optional(v.unknown()),
});
const payloadSchema = v.object({
  messageId: boundedString(256),
  message: v.string(),
  sender: boundedString(128),
  recipient: v.nullish(boundedString(32), null),
  simNumber: v.nullish(v.pipe(v.number(), v.safeInteger()), null),
  receivedAt: v.pipe(
    boundedString(64),
    v.check((value) => !Number.isNaN(Date.parse(value))),
  ),
});

/** Shape only: no configuration, so the reconcile can parse a stored body the same way. */
export function parseSmsWebhook(bytes: Uint8Array): ParsedSms {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  const envelope = v.safeParse(envelopeSchema, value);
  if (!envelope.success) return { ok: false, reason: "invalid_envelope" };
  const parsed = v.safeParse(payloadSchema, envelope.output.payload);
  if (!parsed.success) return { ok: false, reason: "invalid_payload" };
  const { deviceId, event, id } = envelope.output;
  const { receivedAt, ...payload } = parsed.output;
  return {
    ok: true,
    sms: { deviceId, event, envelopeId: id, ...payload, deviceReceivedAt: receivedAt },
  };
}

function reply(status: number, body: Record<string, unknown>, headers?: HeadersInit) {
  return Response.json(body, headers ? { status, headers } : { status });
}

/** Refusals the owner must act on: a signed body, or this Worker's configuration. */
const ALERT_CODES = new Set(["sms_config_invalid", "device_not_allowed", "event_not_accepted"]);

function refuse(
  request: Request,
  status: number,
  code: string,
  options: { headers?: HeadersInit; answer?: string } = {},
) {
  void request.body?.cancel().catch(() => undefined);
  log({ status: "refused", code }, ALERT_CODES.has(code));
  return reply(status, { error: { code: options.answer ?? code } }, options.headers);
}

/** Codes and counts only: SMS text, numbers and device IDs never reach the log. */
function log(fields: Record<string, unknown>, alert = false) {
  const line = JSON.stringify({ event: "sms_ingest", ...fields });
  if (alert) console.error(line);
  else console.log(line);
}

/** Reads at most `limit` bytes; null when the body is longer. */
async function readBounded(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) return new Uint8Array();
  try {
    return await readStreamBytes(body, { maxBytes: limit, initialCapacity: Math.min(limit, 8192) });
  } catch (error) {
    if (error instanceof BoundedReadError && error.code === "too_large") return null;
    throw error;
  }
}

async function verifySignature(
  keys: readonly CryptoKey[],
  signature: Uint8Array<ArrayBuffer>,
  body: Uint8Array,
  timestamp: string,
) {
  const stamp = encoder.encode(timestamp);
  const message = new Uint8Array(body.byteLength + stamp.byteLength);
  message.set(body);
  message.set(stamp, body.byteLength);
  for (const key of keys) {
    // oxlint-disable-next-line no-await-in-loop -- At most two keys; stop at the first match.
    if (await crypto.subtle.verify("HMAC", key, signature, message)) return true;
  }
  return false;
}

async function sha256Hex(bytes: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}

function catalog(env: Pick<SmsIngestEnvironment, "MAIL_CATALOG">) {
  return env.MAIL_CATALOG.withSession("first-primary");
}

export type SmsOutcome = "stored" | "duplicate" | "malformed";

interface SmsReceipt {
  schemaVersion: 1;
  id: string;
  status: SmsOutcome;
  receivedAt: string;
  raw: { key: string; size: number; sha256: string };
  deviceId?: string;
  envelopeId?: string;
  duplicateOf?: string;
  reason?: string;
}

/**
 * Turns one stored raw body into its row and writes the receipt beside it. The request
 * and the reconcile both call this, so an interrupted request finishes the same way.
 */
async function finalizeRaw(
  env: SmsIngestEnvironment,
  prefix: string,
  bytes: Uint8Array,
  sha256: string,
  receivedAt: string,
  lineFor: LineLookup,
): Promise<SmsOutcome> {
  const id = `sms_${prefix.slice(prefix.lastIndexOf("/") + 1)}`;
  const rawKey = `${prefix}/raw.json`;
  const receipt: SmsReceipt = {
    schemaVersion: 1,
    id,
    status: "malformed",
    receivedAt,
    raw: { key: rawKey, size: bytes.byteLength, sha256 },
  };
  const parsed = parseSmsWebhook(bytes);
  if (!parsed.ok || parsed.sms.event !== "sms:received") {
    receipt.reason = parsed.ok ? "event_not_accepted" : parsed.reason;
  } else {
    const { sms } = parsed;
    receipt.deviceId = sms.deviceId;
    receipt.envelopeId = sms.envelopeId;
    const db = catalog(env);
    const message = db
      .prepare(
        `INSERT INTO sms_messages (sms_id, device_id, envelope_id, message_id, sender, recipient, sim_number, line_number, body, device_received_at, received_at, raw_key, raw_sha256)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (device_id, envelope_id) DO NOTHING`,
      )
      .bind(
        id,
        sms.deviceId,
        sms.envelopeId,
        sms.messageId,
        sms.sender,
        sms.recipient,
        sms.simNumber,
        lineFor(sms.deviceId, sms.simNumber),
        sms.message,
        sms.deviceReceivedAt,
        receivedAt,
        rawKey,
        sha256,
      );
    // Selected from the SMS's own row, so a duplicate delivery gets no source.
    const source = db
      .prepare(
        `INSERT INTO archive_sources (source_kind, source_namespace, external_id, raw_key, receipt_key, received_at, raw_state, receipt_state, raw_size, raw_sha256, observed_pass, observed_revision)
        SELECT 'sms', 'sms-v1', substr(sms_id, 5), raw_key, ?, received_at, 'present', 'valid', ?, raw_sha256, 0, 0
        FROM sms_messages WHERE sms_id = ?
        ON CONFLICT (source_kind, source_namespace, external_id) DO NOTHING`,
      )
      .bind(`${prefix}/receipt.json`, bytes.byteLength, id);
    const preview = smsPreviewStatement(
      db,
      { raw_key: rawKey, body: sms.message, received_at: receivedAt },
      Date.now(),
    );
    const [inserted] = await db.batch([message, source, preview]);
    if (inserted!.meta.changes) receipt.status = "stored";
    else {
      const existing = await db
        .prepare("SELECT sms_id FROM sms_messages WHERE device_id = ? AND envelope_id = ?")
        .bind(sms.deviceId, sms.envelopeId)
        .first<{ sms_id: string }>();
      if (!existing) throw new Error("SMS row conflict without a row");
      // The reconcile finishing a request that inserted its row but no receipt.
      if (existing.sms_id === id) receipt.status = "stored";
      else {
        receipt.status = "duplicate";
        receipt.duplicateOf = existing.sms_id;
      }
    }
  }
  await env.MAIL_ARCHIVE.put(`${prefix}/receipt.json`, JSON.stringify(receipt), {
    httpMetadata: { contentType: "application/json" },
  });
  return receipt.status;
}

/**
 * POST /api/sms/ingest. Statuses: 200 for a stored, duplicate or signed-but-malformed
 * body, so the phone stops retrying; 401 for a missing or wrong
 * signature or a stale timestamp; 403 for a signed body from a device not on the
 * allowlist and 422 for another event, both retried by the phone until the
 * configuration is fixed; 413 above 16 KiB; 503 while the path is not configured.
 * A newly stored SMS is handed to `onStored`, which offers it to owners (ADR 0014) and
 * then has it routed.
 */
export async function handleSmsIngest(
  request: Request,
  env: SmsIngestEnvironment,
  now = () => Date.now(),
  /** Called once this request stored a new SMS, with its raw key and receipt time. */
  onStored?: (rawKey: string, receivedAt: string) => void,
): Promise<Response> {
  if (new URL(request.url).search) return refuse(request, 404, "not_found");
  if (request.method !== "POST")
    return refuse(request, 405, "method_not_allowed", { headers: { Allow: "POST" } });
  if (request.headers.has("content-encoding"))
    return refuse(request, 415, "content_encoding_not_allowed");
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d{1,9}$/.test(length) || Number(length) > SMS_LIMITS.bodyBytes))
    return refuse(request, 413, "body_too_large");
  // An unsigned caller cannot tell a missing configuration from an invalid one; the
  // log can.
  if (!env.SMS_INGEST_CONFIG || !env.SMS_SIGNING_KEY)
    return refuse(request, 503, "sms_not_configured");
  let config: SmsIngestConfig;
  try {
    config = await parseSmsIngestConfig(env);
  } catch {
    return refuse(request, 503, "sms_config_invalid", { answer: "sms_not_configured" });
  }

  const signature = request.headers.get("x-signature");
  const timestamp = request.headers.get("x-timestamp");
  if (
    !signature ||
    !/^[0-9a-fA-F]{64}$/.test(signature) ||
    !timestamp ||
    !/^\d{1,12}$/.test(timestamp)
  )
    return refuse(request, 401, "signature_invalid");
  if (Math.abs(now() / 1000 - Number(timestamp)) > SMS_LIMITS.clockSkewSeconds)
    return refuse(request, 401, "timestamp_invalid");
  const bytes = await readBounded(request.body, SMS_LIMITS.bodyBytes);
  if (!bytes) return refuse(request, 413, "body_too_large");
  if (!(await verifySignature(config.keys, Uint8Array.fromHex(signature), bytes, timestamp)))
    return refuse(request, 401, "signature_invalid");

  // Signed by the owner's key from here on. A body whose shape is not understood is
  // still kept, so nothing the phone sent is lost.
  const parsed = parseSmsWebhook(bytes);
  if (parsed.ok) {
    const { sms } = parsed;
    if (!config.devices.has(sms.deviceId)) return refuse(request, 403, "device_not_allowed");
    if (sms.event !== "sms:received") return refuse(request, 422, "event_not_accepted");
    // The app repeats the envelope id on every retry: answer a stored one without a
    // second original.
    let existing: unknown;
    try {
      existing = await catalog(env)
        .prepare("SELECT 1 FROM sms_messages WHERE device_id = ? AND envelope_id = ?")
        .bind(sms.deviceId, sms.envelopeId)
        .first();
    } catch (error) {
      log({ status: "failed", code: "storage_failed" }, true);
      throw error;
    }
    if (existing) {
      log({ status: "duplicate" });
      return reply(200, { status: "duplicate" });
    }
  }

  const receivedAt = new Date(now()).toISOString();
  const prefix = `sms/${receivedAt.slice(0, 10)}/${crypto.randomUUID()}`;
  const sha256 = await sha256Hex(bytes);
  let status: SmsOutcome;
  try {
    const written = await env.MAIL_ARCHIVE.put(`${prefix}/raw.json`, bytes, {
      sha256,
      httpMetadata: { contentType: "application/json" },
      customMetadata: { schemaVersion: "1", receivedAt, sha256, signature: "verified" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (!written) throw new Error("SMS raw key already exists");
    status = await finalizeRaw(env, prefix, bytes, sha256, receivedAt, config.lineFor);
  } catch (error) {
    // The caller answers 500 and the phone retries; storage errors can carry keys or
    // SQL parameters, so only a fixed code is logged.
    log({ status: "failed", code: "storage_failed" }, true);
    throw error;
  }
  // A malformed body is answered 200 so the phone stops; its raw copy is the only one.
  log({ status }, status === "malformed");
  if (status === "stored") onStored?.(`${prefix}/raw.json`, receivedAt);
  return reply(200, { status });
}

export interface SmsReconcileResult {
  listed: number;
  repaired: number;
  malformed: number;
  pending: number;
  invalid: number;
}

/**
 * Finishes raw bodies that a request stored but never receipted (the Worker stopped, or
 * D1 failed after R2), over the last three UTC days' `sms/<day>/` prefixes. A raw object
 * is trusted only with the metadata the request wrote after verifying its signature.
 */
export async function reconcileSms(
  env: SmsIngestEnvironment,
  now = Date.now(),
  /** Called with the raw key of each SMS this stored. */
  onStored?: (rawKey: string) => Promise<void>,
): Promise<SmsReconcileResult> {
  const result: SmsReconcileResult = {
    listed: 0,
    repaired: 0,
    malformed: 0,
    pending: 0,
    invalid: 0,
  };
  // A repaired row gets its line number from the configuration in force now; without a
  // usable configuration it keeps none.
  let lineFor = noLines;
  try {
    ({ lineFor } = await parseSmsIngestConfig(env));
  } catch {
    // The request path reports an invalid configuration; the repair still stores.
  }
  const days = Array.from({ length: SMS_LIMITS.reconcileDays }, (_, back) =>
    new Date(now - back * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  );
  for (const day of days) {
    let listed = 0;
    const raws = new Map<string, R2Object>();
    const receipts = new Set<string>();
    let cursor: string | undefined;
    do {
      // oxlint-disable-next-line no-await-in-loop -- Pages of one prefix are sequential.
      const page = await env.MAIL_ARCHIVE.list({
        prefix: `sms/${day}/`,
        ...(cursor ? { cursor } : {}),
        limit: SMS_LIMITS.reconcileList,
        include: ["customMetadata"],
      });
      for (const object of page.objects) {
        result.listed++;
        listed++;
        const slash = object.key.lastIndexOf("/");
        const prefix = object.key.slice(0, slash);
        const name = object.key.slice(slash + 1);
        if (name === "raw.json") raws.set(prefix, object);
        else if (name === "receipt.json") receipts.add(prefix);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor && listed < SMS_LIMITS.reconcileList * SMS_LIMITS.reconcilePages);
    for (const [prefix, object] of raws) {
      if (receipts.has(prefix)) continue;
      if (now - object.uploaded.getTime() < SMS_LIMITS.reconcileGraceMs) {
        result.pending++;
        continue;
      }
      const parsed = v.safeParse(rawMetadataSchema, object.customMetadata);
      if (
        !parsed.success ||
        !parsed.output.receivedAt.startsWith(day) ||
        object.size > SMS_LIMITS.bodyBytes
      ) {
        result.invalid++;
        continue;
      }
      const metadata = parsed.output;
      // oxlint-disable-next-line no-await-in-loop -- Repairs are rare and each one is bounded.
      const stored = await env.MAIL_ARCHIVE.get(object.key);
      if (!stored) continue;
      // oxlint-disable-next-line no-await-in-loop -- Bounded by the size check above.
      const bytes = new Uint8Array(await stored.arrayBuffer());
      // oxlint-disable-next-line no-await-in-loop -- Bounded by the size check above.
      const sha256 = await sha256Hex(bytes);
      if (sha256 !== metadata.sha256) {
        result.invalid++;
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- Repairs are rare and each one is bounded.
      const status = await finalizeRaw(env, prefix, bytes, sha256, metadata.receivedAt, lineFor);
      if (status === "malformed") result.malformed++;
      else result.repaired++;
      // oxlint-disable-next-line no-await-in-loop -- Repairs are rare and each one is bounded.
      if (status === "stored") await onStored?.(object.key);
    }
  }
  return result;
}
