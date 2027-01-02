// Remote images of a live mail fetched at receipt and kept in R2 (ADR 0019 decisions
// 2-4), so opening the mail asks no sender. Two Workflow steps use this: `plan` cleans
// the mail and lists the image keys still to fetch, and `fetch` fetches one batch of them.
// Each image gets one D1 row in `mail_remote_images`, so a retried step skips what it did,
// and the image route (src/web/web-app.ts) serves the stored bytes or, when the fetch at
// receipt failed, does not ask the sender at opening either. An image whose sender
// refused fumi (403) may be loaded by the frame itself (`refusedImages`).
//
// Only a live mail received moments ago is fetched: a retry, repair or re-extraction of
// an older mail, or an import, never "opens" it again. A mail that may not load remote
// images by itself (spam), or that routing ignored, is never fetched
// (src/mail/remote-image-gate.ts).
//
// R2 deletes a stored image after 180 days, by a lifecycle rule in risu729/infra. Its row
// stays, and an opening asks the sender again (owner, 2027-01-02 10:17 UTC).
import { apiOrigin, type AuthEnvironment } from "../shared/auth.ts";
import { cleanMailHtml } from "../mail/mail-html.ts";
import { directImage, fetchRemoteImage, type MailImageOptions } from "../mail/mail-image.ts";
import { MAIL_PAGE_LIMITS } from "../mail/mail-resources.ts";
import { CURRENT_EXTRACTION_SQL, type MailReadEnvironment } from "../shared/mail-record.ts";
import { objectPrefix } from "../shared/object-prefix.ts";
import { mayFetchAtReceipt } from "../mail/remote-image-gate.ts";

export const IMAGE_PREFETCH_LIMITS = {
  /** Fetched only this soon after receipt; later runs of the Workflow fetch nothing.
   * Choice: ADR 0019 wants it soon after receipt, as a later fetch tells the sender of a later
   * visit. Half an hour outlasts a short outage. */
  maxAgeMs: 30 * 60_000,
  /** Image keys per `fetch` step.
   * From: at `MAIL_IMAGE_LIMITS.timeoutMs` (10 s) each and `concurrency` at a time, 20 s at
   * most of the step's minute. */
  batch: 8,
  /** Platform: at most six connections of a Worker wait for an answer at once, and storing
   * needs one too. */
  concurrency: 4,
  /** Stored bytes per mail; images past this are recorded as `mail_cap`.
   * Measured 2027-01-02: 7.1 MB at most in 725 mails. */
  mailBytes: 16 * 1024 * 1024,
} as const;

export type ImagePrefetchEnvironment = MailReadEnvironment & Pick<AuthEnvironment, "API_ORIGIN">;

/** Where an image fetched at receipt is stored: under the mail's original. */
export function storedImageKey(rawKey: string, imageKey: string): string {
  return `mail-images/${rawKey}/${imageKey}`;
}

interface Source {
  external_id: string;
  received_at: string | null;
  body_html_key: string | null;
}

async function liveSource(env: MailReadEnvironment, rawKey: string): Promise<Source | null> {
  return env.MAIL_CATALOG.prepare(`SELECT s.external_id,s.received_at,e.body_html_key
      FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
      WHERE s.raw_key=? AND s.source_kind='email_routing' AND e.extractor_version='mime-v1'
        AND e.status='complete' AND ${CURRENT_EXTRACTION_SQL} AND e.raw_sha256=s.raw_sha256`)
    .bind(rawKey)
    .first<Source>();
}

/** The cleaned mail's remote images, address by key, as the frame names them. */
async function cleanedImages(
  env: ImagePrefetchEnvironment,
  source: Source,
): Promise<Map<string, string> | null> {
  if (!source.body_html_key) return null;
  const html = await objectPrefix(
    env.MAIL_ARCHIVE,
    source.body_html_key,
    MAIL_PAGE_LIMITS.frameBytes,
  );
  if (html === null) throw new Error("The HTML part is missing");
  try {
    return (
      await cleanMailHtml(html.text, new URL(apiOrigin(env)).host, `mail_${source.external_id}`)
    ).images;
  } catch {
    // The frame shows this mail as text: it names no image.
    return null;
  }
}

