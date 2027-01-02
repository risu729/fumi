// Copies of one message, as routing sees them: a mail sent to two of the owner's
// addresses is captured twice, and only one of the copies may notify
// (docs/routing-dispatch.md, "Copies of one message").
import { safeErrorSummary } from "../shared/error-summary.ts";
import { CURRENT_IDENTITY_SQL, indexMailIdentity } from "../catalog/mail-identity.ts";
import { AuthDomainUnavailableError, routingSignals } from "./routing-auth.ts";
import { TAYORI_WEBHOOK_PLUGIN } from "./builtin-plugins.ts";
import { EXTRACTION_FAILED_EVIDENCE, FAILED_MANIFEST } from "./routing-outcome.ts";

export interface RoutingCopyEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_CATALOG: D1Database;
}

/** Live mail `c` of the same message as mail `i`: a shared Message-ID, From and DKIM body
 * hash. All three are only claims until both copies' From domain is authenticated, which
 * `SAME_SENDER_SQL` checks. */
const copySql = (
  rawKey: string,
) => `mail_identity i JOIN mail_identity c ON c.group_id=i.group_id AND c.raw_key!=i.raw_key
    JOIN archive_sources cs ON cs.raw_key=c.raw_key
  WHERE i.raw_key=${rawKey} AND ${CURRENT_IDENTITY_SQL} AND c.identity_version=i.identity_version
    AND i.group_rule='message_id_dkim' AND c.group_rule='message_id_dkim'
    AND cs.raw_state='present' AND cs.source_kind='email_routing' AND cs.notify_events=1`;
const SAME_SENDER_SQL = `EXISTS(SELECT 1 FROM routing_auth_domains ia JOIN routing_auth_domains ca
    ON ca.auth_domain=ia.auth_domain
  WHERE ia.raw_key=i.raw_key AND ca.raw_key=c.raw_key AND ia.auth_domain!='')`;
/** An offer `o` of a copy to an owner, and the delivery `d` of its notification. A failure
 * notification (ADR 0007) says nothing about the message itself, so it does not count. */
const OFFER_SQL = `o.lane!='action' AND o.manifest_key!='${FAILED_MANIFEST}'`;
const NOTIFICATION_SQL = `d.plugin_id='${TAYORI_WEBHOOK_PLUGIN}'
    AND json_extract(d.result_json,'$.evidenceCode')!='${EXTRACTION_FAILED_EVIDENCE}'`;
/** An offer or a notification that settles the message: an owner handled the copy, or its
 * notification was accepted. */
const SETTLED_SQL = {
  owner: `${OFFER_SQL} AND o.state='handled'`,
  notification: `${NOTIFICATION_SQL} AND d.state='handled'`,
} as const;
/** One whose answer is still open: any that will be asked for again while this mail may wait
 * (`waiting`), and else only one that is being sent right now. Takes the time when it may not
 * wait. */
const openSql = (waiting: boolean) => ({
  owner: `${OFFER_SQL} AND (o.state='sending'${
    waiting
      ? ` OR (o.attempts>0 AND o.state IN ('retry','uncertain')
        AND COALESCE(o.failure_code,'')!='reconciliation_exhausted')`
      : ""
  })`,
  notification: `${NOTIFICATION_SQL} AND d.state='pending' AND d.attempts>0${
    waiting ? "" : " AND d.failure_code IS NULL AND d.next_attempt_at>?"
  }`,
});

/** The condition that a copy of a mail settled the message or may be about to. `rawKey` is
 * the expression of the mail's key. What adds a notification and what sends it both check
 * this, so of two copies routed at the same time only one is notified. */
export function copyRoutedSql(
  rawKey: string,
  waiting: boolean,
  now: number,
): { sql: string; binds: number[] } {
  const open = openSql(waiting);
  return {
    sql: `EXISTS(SELECT 1 FROM ${copySql(rawKey)} AND ${SAME_SENDER_SQL}
      AND (EXISTS(SELECT 1 FROM routing_dispatch_outbox o WHERE o.raw_key=c.raw_key
          AND ((${SETTLED_SQL.owner}) OR (${open.owner})))
        OR EXISTS(SELECT 1 FROM plugin_deliveries d WHERE d.raw_key=c.raw_key
          AND ((${SETTLED_SQL.notification}) OR (${open.notification})))))`,
    binds: waiting ? [] : [now],
  };
}

/** The condition that an owner handled a copy of the mail, or that a copy was notified. */
export const copySettledSql = (rawKey: string, by: keyof typeof SETTLED_SQL) =>
  `EXISTS(SELECT 1 FROM ${copySql(rawKey)} AND ${SAME_SENDER_SQL} AND EXISTS(SELECT 1 FROM ${
    by === "owner" ? "routing_dispatch_outbox o WHERE o" : "plugin_deliveries d WHERE d"
  }.raw_key=c.raw_key AND ${SETTLED_SQL[by]}))`;

