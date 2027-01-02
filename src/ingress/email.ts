// The email event: archives the original and its receipt in R2, forwards to Gmail as a backup
// and hands the stored mail on (docs/ingress.md). Mail content cannot choose actions.
import { INGRESS_OWNER_LIMITS } from "../routing/owner-ingress.ts";
import { CAPTURE_TIMEOUT_MS, MAX_RAW_BYTES } from "../catalog/limits.ts";
import type { ArchiveReceipt } from "../catalog/receipt-schema.ts";
import { requestProcessing } from "../processing/processing-jobs.ts";
import { BoundedReadError, readStreamBytes } from "../shared/bounded-io.ts";
import { logStageError } from "../shared/error-summary.ts";
import { classifyForwardError, type ForwardErrorReason } from "./forward-failure.ts";
import {
  isGmailRelay,
  recordRelay,
  relayedCopyOf,
  RELAY_LOOKUP_TIMEOUT_MS,
} from "./gmail-relay.ts";
import { announceReceipt, handOffReceipt, type StoredMail } from "./receipt-runner.ts";

export type Receipt = ArchiveReceipt;
type ArchiveOutcome = Receipt["archive"];
type ArchiveFailure = Extract<ArchiveOutcome, { status: "failed" }>["code"];
type ForwardOutcome =
  | { status: "forwarded" }
  | { status: "failed"; code: "invalid_target" }
  | ({ status: "failed" } & ForwardErrorReason);

class CaptureError extends Error {
  readonly code: ArchiveFailure;
  constructor(code: ArchiveFailure) {
    super(code);
    this.code = code;
  }
}

// Allocate exactly the validated advertised length. Never decode or reserialize MIME.
// Check every chunk before copying: a false rawSize cannot grow this allocation.
async function capture(message: ForwardableEmailMessage): Promise<Uint8Array<ArrayBuffer>> {
  const size = message.rawSize;
  if (!Number.isSafeInteger(size) || size < 0) throw new CaptureError("invalid_size");
  if (size > MAX_RAW_BYTES) throw new CaptureError("oversize");
  try {
    return await readStreamBytes(message.raw, {
      maxBytes: MAX_RAW_BYTES,
      exactBytes: size,
      timeoutMs: CAPTURE_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof BoundedReadError) {
      if (error.code === "timeout") throw new CaptureError("capture_timeout");
      if (error.code === "size_mismatch" || error.code === "too_large")
        throw new CaptureError("size_mismatch");
    }
    throw new CaptureError("read_failed");
  }
}

async function captureOutcome(
  message: ForwardableEmailMessage,
): Promise<Uint8Array<ArrayBuffer> | Extract<ArchiveOutcome, { status: "failed" }>> {
  try {
    return await capture(message);
  } catch (error) {
    return { status: "failed", code: error instanceof CaptureError ? error.code : "read_failed" };
  }
}

/** The archive outcome, with the captured bytes for the head start (ADR 0029). */
async function archiveRaw(
  message: ForwardableEmailMessage,
  bucket: R2Bucket,
  key: string,
  metadata: Record<string, string>,
  /** Told of the bytes before they are stored; it neither waits nor throws. */
  captured: (bytes: Uint8Array) => void,
): Promise<[ArchiveOutcome, Uint8Array | null]> {
  const bytes = await captureOutcome(message);
  if (!(bytes instanceof Uint8Array)) return [bytes, null];
  captured(bytes);
  return [await storeRaw(bytes, bucket, key, metadata), bytes];
}

/**
 * Background work for a stored message. A mail with `mail` goes to an object near the
 * catalog, which starts it at once and requests its Workflow (ADR 0029). Any other mail, and
 * one that no object is known to have taken, is left to the Workflow alone: an object that
 * did take it goes on beside the Workflow. No failure here changes the email event's result.
 */
async function afterStore(
  env: Env,
  rawKey: string,
  ingestId: string,
  mail: StoredMail | null,
): Promise<void> {
  if (mail) {
    try {
      await handOffReceipt(env, mail);
      return;
    } catch (error) {
      logStageError("receipt_runner", "not_accepted", error, { ingestId });
    }
  }
  try {
    await requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, rawKey);
  } catch (error) {
    logStageError("processing_dispatch", "deferred", error, { ingestId });
  }
}

async function storeRaw(
  bytes: Uint8Array<ArrayBuffer>,
  bucket: R2Bucket,
  key: string,
  metadata: Record<string, string>,
): Promise<ArchiveOutcome> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    // Typed-array uploads have a fixed known length. R2 validates this checksum.
    const stored = await bucket.put(key, bytes, {
      sha256: digest,
      httpMetadata: { contentType: "message/rfc822" },
      customMetadata: { ...metadata, sha256 },
    });
    if (!stored) return { status: "failed", code: "raw_write_failed" };
    return { status: "stored", key, size: bytes.byteLength, sha256 };
  } catch {
    return { status: "failed", code: "raw_write_failed" };
  }
}

