// One stored mail, its thread, and what a conversation needs of it.
import { MIME_LIMITS } from "../extraction/mime-extraction.ts";
import {
  attachmentConversionCoverage,
  downloadView,
  mailDownloads,
  resourceUri,
} from "./mail-resources.ts";
import {
  ROUTING_COLUMNS,
  ROUTING_JOINS,
  routingOutcome,
  type RoutingRow,
  ruleLabelReader,
  type RuleLabels,
} from "./mail-routing.ts";
import {
  type Attachment,
  collapsedSql,
  extractionCurrent,
  identitySnapshot,
  MAIL_COLUMNS,
  MAIL_JOINS,
  mailMetadata,
  type MailRow,
  mailRow,
  mailSummary,
  OLDEST_FIRST,
  requireRead,
  shownParts,
  sourceRow,
  textPart,
} from "./mail-rows.ts";
import { readBodyJson } from "../extraction/body-json.ts";
import { bimiForMcp, readMailBimi } from "../security/bimi-view.ts";
import { type MailAuth, readMailAuth } from "../security/mail-auth.ts";
import { readMailSmime, smimeForMcp } from "../security/smime-view.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { inboundMessageId, type MailReadEnvironment } from "../shared/mail-record.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import { truncateCodeUnits } from "../shared/utf16.ts";

export const MAIL_READ_LIMITS = {
  /** Characters of a text or HTML body in an answer of MCP; the resource has all of it.
   * Choice: some 4,000 tokens of a model's context, for each of `messages`, or of the mails of a
   * conversation (`CONVERSATION_LIMITS.read`). */
  bodyCharacters: 16_000,
  /** Messages of one call. Choice: a model reads them all at once. */
  messages: 10,
} as const;

function bodyPreview(value: string | null): string | null {
  if (value === null) return null;
  // Detach the small prefix: V8 slices can retain the entire multi-megabyte source string.
  return structuredClone(truncateCodeUnits(value, MAIL_READ_LIMITS.bodyCharacters));
}

/**
 * What Cloudflare recorded when it received a live mail: the SMTP envelope sender and
 * recipient, and its verdict with the server it took the mail from. For mail Gmail
 * forwarded (provenance.via), all are of that delivery. Null for imported mail.
 */
async function receipt(
  row: MailRow,
  authentication: Promise<MailAuth | null>,
  bimi: Promise<ReturnType<typeof bimiForMcp>>,
  smime: Promise<ReturnType<typeof smimeForMcp>>,
) {
  return {
    envelope_from: row.envelope_from,
    envelope_to: row.envelope_to,
    authentication: await authentication,
    bimi: await bimi,
    smime: await smime,
  };
}

/**
 * The S/MIME record of a mail, live or imported (docs/smime.md). Never rejects: the mail
 * reads without it, and the log gets the error's name only.
 */
