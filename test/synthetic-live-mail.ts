// Synthetic catalog rows of mail for tests of the web client's list: an original, its
// current MIME extraction and, when a preview is given, its preview row.
export interface SyntheticMail {
  receivedAt?: string | null;
  sourceKind?: "email_routing" | "gmail";
  /** The extraction's metadata as stored; any JSON, because mail headers are untrusted. */
  metadata?: unknown;
  preview?: string | null;
  /** The extraction the preview row was built from, when it is not the current one. */
  previewManifest?: string;
}

export async function insertMail(catalog: D1Database, id: string, mail: SyntheticMail = {}) {
  const rawKey = `ingest/2026-12-11/${id}/raw.eml`;
  const sha256 = "a".repeat(64);
  const manifest = `synthetic/manifest/${id}`;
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
         VALUES(?,'mime-v1',?,1,?,'complete',?,'[]',0,'synthetic/body-json',NULL,NULL,?,0)`,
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
        manifest,
      ),
    ...(mail.preview === undefined
      ? []
      : [
          catalog
            .prepare(
              "INSERT INTO mail_previews(raw_key,manifest_key,extractor_version,preview,updated_at) VALUES(?,?,1,?,0)",
            )
            .bind(rawKey, mail.previewManifest ?? manifest, mail.preview),
        ]),
  ]);
  return rawKey;
}

export const clearMail = (catalog: D1Database) =>
  catalog.exec(
    "DELETE FROM mail_previews; DELETE FROM mail_extractions; DELETE FROM archive_sources;",
  );