export type RoutedCopy =
  /** An owner handled a copy; `lane` is `owner:<pluginId>`. */
  | { status: "handled"; lane: string }
  /** A copy's notification was accepted. */
  | { status: "notified" }
  /** A copy's offer has no answer yet. */
  | { status: "open" };

interface CopyOffer {
  raw_key: string;
  raw_sha256: string;
  /** The owner lane that the copy's offer has; null for its notification. */
  lane: string | null;
  settled: number;
  /** The copy's stored authenticated From domain, or null when it was never read. */
  sender: string | null;
}

/**
 * What became of the other copies of this mail, or null when nothing did and it notifies
 * like any mail. It first records what the sending claim compares, this mail's identity and
 * authenticated sender: the receipt workflow may not have reached the identity yet. When
 * either cannot be read there is no evidence of a copy, so the mail notifies.
 */
export async function routedCopy(
  env: RoutingCopyEnvironment,
  mail: { rawKey: string; rawSha256: string },
  waiting: boolean,
  now: number,
): Promise<RoutedCopy | null> {
  const db = env.MAIL_CATALOG.withSession("first-primary");
  const open = openSql(waiting);
  const columns = `c.raw_key,cs.raw_sha256,cs.received_at,
        (SELECT a.auth_domain FROM routing_auth_domains a WHERE a.raw_key=c.raw_key) AS sender`;
  const copies = `${copySql("?1")} AND NOT EXISTS(SELECT 1 FROM routing_auth_domains ia
          JOIN routing_auth_domains ca ON ca.auth_domain!=ia.auth_domain
          WHERE ia.raw_key=i.raw_key AND ca.raw_key=c.raw_key)`;
  const offers = () =>
    db
      .prepare(`SELECT * FROM (
        SELECT ${columns},o.lane AS lane,o.state='handled' AS settled
          FROM routing_dispatch_outbox o JOIN ${copies} AND o.raw_key=c.raw_key
          AND ((${SETTLED_SQL.owner}) OR (${open.owner}))
        UNION ALL
        SELECT ${columns},NULL AS lane,d.state='handled' AS settled
          FROM plugin_deliveries d JOIN ${copies} AND d.raw_key=c.raw_key
          AND ((${SETTLED_SQL.notification}) OR (${open.notification})))
      ORDER BY settled DESC,lane IS NULL,received_at,raw_key,lane LIMIT 20`)
      .bind(mail.rawKey, ...(waiting ? [] : [now]));
  // One round trip for most mail, which has an identity and a sender by now.
  const [known, found] = await db.batch<Record<string, unknown>>([
    db
      .prepare(`SELECT EXISTS(SELECT 1 FROM mail_identity i WHERE i.raw_key=?1 AND ${CURRENT_IDENTITY_SQL}) AS indexed,
      (SELECT auth_domain FROM routing_auth_domains WHERE raw_key=?1 AND raw_sha256=?2) AS sender`)
      .bind(mail.rawKey, mail.rawSha256),
    offers(),
  ]);
  const own = known?.results[0] as { indexed: number; sender: string | null } | undefined;
  const sender = own?.sender ?? (await authDomain(env, mail.rawKey, mail.rawSha256, now));
  if (!sender) return null;
  let results = (found?.results ?? []) as unknown as CopyOffer[];
  if (!own?.indexed) {
    try {
      await indexMailIdentity(env, mail.rawKey);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "routing_copies",
          status: "identity_unavailable",
          ingestId: mail.rawKey.split("/")[2] ?? "",
          ...safeErrorSummary(error),
        }),
      );
      return null;
    }
    ({ results } = await offers().all<CopyOffer>());
  }
  for (const row of results) {
    const copySender =
      row.sender ??
      // oxlint-disable-next-line no-await-in-loop -- Only for a copy whose sender no pass read; the first settled copy ends the search.
      (await authDomain(env, row.raw_key, row.raw_sha256, now));
    if (copySender !== sender) continue;
    if (!row.settled) return { status: "open" };
    return row.lane === null ? { status: "notified" } : { status: "handled", lane: row.lane };
  }
  return null;
}

/** The From domain the mail's original authenticates, `""` for none, null when the
 * original cannot be read. */
async function authDomain(
  env: RoutingCopyEnvironment,
  rawKey: string,
  rawSha256: string,
  now: number,
): Promise<string | null> {
  try {
    return (await routingSignals(env, rawKey, rawSha256, now)).authDomain;
  } catch (error) {
    if (error instanceof AuthDomainUnavailableError) return null;
    throw error;
  }
}
