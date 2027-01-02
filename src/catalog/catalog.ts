import type { GmailProvenance } from "./gmail-provenance.ts";
import type { PstProvenance } from "./pst-provenance.ts";

export type IssueCode =
  | "invalid_key"
  | "invalid_raw_metadata"
  | "unsupported_receipt"
  | "receipt_too_large"
  | "invalid_receipt"
  | "missing_receipt"
  | "missing_raw"
  | "missing_both"
  | "evidence_mismatch"
  | "receipt_conflict"
  | "identity_conflict";

/** The one row of `archive_scan`. */
export interface ScanCheckpoint {
  /** The last key that a full audit has passed, or null while none runs
   * (src/catalog/archive-audit.ts). */
  cursor: string | null;
  /** Rises with every commit, and orders the observations of one source. */
  revision: number;
  /** Full audits that have ended. */
  pass: number;
}

export interface SourceObservation {
  ingestId: string;
  gmail?: GmailProvenance;
  /** An original converted from an Outlook PST export (ADR 0006). */
  pst?: PstProvenance;
  sourceKind?: "gmail" | "mailbox_export";
  sourceNamespace?: string;
  rawKey: string;
  receiptKey: string;
  receivedAt: string | null;
  snapshot: string | null;
  forward: "forwarded" | "failed" | "skipped" | null;
  rawState: "present" | "missing" | "invalid";
  receiptState: "valid" | "missing" | "invalid";
  rawSize: number | null;
  rawSha256: string | null;
  notifyEvents?: boolean;
}

export interface CatalogIssue {
  key: string;
  code: IssueCode;
}

export interface SourceCommit {
  committed: boolean;
  indexed: number;
  issues: number;
}

export async function readCheckpoint(db: D1DatabaseSession): Promise<ScanCheckpoint> {
  const checkpoint = await db
    .prepare("SELECT cursor, revision, pass FROM archive_scan WHERE id = 1")
    .first<ScanCheckpoint>();
  if (!checkpoint) throw new Error("Catalog migration is required");
  return checkpoint;
}

/**
 * Commits what R2 holds of one source, with its issues and its importer's row, or nothing: a
 * newer observation of the same source since `checkpoint` was read refuses them all, and so
 * does an attempt (`instanceId`) that is no longer the running one. Other sources commit
 * meanwhile. It never moves the place of the full audit.
 */
