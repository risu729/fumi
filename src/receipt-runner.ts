// The first steps of a new live mail, run near the catalog as soon as it is stored (ADR
// 0029, docs/processing-workflows.md#head-start). A code the owner waits for then does not
// wait for the Workflow to start. It runs the functions the Workflow's steps call and
// leaves out what only the Workflow decides: completing or failing the job, routing and
// the notification webhook. The Workflow is created for every mail as before and repeats
// whatever this did not finish.
import { DurableObject } from "cloudflare:workers";
import { notifyMailLive } from "./mail-live.ts";
import { buildMailPreview } from "./mail-preview.ts";
import { pushMail } from "./mail-push.ts";
import { buildMailSignInLink } from "./mail-sign-in-link.ts";
import { extractArchiveMail } from "./mime-extraction.ts";
import { INGRESS_OWNER_LIMITS, offerPreparedOwner, prepareOwnerOffer } from "./owner-ingress.ts";
import { requestProcessing, startProcessingAtReceipt } from "./processing-jobs.ts";
import { indexArchiveSourceAgain } from "./reconcile.ts";

export const RECEIPT_RUNNER = {
  /** Objects that share the mail, so a burst does not queue on one thread. */
  objects: 4,
  /** How long the email handler waits for an object to take a mail. */
  acceptMs: 3_000,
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

/** Stores nothing itself: the job row it writes first is what outlives it. */
export class ReceiptRunner extends DurableObject<Env> {
  /**
   * Answers once the mail has its job row, and goes on in the object's own lifetime: the
   * scheduled repair requests the Workflow of a job whose object stopped. Without the row
   * only the R2 sweep would find the mail, so it rejects then and the email handler
   * requests the Workflow itself.
   */
  async accept(mail: StoredMail): Promise<void> {
    const started = startProcessingAtReceipt(this.env.MAIL_CATALOG, mail.rawKey);
    this.ctx.waitUntil(
      runReceipt(
        this.env,
        mail,
        started.catch(() => null),
      ),
    );
    try {
      await started;
    } catch {
      throw new Error("Receipt not recorded");
    }
  }
}

function deadline<T>(ms: number, operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Receipt deadline")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Hands a stored mail to an object near the catalog. Rejects when it is not known to
 * have been taken; it may still run then. */
export async function handOffReceipt(env: Env, mail: StoredMail): Promise<void> {
  // A binding to this Worker's own class has no type of its own in the generated Env.
  const runners = env.RECEIPT_RUNNER as DurableObjectNamespace<ReceiptRunner>;
  const name = `receipt-${Number.parseInt(mail.ingestId.slice(0, 2), 16) % RECEIPT_RUNNER.objects}`;
  // The hint counts only when the object is first made.
  const runner = runners.getByName(name, { locationHint: "apac-ne" });
  await deadline(RECEIPT_RUNNER.acceptMs, Promise.resolve(runner.accept(mail)));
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
 * Workflow. It never rejects, and logs fixed states and milliseconds since receipt only:
 * an error can carry mail content or SQL parameters.
 */
export async function runReceipt(
  env: Env,
  mail: StoredMail,
  started: Promise<string | null>,
): Promise<void> {
  const { rawKey, ingestId } = mail;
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
    .catch(() => {
      console.error(JSON.stringify({ event: "processing_dispatch", status: "deferred", ingestId }));
    });
  const offered = (async () => {
    // An offer of a mail that another pass routes could reopen its outcome.
    if ((await started) === null) return;
    // The owner's answer is the outcome the list shows.
    if (await offerOwner(env, mail, catalogued)) shown();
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
      { recordBlocked: false },
    );
    if (extraction.status !== "complete") return "not_extracted";
    mark("extractedMs");
    if (!(await catalogued)) return "not_catalogued";
    shown();
    // Both must have ended well: a push without the code would spend the mail's only one.
    await Promise.all([buildMailPreview(env, rawKey), buildMailSignInLink(env, rawKey)]);
    mark("readMs");
    shown();
    // An owner that has not answered holds the push; the Workflow then waits for it.
    await offered;
    const { status } = await pushMail(env, rawKey, { final: false });
    mark("pushedMs");
    return status;
  };
  const status = await headStart().catch((): HeadStart => "deferred");
  await Promise.all([requested, offered]);
  await Promise.all(notices);
  const line = JSON.stringify({ event: "receipt_runner", ingestId, status, ...times });
  if (["not_started", "not_catalogued", "deferred"].includes(status)) console.error(line);
  else console.log(line);
}

/** Whether the mail is in the catalog, within the bound. No try starts after it; one under
 * way may still commit, which the Workflow's own tries allow for. */
async function catalogue(env: Env, rawKey: string): Promise<boolean> {
  const { prepareMs, catalogTries } = INGRESS_OWNER_LIMITS;
  try {
    await deadline(
      prepareMs,
      indexArchiveSourceAgain(env.MAIL_ARCHIVE, env.MAIL_CATALOG, rawKey, {
        tries: catalogTries,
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
  catalogued: Promise<boolean>,
): Promise<boolean> {
  const { rawKey, ingestId, receivedAt, rawSha256 } = mail;
  const received = Date.parse(receivedAt);
  try {
    const prepared = await deadline(
      INGRESS_OWNER_LIMITS.prepareMs,
      prepareOwnerOffer(env, mail.bytes),
    );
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
  } catch {
    console.error(JSON.stringify({ event: "owner_ingress", status: "deferred", ingestId }));
    return false;
  }
}
