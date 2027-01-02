// The first steps of a new live mail, run near the catalog as soon as it is stored (ADR
// 0029, docs/processing-workflows.md#head-start). A code the owner waits for then does not
// wait for the Workflow to start. It runs the functions the Workflow's steps call and
// leaves out what only the Workflow decides: completing or failing the job, routing and
// the notification webhook. The Workflow is created for every mail as before and repeats
// whatever this did not finish.
import { DurableObject } from "cloudflare:workers";
import { withTimeout } from "../shared/bounded-io.ts";
import { ARCHIVE_LIMITS } from "../catalog/limits.ts";
import { indexMailIdentity } from "../catalog/mail-identity.ts";
import { notifyMailLive } from "../mail/mail-live.ts";
import { buildMailPreview } from "../processing/mail-preview.ts";
import { pushMail } from "../plugins/web-push.ts";
import { queueNextLook } from "../processing/message-look.ts";
import { buildMailSignInLink } from "../processing/mail-sign-in-link.ts";
import { extractArchiveMail, parseOnce } from "../extraction/mime-extraction.ts";
import type { ParsedOnce } from "../extraction/mime-extraction.ts";
import {
  INGRESS_OWNER_LIMITS,
  offerPreparedOwner,
  prepareOwnerOffer,
} from "../routing/owner-ingress.ts";
import type { PreparedOwnerOffer } from "../routing/owner-ingress.ts";
import { requestProcessing, startProcessingAtReceipt } from "../processing/processing-jobs.ts";
import { indexArchiveSourceAgain } from "../catalog/reconcile.ts";
import { routingSignIn } from "../routing/routing-auth.ts";
import { loadDispatchConfiguration } from "../routing/routing-dispatch-config.ts";
import type { DispatchConfiguration } from "../routing/routing-dispatch-config.ts";
import { safeErrorSummary, type SafeErrorSummary } from "../shared/error-summary.ts";

export const RECEIPT_RUNNER_LIMITS = {
  /** Objects that share the mail, so a burst does not queue on one thread.
   * Measured 2027-01-02: at most 15 mails came in one minute, and 194 were done 4.5 s after
   * receipt at the latest, most of it waiting. */
  objects: 4,
  /** How long the email handler waits for an object to take a mail.
   * Measured 2027-01-02: 194 mails were taken 0.9 s after receipt at the median and 2.3 s at
   * most, with the storing before it. Two in a week were not taken in time; the Workflow
   * alone then does the work. */
  acceptMs: 3_000,
  /** How long an object keeps what it prepared for a mail that is never handed over.
   * From: above the 17 s that the slowest `email()` events take (99.9th percentile, 2027-01-02),
   * and short, because it holds up to `INGRESS_OWNER_LIMITS.rawBytes` for each. */
  keepMs: 30_000,
} as const;

/** A live mail whose original and receipt are both stored. */
export interface StoredMail {
  rawKey: string;
  ingestId: string;
  receivedAt: string;
  rawSha256: string;
  /** The original, at most `INGRESS_OWNER_LIMITS.rawBytes`. */
  bytes: Uint8Array;
}

/** What a mail's bytes allow before it is stored: only reads, and nothing leaves fumi. */
interface EarlyReceipt {
  /** The message, which the owner's offer and the extraction parse once between them. */
  original: ParsedOnce;
  configuration: Promise<DispatchConfiguration | null>;
  offer: Promise<PreparedOwnerOffer>;
}

function prepareReceipt(env: Env, bytes: Uint8Array): EarlyReceipt {
  const configuration = loadDispatchConfiguration(env);
  const original = parseOnce(bytes);
  const offer = prepareOwnerOffer(configuration, original);
  // Awaited later, or never for a mail that is not handed over.
  for (const promise of [configuration, offer]) promise.catch(() => undefined);
  return { original, configuration, offer };
}

/** Stores nothing itself: the job row it writes first is what outlives it. */
export class ReceiptRunner extends DurableObject<Env> {
  private readonly early = new Map<string, EarlyReceipt>();

  /**
   * Starts on a mail that the email handler is still storing: it wakes the object and
   * reads the rules and the message, in memory alone. `accept` takes it from there, and
   * does without it when this call did not arrive.
   */
  prepare(ingestId: string, bytes: Uint8Array): void {
    const early = prepareReceipt(this.env, bytes);
    const forget = () => this.early.delete(ingestId);
    this.early.set(ingestId, early);
    // Rules that could not be read are read again for the accepted mail.
    early.configuration.catch(forget);
    setTimeout(forget, RECEIPT_RUNNER_LIMITS.keepMs);
  }

