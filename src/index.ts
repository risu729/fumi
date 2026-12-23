// Mail content cannot choose actions; HTTP tools require server-resolved grants.
import { MAX_RAW_BYTES, CAPTURE_TIMEOUT_MS, ARCHIVE_WRITE_TIMEOUT_MS } from "./limits.ts";
import { ingressMode } from "../ingress-options.ts";
import { reconcileArchive } from "./reconcile.ts";
import { repairProcessing, requestProcessing } from "./processing-jobs.ts";
import { handleHttp } from "./http.ts";
import { applyProviderEvent, reconcileProviderEvents } from "./outbound-events.ts";
import { dispatchScheduledSends } from "./outbound-schedule.ts";
import { projectSentReplyParents, projectSentSearch } from "./outbound.ts";
import { repairMailReplyLinks } from "./mail-reply-links.ts";
import { repairMailCorrespondents } from "./mail-correspondents.ts";
import { repairMailBimi } from "./bimi.ts";
import { repairMailSmime } from "./smime-check.ts";
import { indexSentBodies } from "./sent-body-search.ts";
import { cleanupAttachmentUploads } from "./attachment-upload.ts";
import { reconcileSms } from "./sms-ingest.ts";
import { deliverEvents } from "./event-delivery.ts";
import { eventRuntime } from "./event-runtime.ts";
import { repairContentSearch } from "./content-search.ts";
import { repairMailPreviews } from "./mail-preview.ts";
import { scrubMailSignInLinks } from "./mail-sign-in-link.ts";
import { repairAttachmentConversions } from "./attachment-conversion.ts";
import { resolveAttachmentPasswords } from "./attachment-passwords.ts";
import { repairRoutingDispatch } from "./routing-dispatch.ts";
import { repinOwnerManifests } from "./routing-owner-repin.ts";
import { routingRuntime } from "./routing-runtime.ts";
import { repairManagedMailCorpus } from "./managed-mail-corpus.ts";
import { ensureTakeoutWorkflow } from "./gmail-takeout-import.ts";
import { ensurePstWorkflow } from "./pst-import.ts";
import { repairMailIdentity } from "./mail-identity.ts";
import { INGRESS_OWNER_LIMITS, offerPreparedOwner, prepareOwnerOffer } from "./owner-ingress.ts";
import { classifyForwardError, type ForwardErrorReason } from "./forward-failure.ts";
import { notifyMailLive } from "./mail-live.ts";
import {
  isGmailRelay,
  recordRelay,
  relayedCopyOf,
  RELAY_LOOKUP_TIMEOUT_MS,
} from "./gmail-relay.ts";

export { MailLive } from "./mail-live.ts";
export { MailProcessing } from "./mail-processing.ts";
export { TakeoutImport } from "./gmail-takeout-workflow.ts";
export { PstImport } from "./pst-import-workflow.ts";
import type { ArchiveReceipt } from "./receipt-schema.ts";

export type Receipt = ArchiveReceipt;
type ArchiveOutcome = Receipt["archive"];
type ArchiveFailure = Extract<ArchiveOutcome, { status: "failed" }>["code"];
type ForwardOutcome =
  | { status: "forwarded" }
  | { status: "failed"; code: "invalid_target" }
  | ({ status: "failed" } & ForwardErrorReason);