/** A single private, verified Gmail destination is the only first-phase route. */
function validTarget(
  message: ForwardableEmailMessage,
  target: string | undefined,
): target is string {
  return (
    !!target &&
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(gmail\.com|googlemail\.com)$/i.test(target) &&
    target.toLowerCase() !== message.to.toLowerCase()
  );
}

async function forward(
  message: ForwardableEmailMessage,
  target: string | undefined,
  ingestId: string,
): Promise<ForwardOutcome> {
  // Incoming X-Fumi-Ingest-ID values never control forwarding.
  if (!validTarget(message, target)) {
    return { status: "failed", code: "invalid_target" };
  }
  try {
    await message.forward(target, new Headers({ "X-Fumi-Ingest-ID": ingestId }));
    return { status: "forwarded" };
  } catch (error) {
    // Keep only a fixed code and an enhanced status; never the error text itself.
    return { status: "failed", ...classifyForwardError(error) };
  }
}

/**
 * The relayed copy's live original, or null to archive it. Any error or a slow lookup
 * archives the copy (fail open): copy grouping links a duplicate that slips through.
 */
async function relayedCopy(
  env: Env,
  bytes: Uint8Array,
  receivedAt: string,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      relayedCopyOf(env, bytes, receivedAt),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), RELAY_LOOKUP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The oldest receipt version that holds the outcome, so v1-only readers keep reading it. */
function forwardReceipt(forwarding: ForwardOutcome) {
  if (forwarding.status === "forwarded" || forwarding.code === "invalid_target") {
    return { schemaVersion: 1, forward: forwarding } as const;
  }
  const { code, smtpStatus } = forwarding;
  if (code === "forward_failed" && smtpStatus === undefined) {
    return { schemaVersion: 1, forward: { status: "failed", code } } as const;
  }
  return {
    schemaVersion: 3,
    forward: { status: "failed", code, ...(smtpStatus === undefined ? {} : { smtpStatus }) },
  } as const;
}

