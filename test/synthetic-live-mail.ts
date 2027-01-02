// Synthetic catalog rows of mail for tests of the web client's list: an original, its
// current MIME extraction and, when a preview is given, its preview row.
import { clearImageMaps } from "../src/mail/mail-image-map.ts";
import { smsPreviewStatement } from "../src/sms/sms-preview.ts";

export interface SyntheticMail {
  receivedAt?: string | null;
  sourceKind?: "email_routing" | "gmail";
  /** The extraction's metadata as stored; any JSON, because mail headers are untrusted. */
  metadata?: unknown;
  preview?: string | null;
  /** The verification code stored with the preview; `expiresAt` (epoch ms) is stored as
   * a stated lifetime, and without it the row is one built before expiry was read. */
  code?: { value: string; display: string; expiresAt?: number };
  /** The extraction the preview row was built from, when it is not the current one. */
  previewManifest?: string;
  /** The key of the original, when two sources share one ID. */
  rawKey?: string;
  /** The R2 keys of the stored text and HTML parts; the test puts the objects. */
  bodyTextKey?: string;
  bodyHtmlKey?: string;
  /** The extraction's attachment entries as stored. */
  attachments?: unknown[];
}

export async function insertMail(catalog: D1Database, id: string, mail: SyntheticMail = {}) {
  const rawKey = mail.rawKey ?? `ingest/2026-12-11/${id}/raw.eml`;
  const sha256 = "a".repeat(64);
  const manifest = `synthetic/manifest/${rawKey}`;
  await catalog.batch([
    catalog
      .prepare(
        `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
         VALUES(?,?,?,?,?,?,'present','missing',?,0,0)`,
      )
      .bind(
        mail.sourceKind ?? "email_routing",
        mail.sourceKind === "gmail" ? "gmail:synthetic" : "ingress-v1",
        id,
        rawKey,
        `${rawKey}.receipt`,
        mail.receivedAt === undefined ? "2026-12-11T03:00:00.000Z" : mail.receivedAt,
        sha256,
      ),
    catalog
      .prepare(
        `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at)
         VALUES(?,'mime-v1',?,1,?,'complete',?,?,?,'synthetic/body-json',?,?,?,0)`,
      )
      .bind(
        rawKey,
        sha256,
        id,
        JSON.stringify(
          mail.metadata === undefined
            ? { subject: `Subject ${id}`, from: { name: "", address: "sender@example.invalid" } }
            : mail.metadata,
        ),
        JSON.stringify(mail.attachments ?? []),
        mail.attachments?.length ?? 0,
        mail.bodyTextKey ?? null,
        mail.bodyHtmlKey ?? null,
        manifest,
      ),
    ...(mail.preview === undefined
      ? []
      : [
          catalog
            .prepare(
              "INSERT INTO mail_previews(raw_key,manifest_key,extractor_version,preview,code_value,code_display,code_expires_at,code_lifetime_stated,updated_at) VALUES(?,?,1,?,?,?,?,?,0)",
            )
            .bind(
              rawKey,
              mail.previewManifest ?? manifest,
              mail.preview,
              mail.code?.value ?? null,
              mail.code?.display ?? null,
              mail.code?.expiresAt ?? null,
              mail.code?.expiresAt === undefined ? null : 1,
            ),
        ]),
  ]);
  return rawKey;
}

/**
 * Many originals of one kind at once, each with its current extraction (the ID as its
 * subject), a preview row and a routing job whose notification was accepted.
 */