/** Why a mail is not fetched now: received too long ago, or it may not load by itself. */
async function receiptRefusal(
  env: MailReadEnvironment,
  source: Source,
  now: number,
): Promise<"late" | "held" | null> {
  const received = Date.parse(source.received_at ?? "");
  if (!Number.isFinite(received) || now - received > IMAGE_PREFETCH_LIMITS.maxAgeMs) return "late";
  return (await mayFetchAtReceipt(env, `mail_${source.external_id}`)) ? null : "held";
}

async function recordedKeys(env: MailReadEnvironment, rawKey: string): Promise<Set<string>> {
  const rows = await env.MAIL_CATALOG.prepare(
    "SELECT image_key FROM mail_remote_images WHERE raw_key=?",
  )
    .bind(rawKey)
    .all<{ image_key: string }>();
  return new Set(rows.results.map((row) => row.image_key));
}

/**
 * The image keys of a live mail still to fetch, in the order the frame names them, or a
 * status saying why none are: `skipped` (not a current live mail), `late` (received too
 * long ago), `held` (may not load by itself), `none` (names no remote image).
 */
export async function planImagePrefetch(
  env: ImagePrefetchEnvironment,
  rawKey: string,
  now = Date.now(),
): Promise<{ status: string; keys: string[] }> {
  const source = await liveSource(env, rawKey);
  if (!source) return { status: "skipped", keys: [] };
  const refusal = await receiptRefusal(env, source, now);
  if (refusal) return { status: refusal, keys: [] };
  const images = await cleanedImages(env, source);
  if (!images || images.size === 0) return { status: "none", keys: [] };
  const recorded = await recordedKeys(env, rawKey);
  return { status: "planned", keys: [...images.keys()].filter((key) => !recorded.has(key)) };
}

/**
 * Fetch one batch of a mail's planned image keys, store each image in R2 and record every
 * outcome. Keys already recorded, and keys the mail no longer names, are skipped. Returns
 * counts only: a Workflow step's result is kept, and addresses must not be.
 */
export async function prefetchImages(
  env: ImagePrefetchEnvironment,
  rawKey: string,
  keys: readonly string[],
  options: MailImageOptions & { now?: () => number } = {},
): Promise<{ stored: number; failed: number; skipped: number }> {
  const now = options.now ?? Date.now;
  const counts = { stored: 0, failed: 0, skipped: 0 };
  const source = await liveSource(env, rawKey);
  // Checked again for each batch: a resumed or retried instance may run past the window.
  if (!source || (await receiptRefusal(env, source, now())))
    return { ...counts, skipped: keys.length };
  const images = await cleanedImages(env, source);
  if (!images) return { ...counts, skipped: keys.length };
  const recorded = await recordedKeys(env, rawKey);
  const total = await env.MAIL_CATALOG.prepare(
    "SELECT COALESCE(SUM(size),0) AS bytes FROM mail_remote_images WHERE raw_key=? AND outcome='stored'",
  )
    .bind(rawKey)
    .first<{ bytes: number }>();
  let bytes = total?.bytes ?? 0;
  const pending = keys.filter((key) => {
    const fresh = !recorded.has(key) && images.has(key);
    if (!fresh) counts.skipped++;
    return fresh;
  });
  const record = (key: string, outcome: string, type: string | null, size: number | null) =>
    env.MAIL_CATALOG.prepare(
      // Stored bytes win over a refusal that an opening recorded meanwhile.
      `INSERT INTO mail_remote_images(raw_key,image_key,outcome,type,size,fetched_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT DO UPDATE SET outcome=excluded.outcome,type=excluded.type,size=excluded.size,
          fetched_at=excluded.fetched_at WHERE excluded.outcome='stored'`,
    )
      .bind(rawKey, key, outcome, type, size, now())
      .run();
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const key = pending[next++]!;
      // oxlint-disable-next-line no-await-in-loop -- A few workers share one queue.
      const image = await fetchRemoteImage(images.get(key)!, options);
      if (!image.ok) {
        counts.failed++;
        // oxlint-disable-next-line no-await-in-loop -- Recorded before the next fetch.
        await record(key, image.outcome, null, null);
        continue;
      }
      if (bytes + image.bytes.byteLength > IMAGE_PREFETCH_LIMITS.mailBytes) {
        counts.failed++;
        // oxlint-disable-next-line no-await-in-loop -- Recorded before the next fetch.
        await record(key, "mail_cap", null, null);
        continue;
      }
      bytes += image.bytes.byteLength;
      // oxlint-disable-next-line no-await-in-loop -- Stored before it is recorded.
      await env.MAIL_ARCHIVE.put(storedImageKey(rawKey, key), image.bytes, {
        httpMetadata: { contentType: image.type },
      });
      // oxlint-disable-next-line no-await-in-loop -- Recorded before the next fetch.
      await record(key, "stored", image.type, image.bytes.byteLength);
      counts.stored++;
    }
  };
  await Promise.all(Array.from({ length: IMAGE_PREFETCH_LIMITS.concurrency }, worker));
  return counts;
}