// Standalone mode must decide acceptance before the email event ends, so it
// bounds R2 writes. Forwarding mode keeps awaiting the write as before: a slow
// write there still captures the original instead of being abandoned.
async function boundedWrite<T>(write: () => Promise<T>, bounded: boolean): Promise<T> {
  if (!bounded) return write();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      write(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Archive write deadline")),
          ARCHIVE_WRITE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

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
  const bytes = new Uint8Array(size);
  const reader = message.raw.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CaptureError("capture_timeout")), CAPTURE_TIMEOUT_MS);
  });
  let offset = 0;
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- Read each MIME chunk before enforcing the byte limit and deadline.
      const { value, done } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      if (value.byteLength > size - offset) throw new CaptureError("size_mismatch");
      bytes.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== size) throw new CaptureError("size_mismatch");
    return bytes;
  } catch (error) {
    // Cancellation must not extend the capture deadline if an underlying source stalls.
    // Observe cancellation rejection while bounding cleanup to the current microtask.
    await Promise.race([reader.cancel().catch(() => undefined), Promise.resolve()]);
    throw error instanceof CaptureError ? error : new CaptureError("read_failed");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    reader.releaseLock();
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

/** The archive outcome, with the captured bytes for the owner offer at ingress. */
async function archiveRaw(
  message: ForwardableEmailMessage,
  bucket: R2Bucket,
  key: string,
  metadata: Record<string, string>,
  bounded: boolean,
): Promise<[ArchiveOutcome, Uint8Array | null]> {
  const bytes = await captureOutcome(message);
  if (!(bytes instanceof Uint8Array)) return [bytes, null];
  return [await storeRaw(bytes, bucket, key, metadata, bounded), bytes];
}

/**
 * Background work for a stored message: an exclusive owner offer straight from the
 * original bytes (ADR 0012), alongside the MIME Workflow. A message that an owner rule
 * matches is catalogued before its Workflow is requested, so the two catalog commits do
 * not race; that preparation is bounded, and the Workflow is requested once it ends or
 * times out. No failure here changes the email event's result.
 */
async function afterStore(
  env: Env,
  rawKey: string,
  ingestId: string,
  receivedAt: string,
  owner: { bytes: Uint8Array; rawSha256: string } | null,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A preparation that outlives its bound commits nothing more: the Workflow's own catalog
  // commit must not race with it.
  const deadline = Date.now() + INGRESS_OWNER_LIMITS.prepareMs;
  const prepared = owner
    ? await Promise.race([
        prepareOwnerOffer(env, rawKey, owner.bytes, deadline).catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), INGRESS_OWNER_LIMITS.prepareMs);
        }),
      ])
    : null;
  if (timer !== undefined) clearTimeout(timer);
  const processing = requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, rawKey).catch(() => {
    console.error(JSON.stringify({ event: "processing_dispatch", status: "deferred", ingestId }));
  });
  if (owner && prepared?.status === "ready") {
    // The mail is catalogued, so an open list can show its row.
    const noticed = notifyMailLive(env);
    const received = Date.parse(receivedAt);
    try {
      const offered = await offerPreparedOwner(env, prepared, {
        rawKey,
        rawSha256: owner.rawSha256,
        receivedAt,
      });
      // Latency evidence: fixed states and milliseconds since receipt, no mail content.
      const { firstSentAt, ...outcome } =
        offered.status === "offered" ? offered : { ...offered, firstSentAt: 0 };
      console.log(
        JSON.stringify({
          event: "owner_ingress",
          ingestId,
          ...outcome,
          ...(firstSentAt ? { firstOfferMs: firstSentAt - received } : {}),
          elapsedMs: Date.now() - received,
        }),
      );
    } catch {
      console.error(JSON.stringify({ event: "owner_ingress", status: "deferred", ingestId }));
    }
    await noticed;
    // The owner's answer is the outcome the list shows.
    await notifyMailLive(env);
  } else if (owner && prepared === null) {
    console.error(JSON.stringify({ event: "owner_ingress", status: "deferred", ingestId }));
  }
  await processing;
}