export async function insertManyMail(
  catalog: D1Database,
  kind: "email_routing" | "gmail",
  originals: { id: string; receivedAt: string | null }[],
) {
  const rows = JSON.stringify(originals);
  const sha256 = "a".repeat(64);
  await catalog.batch([
    catalog
      .prepare(
        `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
         SELECT ?,?,value->>'id','synthetic/'||(value->>'id'),'synthetic/'||(value->>'id')||'.receipt',
         value->>'receivedAt','present','missing',?,0,0 FROM json_each(?) ORDER BY key`,
      )
      .bind(kind, kind === "gmail" ? "gmail:synthetic" : "ingress-v1", sha256, rows),
    catalog
      .prepare(
        `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,manifest_key,updated_at)
         SELECT 'synthetic/'||(value->>'id'),'mime-v1',?,1,value->>'id','complete',
         json_object('subject',value->>'id','from',json_object('address','sender@example.invalid')),
         '[]',0,'synthetic/body-json','synthetic/manifest/'||(value->>'id'),0
         FROM json_each(?) ORDER BY key`,
      )
      .bind(sha256, rows),
    catalog
      .prepare(
        `INSERT INTO mail_previews(raw_key,manifest_key,extractor_version,preview,updated_at)
         SELECT 'synthetic/'||(value->>'id'),'synthetic/manifest/'||(value->>'id'),1,'Preview',0
         FROM json_each(?) ORDER BY key`,
      )
      .bind(rows),
    // Each has a job and a notification that was accepted.
    catalog
      .prepare(
        `INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,updated_at)
         SELECT 'synthetic/'||(value->>'id'),?,0,1,'complete',0 FROM json_each(?) ORDER BY key`,
      )
      .bind(sha256, rows),
    catalog
      .prepare(
        `INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,state,attempts,next_attempt_at,result_json,created_at,updated_at)
         SELECT value->>'id','synthetic/'||(value->>'id'),?,'tayori-webhook',1,'handled',1,0,
         '{"category":"security","urgent":false,"evidenceCode":"static_rule","ruleId":"synthetic-rule"}',0,0
         FROM json_each(?) ORDER BY key`,
      )
      .bind(sha256, rows),
  ]);
}

/** A routing dispatch job for an original, with its notification and owner lane. */
export interface SyntheticOutcome {
  state: "waiting" | "complete" | "ignored" | "held" | "dead";
  failureCode?: string | null;
  /** The rule kept on the job. */
  ruleId?: string | null;
  /** The ADR 0017 outcome stored on the job; absent, the one its state implies. */
  outcome?: "notify" | "leave" | "ignore" | "unknown";
  /** The spam flag of the decision (ADR 0021); absent is NULL. */
  spam?: 0 | 1;
  /** The SHA-256 the job was decided for, when it is not the original's. */
  sourceSha256?: string;
  /** The notification's delivery: its state, its rule and its classification. */
  notification?: { state: string; ruleId?: string; category?: unknown; evidence?: unknown };
  /** An owner plugin's lane. */
  owner?: { id: string; state: string };
}
export async function insertOutcome(
  catalog: D1Database,
  rawKey: string,
  outcome: SyntheticOutcome,
) {
  const sha256 = "a".repeat(64);
  const lane = (name: string, target: string, state: string, payload: unknown) =>
    catalog
      .prepare(
        `INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,grant_fields_json,state,created_at,updated_at)
         VALUES(?,?,?,1,1,?,0,'synthetic/manifest',?,'{}',?,?,'[]',?,0,0)`,
      )
      .bind(
        `${rawKey}#${name}`,
        rawKey,
        name,
        sha256,
        target,
        JSON.stringify(payload),
        sha256,
        state,
      );
  await catalog.batch([
    catalog
      .prepare(
        `INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,failure_code,rule_id,outcome,spam,updated_at)
         VALUES(?,?,0,1,?,?,?,?,?,0)`,
      )
      .bind(
        rawKey,
        outcome.sourceSha256 ?? sha256,
        outcome.state,
        outcome.failureCode ?? null,
        outcome.ruleId ?? null,
        // As routing writes it: a held or ignored job always has one.
        outcome.outcome ??
          (outcome.state === "held"
            ? "unknown"
            : outcome.state === "ignored"
              ? outcome.failureCode === "static_rule"
                ? "ignore"
                : "leave"
              : null),
        outcome.spam ?? null,
      ),
    ...(outcome.notification
      ? [
          catalog
            .prepare(
              `INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,state,attempts,next_attempt_at,result_json,created_at,updated_at)
               VALUES(?,?,?,'tayori-webhook',1,?,1,0,?,0,0)`,
            )
            .bind(
              `${rawKey}#action`,
              rawKey,
              sha256,
              outcome.notification.state,
              JSON.stringify({
                category: outcome.notification.category ?? null,
                urgent: true,
                evidenceCode: outcome.notification.evidence ?? "static_rule",
                ruleId: outcome.notification.ruleId ?? null,
              }),
            ),
        ]
      : []),
    ...(outcome.owner
      ? [
          lane(`owner:${outcome.owner.id}`, outcome.owner.id, outcome.owner.state, {
            pluginId: outcome.owner.id,
          }),
        ]
      : []),
  ]);
}

