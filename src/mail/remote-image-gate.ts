// Whether a mail may load its remote images by itself (ADR 0019 decision 5, ADR 0021
// decision 6). A mail treated as spam may not: it is not fetched at receipt, its frame
// names no remote image and the image route refuses its images, until the owner presses
// "Show images" on its page (owner, 2026-12-12 04:51 UTC). Every place that decides this
// asks here.
//
// A live mail that routing handles answers from its routing job for the current bytes
// (`routing_dispatch_jobs.spam`, migration 0054): no for spam, and no while routing has
// not decided, since the decision may be spam; yes once a decision is stored without the
// flag (0, or NULL on a decision made before the flag). It is one indexed read.
import { MAIL_SOURCE_SQL, type MailReadEnvironment } from "../shared/mail-record.ts";

/** A job for the current bytes of the archive source `s` that decided without the spam
 * flag. Bound values: none. */
const decidedNotSpam = (also = "") => `EXISTS(SELECT 1 FROM routing_dispatch_jobs j
    WHERE j.raw_key=s.raw_key AND j.source_sha256=s.raw_sha256
    AND (j.spam=0 OR (j.spam IS NULL AND (j.state IN ('complete','ignored','dead')
      OR j.outcome IN ('notify','leave','ignore'))))${also})`;

/** One mail by its ID, answering `condition` over its source `s`; false for an ID that
 * is not exactly one catalogued source, which no reader serves either. */
async function answer(env: MailReadEnvironment, mailId: string, condition: string) {
  if (!/^mail_[a-zA-Z0-9-]{1,128}$/.test(mailId)) return false;
  const rows = (
    await env.MAIL_CATALOG.prepare(
      `SELECT ${condition} AS answer FROM archive_sources s WHERE s.external_id=? AND ${MAIL_SOURCE_SQL} LIMIT 2`,
    )
      .bind(mailId.slice(5))
      .all<{ answer: number }>()
  ).results;
  return rows.length === 1 && rows[0]!.answer === 1;
}

/**
 * True when the mail's remote images load at opening without the owner asking. Mail
 * routing never sees loads as before the flag: imported mail, and a live capture that
 * does not notify (`notify_events=0`: captures from before routing, and ones whose
 * receipt is not confirmed yet).
 */
export async function mayLoadRemoteImages(
  env: MailReadEnvironment,
  mailId: string,
): Promise<boolean> {
  return answer(
    env,
    mailId,
    `(NOT (s.source_kind='email_routing' AND s.notify_events=1) OR ${decidedNotSpam()})`,
  );
}

/**
 * True when the enrichment Workflow may fetch what the mail names before anyone opens it:
 * its remote images (ADR 0019 decision 2) and the files it links to (ADR 0023). Stricter
 * than opening: only a live mail that routing decided without the spam flag, since fetching
 * spam's images would tell its sender the address is live (owner, 2026-12-12 04:51 UTC: "DO
 * NOT open images for them"), and not one that routing chose to ignore, which is rarely
 * opened (#783), also when an `ignore` rule pushes it. The step runs after routing; a mail
 * routing has not decided by then is not fetched at receipt.
 */
export async function mayFetchAtReceipt(
  env: MailReadEnvironment,
  mailId: string,
): Promise<boolean> {
  return answer(
    env,
    mailId,
    `(s.source_kind='email_routing' AND s.notify_events=1 AND ${decidedNotSpam(" AND j.outcome IS NOT 'ignore'")})`,
  );
}