  /**
   * Answers once the mail has its job row, and goes on in the object's own lifetime: the
   * event of its receipt starts the Workflow of a job whose object stopped. Without the row
   * it rejects and the email handler requests the Workflow itself.
   */
  async accept(mail: StoredMail): Promise<void> {
    const started = startProcessingAtReceipt(this.env.MAIL_CATALOG, mail.rawKey);
    const early = this.early.get(mail.ingestId);
    this.early.delete(mail.ingestId);
    this.ctx.waitUntil(
      runReceipt(
        this.env,
        mail,
        started.catch(() => null),
        early,
      ),
    );
    try {
      await started;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "receipt_runner_accept",
          status: "failed",
          ingestId: mail.ingestId,
          ...safeErrorSummary(error),
        }),
      );
      // oxlint-disable-next-line preserve-caught-error -- Causes can contain mail and SQL parameters.
      throw new Error("Receipt not recorded");
    }
  }
}

function deadline<T>(ms: number, operation: Promise<T>): Promise<T> {
  return withTimeout(operation, ms, () => new Error("Receipt deadline"));
}

/** The object near the catalog that a mail goes to. */
function runnerOf(env: Env, ingestId: string) {
  // A binding to this Worker's own class has no type of its own in the generated Env.
  const runners = env.RECEIPT_RUNNER as DurableObjectNamespace<ReceiptRunner>;
  const name = `receipt-${Number.parseInt(ingestId.slice(0, 2), 16) % RECEIPT_RUNNER_LIMITS.objects}`;
  // The hint counts only when the object is first made.
  return runners.getByName(name, { locationHint: "apac-ne" });
}

/** Gives a mail that is still being stored to its object, to prepare for it. Never
 * rejects: `handOffReceipt` brings the mail again. */
export async function announceReceipt(
  env: Env,
  ingestId: string,
  bytes: Uint8Array,
): Promise<void> {
  if (bytes.byteLength > INGRESS_OWNER_LIMITS.rawBytes) return;
  try {
    await deadline(
      RECEIPT_RUNNER_LIMITS.acceptMs,
      Promise.resolve(runnerOf(env, ingestId).prepare(ingestId, bytes)),
    );
  } catch {
    // Only time is lost.
  }
}

/** Hands a stored mail to an object near the catalog. Rejects when it is not known to
 * have been taken; it may still run then. */
export async function handOffReceipt(env: Env, mail: StoredMail): Promise<void> {
  await deadline(
    RECEIPT_RUNNER_LIMITS.acceptMs,
    Promise.resolve(runnerOf(env, mail.ingestId).accept(mail)),
  );
}

type HeadStart =
  | Awaited<ReturnType<typeof pushMail>>["status"]
  /** Another pass has the job, or it could not be recorded. */
  | "not_started"
  | "not_extracted"
  | "not_catalogued"
  | "deferred";

/**
 * Everything the object does for one mail. `started` is the attempt it may run, or null
 * when another pass has the job or it could not be recorded: then the mail is left to the
 * Workflow. It never rejects, and logs fixed states, milliseconds since receipt, and
 * sanitized error summaries (`safeErrorSummary`) on failures: raw error messages can carry
 * mail content or SQL parameters.
 */