export async function commitSource(
  db: D1DatabaseSession,
  checkpoint: ScanCheckpoint,
  observation: SourceObservation,
  issues: CatalogIssue[],
  instanceId?: string,
): Promise<SourceCommit> {
  const { ingestId, rawKey, receiptKey, snapshot, gmail, pst } = observation;
  const attemptFence =
    instanceId === undefined
      ? ""
      : " AND EXISTS (SELECT 1 FROM processing_jobs WHERE instance_id = ? AND state = 'running')";
  // Every committed observation is stamped with the scan revision BEFORE its
  // atomic increment. Thus committed source revisions are strictly below the
  // current scan revision. A source at the current revision is our own upsert
  // inside this batch, not a competing commit; it must keep later Gmail/event
  // statements eligible. Same-key observations since our read are rejected.
  const fence = `EXISTS (SELECT 1 FROM archive_scan c WHERE c.id = 1 AND c.revision >= ?
        AND NOT EXISTS (SELECT 1 FROM archive_sources s WHERE s.raw_key = ?
          AND s.observed_revision >= ? AND s.observed_revision != c.revision))${attemptFence}`;
  const fenceArgs: (string | number)[] = [checkpoint.revision, rawKey, checkpoint.revision];
  if (instanceId !== undefined) fenceArgs.push(instanceId);
  const statements: D1PreparedStatement[] = [];
  const kind = gmail
    ? "gmail"
    : pst
      ? "mailbox_export"
      : (observation.sourceKind ?? "email_routing");
  const namespace =
    gmail?.accountNamespace ?? pst?.accountNamespace ?? observation.sourceNamespace ?? "ingress-v1";
  statements.push(
    db
      .prepare(
        `INSERT INTO archive_issues (object_key, code, first_pass, last_pass)
           SELECT ?, 'identity_conflict', ?, ? WHERE ${fence}
             AND EXISTS (SELECT 1 FROM archive_sources WHERE source_kind = ?
               AND source_namespace = ? AND external_id = ? AND raw_key != ?)
           ON CONFLICT (object_key, code) DO UPDATE SET last_pass = excluded.last_pass`,
      )
      .bind(
        rawKey,
        checkpoint.pass,
        checkpoint.pass,
        ...fenceArgs,
        kind,
        namespace,
        ingestId,
        rawKey,
      ),
    db
      .prepare(
        `INSERT INTO archive_issues (object_key, code, first_pass, last_pass)
           SELECT ?, 'receipt_conflict', ?, ? WHERE ${fence} AND ? IS NOT NULL
             AND EXISTS (SELECT 1 FROM archive_sources WHERE source_kind = ?
               AND source_namespace = ? AND external_id = ?
               AND receipt_snapshot IS NOT NULL AND receipt_snapshot != ?)
           ON CONFLICT (object_key, code) DO UPDATE SET last_pass = excluded.last_pass`,
      )
      .bind(
        receiptKey,
        checkpoint.pass,
        checkpoint.pass,
        ...fenceArgs,
        snapshot,
        kind,
        namespace,
        ingestId,
        snapshot,
      ),
    db
      .prepare(
        `INSERT INTO archive_sources (
             source_kind, source_namespace, external_id, raw_key, receipt_key,
             received_at, receipt_snapshot, forward_status, raw_state,
             receipt_state, raw_size, raw_sha256, observed_pass, observed_revision, notify_events
           ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT revision FROM archive_scan WHERE id = 1), ?
             WHERE ${fence}
           ON CONFLICT (source_kind, source_namespace, external_id) DO UPDATE SET
             received_at = CASE WHEN archive_sources.receipt_snapshot IS NULL
               THEN COALESCE(excluded.received_at, archive_sources.received_at)
               ELSE archive_sources.received_at END,
             receipt_snapshot = COALESCE(archive_sources.receipt_snapshot, excluded.receipt_snapshot),
             forward_status = COALESCE(archive_sources.forward_status, excluded.forward_status),
             raw_state = excluded.raw_state,
             receipt_state = excluded.receipt_state,
             raw_size = excluded.raw_size,
             raw_sha256 = excluded.raw_sha256,
             notify_events = MAX(archive_sources.notify_events,
               CASE WHEN archive_sources.receipt_snapshot IS NULL
                 OR excluded.receipt_snapshot IS NULL
                 OR archive_sources.receipt_snapshot = excluded.receipt_snapshot
               THEN excluded.notify_events ELSE 0 END),
             observed_pass = excluded.observed_pass,
             observed_revision = excluded.observed_revision
           WHERE archive_sources.raw_key = excluded.raw_key`,
      )
      .bind(
        kind,
        namespace,
        ingestId,
        rawKey,
        receiptKey,
        observation.receivedAt,
        snapshot,
        observation.forward,
        observation.rawState,
        observation.receiptState,
        observation.rawSize,
        observation.rawSha256,
        checkpoint.pass,
        observation.notifyEvents ? 1 : 0,
        ...fenceArgs,
      ),
  );
  if (gmail) {
    statements.push(
      db
        .prepare(`INSERT INTO gmail_messages
        (raw_key,account_namespace,message_id,thread_id,internal_date,label_ids_json,imported_at)
        SELECT ?,?,?,?,?,?,? WHERE ${fence}
        AND EXISTS (SELECT 1 FROM archive_sources WHERE raw_key=? AND source_kind='gmail'
          AND source_namespace=? AND external_id=?)
        ON CONFLICT(raw_key) DO NOTHING`)
        .bind(
          rawKey,
          namespace,
          gmail.messageId,
          gmail.threadId,
          gmail.internalDate,
          JSON.stringify(gmail.labelIds),
          gmail.importedAt,
          ...fenceArgs,
          rawKey,
          namespace,
          ingestId,
        ),
    );
    if (gmail.takeout)
      statements.push(
        db
          .prepare(`INSERT INTO gmail_takeout_labels(raw_key,account_namespace,message_id,labels,run_id,entry_offset)
        SELECT ?,?,?,?,?,? WHERE ${fence}
        AND EXISTS (SELECT 1 FROM gmail_messages WHERE raw_key=? AND account_namespace=? AND message_id=?)
        ON CONFLICT(raw_key) DO NOTHING`)
          .bind(
            rawKey,
            namespace,
            gmail.messageId,
            gmail.takeout.labels,
            gmail.takeout.runId,
            gmail.takeout.entryOffset,
            ...fenceArgs,
            rawKey,
            namespace,
            gmail.messageId,
          ),
      );
  }
  if (pst)
    // Another raw key for the same mailbox and node ID never replaces the first.
    statements.push(
      db
        .prepare(`INSERT INTO pst_messages(raw_key,account_namespace,pst_node_id,folder_json,item_kind,
        headers,delivered_at,export_sha256,run_id,manifest_line,imported_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE ${fence}
        AND EXISTS (SELECT 1 FROM archive_sources WHERE raw_key=? AND source_kind='mailbox_export'
          AND source_namespace=? AND external_id=?)
        ON CONFLICT DO NOTHING`)
        .bind(
          rawKey,
          namespace,
          pst.pstNodeId,
          JSON.stringify(pst.folder),
          pst.itemKind,
          pst.headers,
          pst.deliveredAt,
          pst.exportSha256,
          pst.runId,
          pst.manifestLine,
          pst.importedAt,
          ...fenceArgs,
          rawKey,
          namespace,
          ingestId,
        ),
    );
  const firstIssue = statements.length;
  for (const issue of issues) {
    statements.push(
      db
        .prepare(
          `INSERT INTO archive_issues (object_key, code, first_pass, last_pass)
           SELECT ?, ?, ?, ? WHERE ${fence}
           ON CONFLICT (object_key, code) DO UPDATE SET last_pass = excluded.last_pass`,
        )
        .bind(issue.key, issue.code, checkpoint.pass, checkpoint.pass, ...fenceArgs),
    );
  }
  statements.push(
    db
      .prepare(`UPDATE archive_scan SET revision = revision + 1 WHERE id = 1 AND ${fence}`)
      .bind(...fenceArgs),
  );
  const results = await db.batch(statements);
  const committed = (results.at(-1)?.meta.changes ?? 0) > 0;
  // The first two statements record the conflicts, and the third writes the source.
  const recorded = [...results.slice(0, 2), ...results.slice(firstIssue, -1)];
  return {
    committed,
    indexed: committed && results[2]?.meta.changes ? 1 : 0,
    issues: committed ? recorded.reduce((total, result) => total + result.meta.changes, 0) : 0,
  };
}
