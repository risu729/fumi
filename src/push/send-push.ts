/** A push for mail that was sent and could not be delivered, whoever sent it (ADR 0030). */
import { queueMailTask, type MailTaskEnvironment } from "../shared/mail-tasks.ts";
import {
  clip,
  PUSH_TEXT_LIMITS,
  readRecipients,
  subjectText,
  type MailPushEnvironment,
} from "./mail-text.ts";
import { pushToDevices, type PushNotification } from "./web-push.ts";

export const SEND_PUSH_LIMITS = {
  /** Sends handled by one pass; the next one, right after it, takes the rest.
   * Measured 2027-01-02: 3 of 468 sends have had a push. */
  page: 20,
  /** How long the push service keeps it.
   * Choice: a failure still matters the next morning. */
  ttlSeconds: 24 * 60 * 60,
  /** More failed recipients of the same send push again at most this often: a mail to many
   * can fail one recipient at a time.
   * Choice: for 50 recipients, the most of a send, a few pushes instead of 50. */
  againMs: 5 * 60 * 1000,
  /** No push starts later than this into a pass, which other work waits for.
   * From: `page` pushes of some 0.5 s take 10 s, and one that hangs takes 10 s more. */
  passMs: 60 * 1000,
} as const;

/** Why a scheduled send was held (src/outbound/outbound-schedule.ts). */
const HELD: Record<string, string> = {
  too_late: "Its time passed before fumi could send it.",
  permission_changed: "The permission to send changed.",
  reply_changed: "Its conversation changed meanwhile.",
  draft_changed: "Its draft changed meanwhile.",
  draft_deleted: "Its draft was deleted meanwhile.",
  content_unavailable: "What it sends could not be read.",
};

/** The same in words, for its owner. */
export const whyHeld = (code: string | null) => HELD[code ?? ""] ?? "It needs another look.";

interface Failure {
  operation_id: string;
  /** Null for a scheduled send that was held: nothing was sent. */
  state: string | null;
  /** The recipients that failed; 1 for a held one. */
  failed: number;
  address: string | null;
  subject: string | null;
  failure_code: string | null;
  /** 1 for a held one that was to go at once (src/outbound/outbound-schedule.ts). */
  undo: number;
}

// Both lists of states are those of the partial indexes in migration 0066.
const FAILURES = `
  SELECT o.operation_id,o.state,f.failed,f.address,o.subject,o.failure_code,0 AS undo
  FROM (SELECT operation_id,COUNT(*) AS failed,MIN(address) AS address FROM outbound_recipients
    WHERE state IN ('bounced','rejected','suppressed','failed') GROUP BY operation_id) f
  JOIN outbound_operations o ON o.operation_id=f.operation_id
  LEFT JOIN send_failure_pushes p ON p.operation_id=f.operation_id
  WHERE f.failed>coalesce(p.failed,0) AND coalesce(p.created_at,0)<=?
  UNION ALL
  SELECT q.operation_id,NULL,1,NULL,NULL,q.failure_code,q.undo FROM outbound_schedules q
  WHERE q.state='needs_review'
    AND NOT EXISTS (SELECT 1 FROM send_failure_pushes p WHERE p.operation_id=q.operation_id)
  LIMIT ?`;

function notification(failure: Failure): PushNotification {
  // A newer failure of the same send takes the place of the older one.
  const tag = `send:${failure.operation_id}`;
  // Its page, where it can be sent again (docs/web-client.md, "Sent").
  const path = `/sent/${encodeURIComponent(`sent_${failure.operation_id}`)}`;
  if (failure.state === null)
    return {
      title: failure.undo ? "Mail not sent" : "Scheduled mail not sent",
      body: whyHeld(failure.failure_code),
      path,
      tag,
    };
  const others = failure.failed - 1;
  const to = `${clip(failure.address ?? "", PUSH_TEXT_LIMITS.titleCharacters)}${others ? ` and ${others} more` : ""}`;
  const subject = clip(
    subjectText(failure.subject) || "(no subject)",
    PUSH_TEXT_LIMITS.subjectCharacters,
  );
  return {
    // Refused as it was handed over: it never left.
    title: failure.state === "rejected" ? "Mail not sent" : "Mail not delivered",
    body: `${to} · ${subject}`,
    path,
    tag,
  };
}