async function storeRaw(
  bytes: Uint8Array<ArrayBuffer>,
  bucket: R2Bucket,
  key: string,
  metadata: Record<string, string>,
  bounded: boolean,
): Promise<ArchiveOutcome> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    // Typed-array uploads have a fixed known length. R2 validates this checksum.
    const stored = await boundedWrite(
      () =>
        bucket.put(key, bytes, {
          sha256: digest,
          httpMetadata: { contentType: "message/rfc822" },
          customMetadata: { ...metadata, sha256 },
        }),
      bounded,
    );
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
function forwardReceipt(forwarding: ForwardOutcome | undefined, relay: boolean) {
  if (relay) {
    return { schemaVersion: 4, forward: { status: "skipped", reason: "gmail_relay" } } as const;
  }
  if (!forwarding) {
    return { schemaVersion: 2, forward: { status: "skipped", reason: "archive_only" } } as const;
  }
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

export default {
  fetch: handleHttp,
  async queue(batch, env): Promise<void> {
    if (batch.queue !== "fumi-delivery-events") throw new Error("Unexpected delivery queue");
    for (const message of batch.messages) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- Bound receipt processing and ack only persisted events.
        await applyProviderEvent(env, message.body);
        message.ack();
      } catch {
        // Back off so a short D1 or R2 outage cannot spend every Queue retry
        // before the event is stored: 30 s doubling per attempt, at most 15 min.
        const attempt = Number.isSafeInteger(message.attempts) ? Math.max(message.attempts, 1) : 1;
        message.retry({ delaySeconds: Math.min(30 * 2 ** Math.min(attempt - 1, 5), 900) });
        console.error(JSON.stringify({ event: "delivery_event", status: "deferred" }));
      }
    }
  },
  async scheduled(_controller, env): Promise<void> {
    let failed = false;
    try {
      const result = await reconcileArchive(env.MAIL_ARCHIVE, env.MAIL_CATALOG);
      console.log(JSON.stringify({ event: "archive_reconcile", ...result }));
    } catch {
      // Storage errors can include private keys or SQL parameters. Log only a fixed code.
      console.error(JSON.stringify({ event: "archive_reconcile", status: "failed" }));
      failed = true;
    }
    try {
      const processing = await repairProcessing(
        env.MAIL_CATALOG,
        env.MAIL_PROCESSING,
        Date.now(),
        true,
      );
      console.log(JSON.stringify({ event: "processing_repair", ...processing }));
    } catch {
      console.error(JSON.stringify({ event: "processing_repair", status: "failed" }));
      failed = true;
    }
    try {
      const identity = await repairMailIdentity(env, undefined, undefined, true);
      console.log(JSON.stringify({ event: "mail_identity", ...identity }));
    } catch {
      console.error(JSON.stringify({ event: "mail_identity", status: "deferred" }));
      failed = true;
    }
    try {
      const conversions = await repairAttachmentConversions({
        ...env,
        resolveAttachmentPasswords: (input) => resolveAttachmentPasswords(env, input),
      });
      console.log(JSON.stringify({ event: "attachment_conversion_repair", ...conversions }));
    } catch {
      console.error(JSON.stringify({ event: "attachment_conversion_repair", status: "deferred" }));
      failed = true;
    }
    try {
      const previews = await repairMailPreviews(env, Date.now(), true);
      console.log(JSON.stringify({ event: "mail_preview_repair", ...previews }));
    } catch {
      console.error(JSON.stringify({ event: "mail_preview_repair", status: "deferred" }));
      failed = true;
    }
    try {
      const signIn = await scrubMailSignInLinks(env);
      console.log(JSON.stringify({ event: "mail_sign_in_links", ...signIn }));
    } catch {
      console.error(JSON.stringify({ event: "mail_sign_in_links", status: "deferred" }));
      failed = true;
    }
    try {
      const links = await repairMailReplyLinks(env, Date.now(), true);
      console.log(JSON.stringify({ event: "mail_reply_links", ...links }));
    } catch {
      console.error(JSON.stringify({ event: "mail_reply_links", status: "deferred" }));
      failed = true;
    }
    try {
      const correspondents = await repairMailCorrespondents(env, Date.now(), true);
      console.log(JSON.stringify({ event: "mail_correspondents", ...correspondents }));
    } catch {
      console.error(JSON.stringify({ event: "mail_correspondents", status: "deferred" }));
      failed = true;
    }
    try {
      const search = await repairContentSearch(env, Date.now(), true);
      console.log(JSON.stringify({ event: "content_search_repair", ...search }));
    } catch {
      console.error(JSON.stringify({ event: "content_search_repair", status: "deferred" }));
      failed = true;
    }
    try {
      const corpus = await repairManagedMailCorpus(env);
      console.log(JSON.stringify({ event: "managed_mail_corpus", ...corpus }));
    } catch {
      console.error(JSON.stringify({ event: "managed_mail_corpus", status: "deferred" }));
      failed = true;
    }
    try {
      const takeout = await ensureTakeoutWorkflow(env);
      console.log(JSON.stringify({ event: "gmail_takeout", ...takeout }));
    } catch {
      console.error(JSON.stringify({ event: "gmail_takeout", status: "deferred" }));
      failed = true;
    }
    try {
      const pst = await ensurePstWorkflow(env);
      console.log(JSON.stringify({ event: "pst_import", ...pst }));
    } catch {
      console.error(JSON.stringify({ event: "pst_import", status: "deferred" }));
      failed = true;
    }
    try {
      // Before the dispatch repair, so a newly pinned revision is taken up in the same pass.
      const repin = await repinOwnerManifests(env);
      const refused = repin.owners.some((owner) => owner.outcome.startsWith("refused_"));
      // A refused publication stays refused until the owner fixes it: an error log, but not
      // a failed pass every five minutes. The dispatch repair below reports a bad artifact.
      if (repin.status === "invalid_config" || refused) {
        console.error(JSON.stringify({ event: "owner_manifest_repin", ...repin }));
      } else {
        console.log(JSON.stringify({ event: "owner_manifest_repin", ...repin }));
      }
    } catch {
      console.error(JSON.stringify({ event: "owner_manifest_repin", status: "deferred" }));
      failed = true;
    }
    try {
      const routing = await repairRoutingDispatch(env, routingRuntime(env), undefined, true);
      if (["invalid_config", "stale", "draining"].includes(routing.status)) failed = true;
      console.log(JSON.stringify({ event: "routing_dispatch", ...routing }));
    } catch {
      console.error(JSON.stringify({ event: "routing_dispatch", status: "deferred" }));
      failed = true;
    }
    try {
      const outbound = await reconcileProviderEvents(env);
      console.log(JSON.stringify({ event: "outbound_reconcile", ...outbound }));
    } catch {
      console.error(JSON.stringify({ event: "outbound_reconcile", status: "deferred" }));
      failed = true;
    }
    try {
      const sent = await projectSentSearch(env);
      console.log(JSON.stringify({ event: "sent_search_projection", ...sent }));
    } catch {
      console.error(JSON.stringify({ event: "sent_search_projection", status: "deferred" }));
      failed = true;
    }
    try {
      const sent = await projectSentReplyParents(env);
      console.log(JSON.stringify({ event: "sent_reply_projection", ...sent }));
    } catch {
      console.error(JSON.stringify({ event: "sent_reply_projection", status: "deferred" }));
      failed = true;
    }
    try {
      const schedules = await dispatchScheduledSends(env);
      console.log(JSON.stringify({ event: "scheduled_sends", ...schedules }));
      if (schedules.deferred) failed = true;
    } catch {
      console.error(JSON.stringify({ event: "scheduled_sends", status: "deferred" }));
      failed = true;
    }
    try {
      const uploads = await cleanupAttachmentUploads(env);
      console.log(JSON.stringify({ event: "attachment_upload_cleanup", ...uploads }));
    } catch {
      console.error(JSON.stringify({ event: "attachment_upload_cleanup", status: "deferred" }));
      failed = true;
    }
    try {
      const sms = await reconcileSms(env);
      if (sms.invalid) {
        // A raw SMS object without trustworthy metadata needs an operator; it is never
        // turned into a row.
        console.error(JSON.stringify({ event: "sms_reconcile", ...sms }));
        failed = true;
      } else console.log(JSON.stringify({ event: "sms_reconcile", ...sms }));
    } catch {
      console.error(JSON.stringify({ event: "sms_reconcile", status: "deferred" }));
      failed = true;
    }
    try {
      const bodies = await indexSentBodies(env);
      // A row whose input could not be read or published stays for the next run, and
      // marks this run failed so that repeated request failures are visible.
      if (bodies.deferred > 0) {
        console.error(JSON.stringify({ event: "sent_body_search", ...bodies }));
        failed = true;
      } else console.log(JSON.stringify({ event: "sent_body_search", ...bodies }));
    } catch {
      console.error(JSON.stringify({ event: "sent_body_search", status: "deferred" }));
      failed = true;
    }
    try {
      const delivery = await deliverEvents(env.MAIL_CATALOG, eventRuntime(env));
      console.log(JSON.stringify({ event: "event_delivery", ...delivery }));
    } catch {
      console.error(JSON.stringify({ event: "event_delivery", status: "deferred" }));
      failed = true;
    }
    // Last: it fetches from senders' hosts and draws logos, the slowest pass here.
    try {
      const bimi = await repairMailBimi(env);
      console.log(JSON.stringify({ event: "mail_bimi", ...bimi }));
    } catch {
      console.error(JSON.stringify({ event: "mail_bimi", status: "deferred" }));
      failed = true;
    }
    // S/MIME signatures (ADR 0024): retries and mail archived before the check started.
    try {
      const smime = await repairMailSmime(env);
      console.log(JSON.stringify({ event: "mail_smime", ...smime }));
    } catch {
      console.error(JSON.stringify({ event: "mail_smime", status: "deferred" }));
      failed = true;
    }
    if (failed) throw new Error("Archive reconciliation did not complete");
  },
  async email(message, env, ctx): Promise<void> {
    let mode: ReturnType<typeof ingressMode>;
    try {
      mode = ingressMode(env.INGRESS_MODE);
    } catch {
      console.error(JSON.stringify({ event: "ingest", status: "invalid_config" }));
      message.setReject("Mail receiver configuration is invalid");
      return;
    }
    const ingestId = crypto.randomUUID();
    const receivedAt = new Date().toISOString();
    const prefix = `ingest/${receivedAt.slice(0, 10)}/${ingestId}`;
    // Mail that Gmail forwarded back is never forwarded to Gmail again (#161).
    const relay = isGmailRelay(message.from, env.FORWARD_TO);
    const rawMetadata = {
      schemaVersion: "1",
      // A late raw write is not acceptance in standalone mode. The matching
      // successful receipt must authorize events/actions during reconciliation.
      eventNotifications: mode === "forward" ? "1" : "0",
      ...(mode === "archive-only" ? { ingressMode: mode } : {}),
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
    let captured: Uint8Array | null = null;
    if (relay) {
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
        archive = await storeRaw(
          bytes,
          env.MAIL_ARCHIVE,
          `${prefix}/raw.eml`,
          rawMetadata,
          mode === "archive-only",
        );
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
        mode === "archive-only",
      );
      const forwarded = mode === "forward" ? forward(message, env.FORWARD_TO, ingestId) : undefined;
      [archive, captured] = await archived;
      // Once the original is stored, the receipt and everything after it no longer wait
      // for Gmail (owner, 2026-12-11 16:35 UTC). An unstored original or a bad target
      // keeps the outcome in the receipt: then the receipt is the failure's record.
      if (forwarded && archive.status === "stored" && validTarget(message, env.FORWARD_TO))
        unawaited = forwarded;
      else forwarding = await forwarded;
    }
    const receipt: Receipt = {
      ingestId,
      receivedAt,
      envelope: { from: message.from, to: message.to },
      reportedRawSize: Number.isSafeInteger(message.rawSize) ? message.rawSize : null,
      archive,
      ...(unawaited
        ? ({ schemaVersion: 5, forward: { status: "skipped", reason: "not_awaited" } } as const)
        : forwardReceipt(forwarding, relay)),
    };
    // setReject is permanent, not a request for SMTP retry. Do this before the
    // best-effort receipt write so its failure cannot hide missing raw bytes.
    if (mode === "archive-only" && archive.status === "failed") {
      message.setReject("Message could not be stored");
    }
    let receiptStatus: "stored" | "failed" = "stored";
    try {
      const stored = await boundedWrite(
        () =>
          env.MAIL_ARCHIVE.put(`${prefix}/receipt.json`, JSON.stringify(receipt), {
            httpMetadata: { contentType: "application/json" },
          }),
        mode === "archive-only",
      );
      if (!stored) receiptStatus = "failed";
    } catch {
      receiptStatus = "failed";
    }
    if (relay) {
      const stored = archive.status === "stored";
      ctx.waitUntil(
        recordRelay(env.MAIL_CATALOG, ingestId, receivedAt, stored ? "archived" : "archive_failed")
          .then(() => undefined)
          .catch(() => {
            console.error(JSON.stringify({ event: "gmail_relay", status: "deferred", ingestId }));
          }),
      );
    }
    if (archive.status === "stored" || receiptStatus === "stored") {
      // Delivery has already been attempted. A D1/Workflow outage or an owner offer
      // never changes its result; R2 sweeps recover work lost beyond the background
      // lifetime. Only a message whose original and receipt are both stored can be
      // catalogued as live mail for an owner offer, and a large one is not kept in memory
      // for it.
      const owner =
        archive.status === "stored" &&
        receiptStatus === "stored" &&
        captured &&
        captured.byteLength <= INGRESS_OWNER_LIMITS.rawBytes
          ? { bytes: captured, rawSha256: archive.sha256 }
          : null;
      ctx.waitUntil(
        afterStore(env, `${prefix}/raw.eml`, ingestId, receivedAt, owner).catch(() => undefined),
      );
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
    // failed forward. Archive-only mode has already rejected it above.
    // A declared size that cannot be stored fails the same way on every retry.
    if (
      relay &&
      mode === "forward" &&
      archive.status === "failed" &&
      archive.code !== "invalid_size" &&
      archive.code !== "oversize"
    ) {
      throw new Error("Relayed mail was not stored");
    }
  },
} satisfies ExportedHandler<Env>;