export const clearMail = (catalog: D1Database) => {
  // Tests reuse HTML object keys with new content, which a content-addressed production
  // key never does: forget the image maps of earlier tests' mail too.
  clearImageMaps();
  return catalog.exec(
    "DELETE FROM routing_dispatch_outbox; DELETE FROM plugin_deliveries; DELETE FROM routing_dispatch_jobs; DELETE FROM mail_previews; DELETE FROM mail_identity; DELETE FROM mail_extractions; DELETE FROM processing_jobs; DELETE FROM archive_sources; DELETE FROM sms_messages; DELETE FROM mail_bimi; DELETE FROM mail_smime;",
  );
};

/**
 * The catalog source of every stored SMS that has none, as the ingest writes it beside
 * the `sms_messages` row.
 */
export const smsSources = (catalog: D1Database) =>
  catalog.prepare(`INSERT INTO archive_sources (source_kind, source_namespace, external_id, raw_key, receipt_key, received_at, raw_state, receipt_state, raw_sha256, observed_pass, observed_revision)
    SELECT 'sms', 'sms-v1', substr(sms_id, 5), raw_key, replace(raw_key, '/raw.json', '/receipt.json'), received_at, 'present', 'valid', raw_sha256, 0, 0
    FROM sms_messages WHERE true ON CONFLICT DO NOTHING`);

/**
 * Synthetic SMS from the owner's phone, as the ingest stores them; returns each one's
 * `sms_<uuid>` and R2 key (for `insertOutcome`). The original's hash is the one
 * `insertOutcome` records.
 */
export async function insertSms(
  catalog: D1Database,
  rows: { at: string; sender?: string; body?: string; line?: string | null }[],
) {
  const made = rows.map(() => {
    const uuid = crypto.randomUUID();
    return { uuid, id: `sms_${uuid}` };
  });
  await catalog.batch([
    ...rows.map((row, index) => {
      const { uuid, id } = made[index]!;
      return catalog
        .prepare(
          `INSERT INTO sms_messages (sms_id, device_id, envelope_id, message_id, sender, recipient, sim_number, line_number, body, device_received_at, received_at, raw_key, raw_sha256)
           VALUES (?, 'synthetic-device', ?, 'synthetic-message', ?, NULL, 1, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          `env-${uuid}`,
          row.sender ?? "+81000000009",
          row.line === undefined ? null : row.line,
          row.body ?? "Synthetic SMS text.",
          row.at,
          row.at,
          `sms/${row.at.slice(0, 10)}/${uuid}/raw.json`,
          "a".repeat(64),
        );
    }),
    smsSources(catalog),
    ...rows.map((row, index) =>
      smsPreviewStatement(
        catalog,
        {
          raw_key: `sms/${row.at.slice(0, 10)}/${made[index]!.uuid}/raw.json`,
          body: row.body ?? "Synthetic SMS text.",
          received_at: row.at,
        },
        0,
      ),
    ),
  ]);
  return made.map(({ uuid, id }, index) => ({
    id,
    rawKey: `sms/${rows[index]!.at.slice(0, 10)}/${uuid}/raw.json`,
  }));
}