/**
 * Tells every device that may read the mailbox about each send that failed since the last
 * pass, whoever sent it (ADR 0008). Runs after each batch of delivery events, as a mail task
 * after a send was refused or held, and in the hourly sweep, which finds what those missed. What
 * it leaves for later becomes a task of its own.
 */
export async function pushFailedSends(
  env: MailPushEnvironment & MailTaskEnvironment,
  now: () => number = Date.now,
) {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const start = now();
  const { results } = await db
    .prepare(FAILURES)
    .bind(start - SEND_PUSH_LIMITS.againMs, SEND_PUSH_LIMITS.page)
    .all<Failure>();
  const totals = { failed: results.length, pushed: 0, accepted: 0 };
  let left = results.length === SEND_PUSH_LIMITS.page;
  for (const failure of results) {
    if (now() - start >= SEND_PUSH_LIMITS.passMs) {
      left = true;
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- A few sends at most, each claimed on its own.
    const sent = await pushFailure(env, db, failure, now());
    if (!sent) continue;
    totals.pushed += 1;
    totals.accepted += sent.accepted;
  }
  const held = left ? start : await heldBack(db);
  if (held !== null)
    await queueMailTask(env, { task: "push_failed_sends" }, left ? 0 : held - now());
  return totals;
}

/** When the next push may go about a send of which more recipients failed since its last one;
 * null when there is none. */
async function heldBack(db: D1DatabaseSession): Promise<number | null> {
  const last = await db
    .prepare(`SELECT MIN(p.created_at) AS at FROM (SELECT operation_id,COUNT(*) AS failed
      FROM outbound_recipients WHERE state IN ('bounced','rejected','suppressed','failed')
      GROUP BY operation_id) f
      JOIN send_failure_pushes p ON p.operation_id=f.operation_id WHERE f.failed>p.failed`)
    .first<number>("at");
  return last === null ? null : last + SEND_PUSH_LIMITS.againMs;
}

/** Null when another pass has pushed it. */
async function pushFailure(
  env: MailPushEnvironment,
  db: D1DatabaseSession,
  failure: Failure,
  now: number,
) {
  // The text names a recipient and the subject, so it goes to those who may read mail.
  // Read before the claim: a read that fails leaves the push to the next pass.
  const recipients = await readRecipients(env, db);
  // Claimed before sending: two passes at once, or one that stops halfway, push once.
  const claimed = await db
    .prepare(`INSERT INTO send_failure_pushes(operation_id,failed,created_at) VALUES(?,?,?)
      ON CONFLICT(operation_id) DO UPDATE SET failed=excluded.failed,created_at=excluded.created_at,
        devices=NULL,accepted=NULL
      WHERE excluded.failed>send_failure_pushes.failed`)
    .bind(failure.operation_id, failure.failed, now)
    .run();
  if (!claimed.meta.changes) return null;
  const pushes = await Promise.all(
    recipients.map(({ principal, devices }) =>
      pushToDevices(env, principal, devices, notification(failure), SEND_PUSH_LIMITS.ttlSeconds),
    ),
  );
  const sent = {
    devices: pushes.reduce((sum, one) => sum + one.devices, 0),
    accepted: pushes.reduce((sum, one) => sum + one.accepted, 0),
  };
  await db
    .prepare(
      "UPDATE send_failure_pushes SET devices=?,accepted=? WHERE operation_id=? AND failed=?",
    )
    .bind(sent.devices, sent.accepted, failure.operation_id, failure.failed)
    .run();
  return sent;
}