export function mailSmime(env: MailReadEnvironment, row: MailRow) {
  return readMailSmime(env.MAIL_CATALOG, row.raw_key).catch((error: unknown) => {
    console.error(
      JSON.stringify({
        event: "mail_smime_read_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return null;
  });
}

/**
 * The BIMI record of a live mail (docs/bimi.md); null for imports. Never rejects: the mail
 * reads without it, and the log gets the error's name only.
 */
export function mailBimi(env: MailReadEnvironment, row: MailRow) {
  return row.source_kind === "email_routing"
    ? readMailBimi(env.MAIL_CATALOG, row.raw_key).catch((error: unknown) => {
        console.error(
          JSON.stringify({
            event: "mail_bimi_read_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return null;
      })
    : Promise.resolve(null);
}

export async function readMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  format: "full" | "minimal" | "metadata" | "raw" = "full",
  base = "https://fumi.invalid",
  labels: RuleLabels = ruleLabelReader(env),
) {
  requireRead(principal);
  if (format === "minimal" || format === "raw") {
    const data = mailSummary(await mailRow(env, id));
    return format === "minimal"
      ? { ...data, metadata: undefined, metadata_source: undefined }
      : { ...data, raw: { file_uri: resourceUri(base, id, "raw"), inline: false } };
  }
  // Full and metadata also say what the routing did, from the list's columns.
  const row = await sourceRow<RoutingRow>(
    env,
    `SELECT ${MAIL_COLUMNS},${ROUTING_COLUMNS} FROM archive_sources s ${MAIL_JOINS} ${ROUTING_JOINS}`,
    id,
  );
  const data = mailSummary(row);
  // Read beside the body; they never reject.
  const authentication = readMailAuth(env.MAIL_ARCHIVE, row);
  const bimi = mailBimi(env, row).then(bimiForMcp);
  const smime = mailSmime(env, row).then(smimeForMcp);
  const outcome = routingOutcome(row, labels);
  if (format === "metadata")
    return {
      ...data,
      ...(await receipt(row, authentication, bimi, smime)),
      routing_outcome: await outcome,
    };
  const attachmentRows = row.attachments_json
    ? shownParts(row, JSON.parse(row.attachments_json) as Attachment[])
    : [];
  const attachments = attachmentRows.map((a) => ({
    attachment_id: `part_${a.index}`,
    filename: a.filename,
    mime_type: a.mimeType,
    ...textPart(a),
    size: a.size,
    sha256: a.sha256,
    read_attachment_supported: extractionCurrent(row),
  }));
  const conversionRows = extractionCurrent(row)
    ? await attachmentConversionCoverage(env, row.raw_key, id, base)
    : [];
  const attachmentsWithCoverage = attachments.map((a) => ({
    ...a,
    conversion: conversionRows.find((c) => c.attachment_id === a.attachment_id) ?? {
      state: "not_enabled_or_pending",
    },
  }));
  const downloads = extractionCurrent(row)
    ? (await mailDownloads(env, row.raw_key)).map((d) => downloadView(d, id, base, conversionRows))
    : [];
  if (!extractionCurrent(row) || !row.body_json_key)
    return {
      ...data,
      ...(await receipt(row, authentication, bimi, smime)),
      routing_outcome: await outcome,
      attachments: attachmentsWithCoverage,
      downloads,
      content: null,
      content_truncated: false,
    };
  const object = await env.MAIL_ARCHIVE.get(row.body_json_key);
  if (!object) throw new MailReadError("content_unavailable");
  if (object.size > MIME_LIMITS.bodyJsonBytes) {
    await object.body.cancel();
    throw new MailReadError("content_unavailable");
  }
  const body = readBodyJson(await object.text());
  if (!body) throw new MailReadError("content_unavailable");
  const content = {
    text: bodyPreview(body.text),
    html: bodyPreview(body.html),
  };
  const truncated =
    (body.text?.length ?? 0) > MAIL_READ_LIMITS.bodyCharacters ||
    (body.html?.length ?? 0) > MAIL_READ_LIMITS.bodyCharacters;
  return {
    ...data,
    ...(await receipt(row, authentication, bimi, smime)),
    routing_outcome: await outcome,
    attachments: attachmentsWithCoverage,
    downloads,
    content,
    content_truncated: truncated,
    ...(truncated ? { extraction_file_uri: resourceUri(base, id, "body") } : {}),
  };
}

/**
 * What a conversation starts from (src/mail/mail-conversation.ts): the mail's archive key, its
 * Gmail thread, and the Message-ID headers of its current extraction as stored.
 */
export async function conversationAnchor(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
) {
  requireRead(principal);
  const row = await mailRow(env, id);
  const read = mailMetadata(row);
  const meta = read.metadata_source === "mime" ? read.metadata : null;
  return {
    rawKey: row.raw_key,
    gmail:
      row.source_kind === "gmail" && row.gmail_thread_id
        ? { namespace: row.source_namespace, thread: row.gmail_thread_id }
        : null,
    headers: {
      messageId: meta?.["messageId"],
      inReplyTo: meta?.["inReplyTo"],
      references: meta?.["references"],
    },
  };
}

/**
 * The mails of `rawKeys`, one per copy group (ADR 0004), the anchor's own copy first in its
 * group, oldest first: at most `limit`.
 */
export async function conversationMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  rawKeys: string[],
  anchorRawKey: string,
  limit: number,
) {
  requireRead(principal);
  const groups = await identitySnapshot(env);
  const { results } = await env.MAIL_CATALOG.prepare(
    collapsedSql("s.raw_key IN (SELECT value FROM json_each(?))", OLDEST_FIRST, false, {
      preferRawKey: true,
    }),
  )
    .bind(groups, JSON.stringify(rawKeys), anchorRawKey, limit)
    .all<MailRow>();
  return results.map((row) => ({
    id: inboundMessageId(row.external_id),
    rawKey: row.raw_key,
    receivedAt: row.received_at,
  }));
}