export async function receiveEmail(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const ingestId = crypto.randomUUID();
  const receivedAt = new Date().toISOString();
  const prefix = `ingest/${receivedAt.slice(0, 10)}/${ingestId}`;
  // Mail that Gmail forwarded back is never forwarded to Gmail again (#161).
  const relay = isGmailRelay(message.from, env.FORWARD_TO);
  const rawMetadata = {
    schemaVersion: "1",
    eventNotifications: "1",
    ...(relay ? { via: "gmail_forwarding" } : {}),
    ingestId,
    receivedAt,
    envelopeFrom: message.from,
    envelopeTo: message.to,
  };
  let archive: ArchiveOutcome;
  let forwarding: ForwardOutcome | undefined;
  // A forward the receipt does not wait for (v5): its outcome is only logged.
  let unawaited: Promise<ForwardOutcome> | undefined;
  let receiptForward:
    | ReturnType<typeof forwardReceipt>
    | {
        readonly schemaVersion: 4;
        readonly forward: { readonly status: "skipped"; readonly reason: "gmail_relay" };
      }
    | {
        readonly schemaVersion: 5;
        readonly forward: { readonly status: "skipped"; readonly reason: "not_awaited" };
      };
  let captured: Uint8Array | null = null;
  if (relay) {
    receiptForward = {
      schemaVersion: 4,
      forward: { status: "skipped", reason: "gmail_relay" },
    } as const;
    const bytes = await captureOutcome(message);
    if (bytes instanceof Uint8Array) {
      // A copy of mail fumi already holds keeps only its D1 record. When that record
      // cannot be written, the copy is archived instead, so no delivery goes unrecorded.
      const original = await relayedCopy(env, bytes, receivedAt);
      if (
        original !== null &&
        (await recordRelay(
          env.MAIL_CATALOG,
          ingestId,
          receivedAt,
          "duplicate_of_live",
          original,
        ).catch(() => false))
      ) {
        console.log(
          JSON.stringify({
            event: "ingest",
            ingestId,
            relay: "gmail",
            archive: "duplicate_of_live",
            forward: "skipped",
          }),
        );
        return;
      }
      archive = await storeRaw(bytes, env.MAIL_ARCHIVE, `${prefix}/raw.eml`, rawMetadata);
      captured = bytes;
    } else archive = bytes;
  } else {
    // Neither outcome gates the other. Both stay in the email event's awaited lifetime.
    // The capture starts first, as when both ran in one Promise.all.
    const archived = archiveRaw(
      message,
      env.MAIL_ARCHIVE,
      `${prefix}/raw.eml`,
      rawMetadata,
      // The object near the catalog prepares meanwhile (ADR 0029). Nothing leaves fumi
      // or is recorded for the mail before it is stored and handed over below.
      (bytes) => ctx.waitUntil(announceReceipt(env, ingestId, bytes)),
    );
    const forwarded = forward(message, env.FORWARD_TO, ingestId);
    [archive, captured] = await archived;
    // Once the original is stored, the receipt and everything after it no longer wait
    // for Gmail (owner, 2026-12-11 16:35 UTC). An unstored original or a bad target
    // keeps the outcome in the receipt: then the receipt is the failure's record.
    if (archive.status === "stored" && validTarget(message, env.FORWARD_TO)) {
      unawaited = forwarded;
      receiptForward = {
        schemaVersion: 5,
        forward: { status: "skipped", reason: "not_awaited" },
      } as const;
    } else {
      forwarding = await forwarded;
      receiptForward = forwardReceipt(forwarding);
    }
  }
  const receipt: Receipt = {
    ingestId,
    receivedAt,
    envelope: { from: message.from, to: message.to },
    reportedRawSize: Number.isSafeInteger(message.rawSize) ? message.rawSize : null,
    archive,
    ...receiptForward,
  };
  let receiptStatus: "stored" | "failed" = "stored";
  try {
    const stored = await env.MAIL_ARCHIVE.put(`${prefix}/receipt.json`, JSON.stringify(receipt), {
      httpMetadata: { contentType: "application/json" },
    });
    if (!stored) receiptStatus = "failed";
  } catch {
    receiptStatus = "failed";
  }
  if (relay) {
    const stored = archive.status === "stored";
    ctx.waitUntil(
      recordRelay(env.MAIL_CATALOG, ingestId, receivedAt, stored ? "archived" : "archive_failed")
        .then(() => undefined)
        .catch((error) => {
          logStageError("gmail_relay", "deferred", error, { ingestId });
        }),
    );
  }
  if (archive.status === "stored" || receiptStatus === "stored") {
    // Delivery has already been attempted. A D1/Workflow outage or the head start never
    // changes its result; the event of its receipt recovers work lost beyond the background
    // lifetime.
    // Only a message whose original and receipt are both stored can be catalogued as
    // live mail, and a large one is not kept in memory for a head start.
    const rawKey = `${prefix}/raw.eml`;
    const mail =
      archive.status === "stored" &&
      receiptStatus === "stored" &&
      captured &&
      captured.byteLength <= INGRESS_OWNER_LIMITS.rawBytes
        ? { rawKey, ingestId, receivedAt, rawSha256: archive.sha256, bytes: captured }
        : null;
    ctx.waitUntil(afterStore(env, rawKey, ingestId, mail));
  }
  // The email event still waits for the forward: its result decides a retry below.
  if (unawaited) forwarding = await unawaited;
  // Logs exclude envelopes, headers, payloads, hashes, recipients, and exception text.
  // A failed forward adds only its fixed code and enhanced status code.
  const outcome = {
    event: "ingest",
    ingestId,
    ...(relay ? { relay: "gmail" } : {}),
    archive: archive.status,
    // The forward's own outcome, also when the receipt did not wait for it.
    forward: forwarding?.status ?? receipt.forward.status,
    ...(unawaited ? { receiptForward: "not_awaited" } : {}),
    ...(forwarding?.status === "failed"
      ? {
          forwardCode: forwarding.code,
          ...("smtpStatus" in forwarding ? { smtpStatus: forwarding.smtpStatus } : {}),
        }
      : {}),
    receipt: receiptStatus,
  };
  if (
    archive.status === "failed" ||
    forwarding?.status === "failed" ||
    receiptStatus === "failed"
  ) {
    console.error(JSON.stringify(outcome));
  } else {
    console.log(JSON.stringify(outcome));
  }
  // Gmail forwarding is optional and fumi's archive is the copy that counts (owner,
  // 2026-11-23 17:53 UTC). A failed forward asks the sender to retry only when the
  // original or its receipt is not stored (a v1/v3 receipt is the failure's record; a
  // v5 one leaves it to the log line above, owner 2026-12-11 16:35 UTC): a retry
  // cannot fix a forward that fails every time (a DMARC-strict sender) and only
  // archives another copy. Successful forwarding is preserved across R2 failures.
  if (
    forwarding?.status === "failed" &&
    (archive.status !== "stored" || receiptStatus !== "stored")
  ) {
    throw new Error("Forwarding did not complete");
  }
  // Gmail keeps its copy, but fumi sees relayed mail nowhere else: ask for a retry like a
  // failed forward. A declared size that cannot be stored fails the same way on every retry.
  if (
    relay &&
    archive.status === "failed" &&
    archive.code !== "invalid_size" &&
    archive.code !== "oversize"
  ) {
    throw new Error("Relayed mail was not stored");
  }
}