export async function runReceipt(
  env: Env,
  mail: StoredMail,
  started: Promise<string | null>,
  early: EarlyReceipt = prepareReceipt(env, mail.bytes),
): Promise<void> {
  const { rawKey, ingestId, rawSha256 } = mail;
  const received = Date.parse(mail.receivedAt);
  const times: Record<string, number> = {};
  const mark = (name: string) => {
    times[name] = Date.now() - received;
  };
  mark("acceptedMs");
  // Open lists read again after each stage they show; no stage waits for the notice.
  const notices: Promise<void>[] = [];
  const shown = () => {
    notices.push(notifyMailLive(env));
  };

  const catalogued = catalogue(env, rawKey).then((done) => {
    if (done) {
      mark("cataloguedMs");
      shown();
    }
    return done;
  });
  // The Workflow is requested once this catalog commit has ended or was given up, so that
  // its own does not race with it.
  const requested = catalogued
    .then(() => requestProcessing(env.MAIL_CATALOG, env.MAIL_PROCESSING, rawKey))
    .catch((error) => {
      console.error(
        JSON.stringify({
          event: "processing_dispatch",
          status: "deferred",
          ingestId,
          ...safeErrorSummary(error),
        }),
      );
    });
  const offered = (async () => {
    // An offer of a mail that another pass routes could reopen its outcome.
    if ((await started) === null) return;
    // The owner's answer is the outcome the list shows.
    if (await offerOwner(env, mail, early.offer, catalogued)) shown();
  })();
  // What the rules, the observers and the classifier may know of the sender, the code and the
  // links is kept in D1. Stored from memory meanwhile, it is one lookup for each of them, and
  // none reads the message again.
  const signals = (async () => {
    if (!(await early.configuration) || !(await catalogued)) return;
    await routingSignIn(env, rawKey, rawSha256, {
      reading: early.original.signIn,
      original: early.original.bytes,
    });
  })().catch(() => undefined);

  // A copy of the same message may be about to notify, and finds what an owner answers here
  // only through this mail's identity (docs/routing-dispatch.md, "Copies of one message").
  // Apart from the offer, so the push does not wait for it. The Workflow writes what fails.
  const identified = (async () => {
    const prepared = await early.offer.catch(() => null);
    if (prepared?.status !== "ready" || !(await catalogued)) return;
    await indexMailIdentity(env, rawKey);
  })().catch((error) => {
    console.error(
      JSON.stringify({
        event: "mail_identity",
        status: "deferred",
        ingestId,
        ...safeErrorSummary(error),
      }),
    );
  });

  // The Workflow looks at the mail again until nothing of it is open. A code or a link that an
  // owner was offered here leaves D1 after 15 minutes even when that Workflow does not end.
  const kept = (async () => {
    await offered;
    const prepared = await early.offer.catch(() => null);
    if (prepared?.status === "ready") await queueNextLook(env, rawKey, "disabled");
  })();

  const headStart = async (): Promise<HeadStart> => {
    const instanceId = await started;
    if (instanceId === null) return "not_started";
    // Only the Workflow records an extraction that is blocked: recorded here, it could
    // replace the complete one of a Workflow that has caught up.
    const extraction = await extractArchiveMail(
      env.MAIL_ARCHIVE,
      env.MAIL_CATALOG,
      rawKey,
      instanceId,
      { recordBlocked: false, original: { ...early.original, sha256: rawSha256 } },
    );
    if (extraction.status !== "complete") return "not_extracted";
    mark("extractedMs");
    if (!(await catalogued)) return "not_catalogued";
    if (extraction.changed) shown();
    // Each tells the lists itself: the Workflow finds a reading done and says nothing, also
    // when the other one failed.
    const told = async (reading: Promise<{ changed: boolean }>) => {
      if ((await reading).changed) shown();
    };
    // Both must have ended well: a push without the code would spend the mail's only one.
    const reading = await early.original.signIn();
    await Promise.all([
      told(buildMailPreview(env, rawKey, Date.now(), reading)),
      told(buildMailSignInLink(env, rawKey, { reading })),
    ]);
    mark("readMs");
    // An owner that has not answered holds the push; the Workflow then waits for it.
    const { status } = await pushMail(env, rawKey, {
      final: false,
      after: offered,
      configuration: () => early.configuration,
    });
    mark("pushedMs");
    return status;
  };
  let headStartError: SafeErrorSummary | undefined;
  const status = await headStart().catch((error): HeadStart => {
    headStartError = safeErrorSummary(error);
    return "deferred";
  });
  await Promise.all([requested, offered, signals, identified, kept]);
  await Promise.all(notices);
  const line = JSON.stringify({
    event: "receipt_runner",
    ingestId,
    status,
    ...times,
    ...(headStartError ?? {}),
  });
  if (["not_started", "not_catalogued", "deferred"].includes(status)) console.error(line);
  else console.log(line);
}

/** Whether the mail is in the catalog, within the bound. No try starts after it; one under
 * way may still commit, which the Workflow's own tries allow for. */
async function catalogue(env: Env, rawKey: string): Promise<boolean> {
  const { prepareMs } = INGRESS_OWNER_LIMITS;
  try {
    await deadline(
      prepareMs,
      indexArchiveSourceAgain(env.MAIL_ARCHIVE, env.MAIL_CATALOG, rawKey, {
        tries: ARCHIVE_LIMITS.commitTries,
        until: Date.now() + prepareMs,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/** Offers the mail to its exclusive owner from the original bytes (ADR 0012). Returns
 * whether an offer was made. */
async function offerOwner(
  env: Env,
  mail: StoredMail,
  preparing: Promise<PreparedOwnerOffer>,
  catalogued: Promise<boolean>,
): Promise<boolean> {
  const { rawKey, ingestId, receivedAt, rawSha256 } = mail;
  const received = Date.parse(receivedAt);
  try {
    const prepared = await deadline(INGRESS_OWNER_LIMITS.prepareMs, preparing);
    if (prepared.status !== "ready") return false;
    // The offer is fenced on the catalog row.
    const inCatalog = (async () => {
      if (!(await catalogued)) throw new Error("Not catalogued");
    })();
    // An offer that ends before it needs the row leaves this unread.
    inCatalog.catch(() => undefined);
    const offered = await offerPreparedOwner(env, prepared, {
      rawKey,
      rawSha256,
      receivedAt,
      catalogued: inCatalog,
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
    return offered.status === "offered";
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "owner_ingress",
        status: "deferred",
        ingestId,
        ...safeErrorSummary(error),
      }),
    );
    return false;
  }
}