/**
 * What the image route does for one key of a mail: serve the bytes stored at receipt,
 * refuse because the fetch at receipt failed (fetching now would report the opening), fetch
 * it now (nothing was fetched at receipt: imported, older, ignored, held then shown, or the
 * steps have not run yet). `expired` is fetched now too: it was stored, and R2 has deleted it
 * since, so its row is out of date (`recordRefusal`).
 */
export async function receiptImage(
  env: MailReadEnvironment,
  rawKey: string,
  imageKey: string,
): Promise<
  { kind: "stored"; bytes: Uint8Array } | { kind: "failed" } | { kind: "fetch" | "expired" }
> {
  const read = async () => {
    const object = await env.MAIL_ARCHIVE.get(storedImageKey(rawKey, imageKey));
    return object && { kind: "stored" as const, bytes: new Uint8Array(await object.arrayBuffer()) };
  };
  const stored = await read();
  if (stored) return stored;
  const row = await env.MAIL_CATALOG.prepare(
    "SELECT outcome FROM mail_remote_images WHERE raw_key=? AND image_key=?",
  )
    .bind(rawKey, imageKey)
    .first<{ outcome: string }>();
  if (!row) return { kind: "fetch" };
  if (row.outcome !== "stored") return { kind: "failed" };
  // Read again: the fetch at receipt may have stored it between the two reads.
  return (await read()) ?? { kind: "expired" };
}

/** The outcome of an image whose sender answered 403 to fumi. */
const REFUSED = "http_403";

/**
 * The image keys of a mail whose senders refused fumi (403), at receipt or at an earlier
 * opening: the frame may let the owner's browser ask for these (`directImage`).
 */
export async function refusedImages(
  env: Pick<MailReadEnvironment, "MAIL_CATALOG">,
  mailId: string,
): Promise<Set<string>> {
  if (!/^mail_[a-zA-Z0-9-]{1,128}$/.test(mailId)) return new Set();
  const rows = await env.MAIL_CATALOG.prepare(
    `SELECT i.image_key FROM archive_sources s JOIN mail_remote_images i ON i.raw_key=s.raw_key
      WHERE s.external_id=? AND i.outcome=?`,
  )
    .bind(mailId.slice(5), REFUSED)
    .all<{ image_key: string }>();
  return new Set(rows.results.map((row) => row.image_key));
}

/**
 * Record that a sender refused fumi an image at opening (a mail not fetched at receipt),
 * so the next opening lets the frame load it. Only for an image the frame may load: any
 * other failure may pass, so a later opening asks again. `expired`: the row still says that
 * the image is stored, but R2 has deleted it, so the refusal replaces the row.
 */
export async function recordRefusal(
  env: Pick<MailReadEnvironment, "MAIL_CATALOG">,
  rawKey: string,
  imageKey: string,
  address: string,
  outcome: string,
  expired = false,
): Promise<void> {
  if (outcome !== REFUSED || !directImage(address)) return;
  try {
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_remote_images(raw_key,image_key,outcome,fetched_at) VALUES(?,?,?,?)
        ON CONFLICT DO UPDATE SET outcome=excluded.outcome,type=NULL,size=NULL,
          fetched_at=excluded.fetched_at WHERE ? AND mail_remote_images.outcome='stored'`,
    )
      .bind(rawKey, imageKey, outcome, Date.now(), expired ? 1 : 0)
      .run();
  } catch {
    // The image is unavailable either way; the next opening tries again.
    console.error(JSON.stringify({ event: "web_mail_image_refusal_unrecorded" }));
  }
}
