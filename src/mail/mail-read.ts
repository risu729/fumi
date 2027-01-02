// One stored mail, its thread, and what a conversation needs of it.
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
  copyFields,
  extractionCurrent,
  HEADER_IN_REPLY_TO,
  HEADER_MESSAGE_ID,
  identitySnapshot,
  MAIL_COLUMNS,
  MAIL_JOINS,
  mailMetadata,
  type MailRow,
  mailRow,
  mailSummary,
  NEWEST_FIRST,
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

const LIMIT = 16_000;

function bodyPreview(value: string | null): string | null {
  if (value === null) return null;
  // Detach the small prefix: V8 slices can retain the entire multi-megabyte source string.
  return structuredClone(truncateCodeUnits(value, LIMIT));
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
  if (object.size > 8 * 1024 * 1024) {
    await object.body.cancel();
    throw new MailReadError("content_unavailable");
  }
  const body = readBodyJson(await object.text());
  if (!body) throw new MailReadError("content_unavailable");
  const content = {
    text: bodyPreview(body.text),
    html: bodyPreview(body.html),
  };
  const truncated = (body.text?.length ?? 0) > LIMIT || (body.html?.length ?? 0) > LIMIT;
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

export async function readMailThread(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  args: {
    message_id?: string | null | undefined;
    thread_id?: string | null | undefined;
    max_messages?: number | undefined;
    expand_copies?: boolean | undefined;
  },
  base: string,
) {
  requireRead(principal);
  const anchor = args.message_id ?? args.thread_id;
  if (!anchor) throw new MailReadError("thread_selector_required");
  const row = await mailRow(env, anchor);
  // Thread links follow extraction headers only, as the other members' links do.
  const read = mailMetadata(row);
  const meta = read.metadata_source === "mime" ? read.metadata : null;
  const messageId = meta?.["messageId"];
  const reply = meta?.["inReplyTo"];
  const limit = args.max_messages ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new MailReadError("invalid_limit");
  const expand = args.expand_copies ?? false;
  const groups = await identitySnapshot(env);
  // Header links are untrusted conversation hints; they never grant access or prove identity.
  // Each thread member is found by key: its raw_key comes from indexed lookups. The unary
  // `+` keeps the planner from scanning every source of the kind instead.
  const rows =
    row.source_kind === "gmail"
      ? (
          await env.MAIL_CATALOG.prepare(
            collapsedSql(
              `+s.source_kind='gmail' AND s.raw_key IN (
    SELECT raw_key FROM gmail_messages WHERE account_namespace=? AND thread_id=?
    UNION ALL SELECT raw_key FROM archive_sources WHERE external_id=?)`,
              NEWEST_FIRST,
              expand,
              { preferRawKey: true },
            ),
          )
            .bind(
              groups,
              row.source_namespace,
              row.gmail_thread_id,
              row.external_id,
              row.raw_key,
              limit + 1,
            )
            .all<MailRow>()
        ).results
      : (
          await env.MAIL_CATALOG.prepare(
            collapsedSql(
              // Live capture, or the PST originals of one mailbox (ADR 0006): header
              // links stay within the anchor's own source kind and namespace.
              `+s.source_kind=? AND +s.source_namespace=? AND s.raw_key IN (
    SELECT raw_key FROM archive_sources WHERE external_id=?
    UNION ALL SELECT raw_key FROM mail_extractions WHERE extractor_version='mime-v1' AND ${HEADER_MESSAGE_ID}=?
    UNION ALL SELECT raw_key FROM mail_extractions WHERE extractor_version='mime-v1' AND ${HEADER_IN_REPLY_TO}=?
    UNION ALL SELECT raw_key FROM mail_extractions WHERE extractor_version='mime-v1' AND ${HEADER_MESSAGE_ID}=?)`,
              NEWEST_FIRST,
              expand,
              { preferRawKey: true },
            ),
          )
            .bind(
              groups,
              row.source_kind,
              row.source_namespace,
              row.external_id,
              messageId ?? null,
              messageId ?? null,
              reply ?? null,
              row.raw_key,
              limit + 1,
            )
            .all<MailRow>()
        ).results;
  const messages = [];
  const labels = ruleLabelReader(env);
  for (const item of rows.slice(0, limit).reverse()) {
    messages.push({
      // oxlint-disable-next-line no-await-in-loop -- Parse at most one bounded body at a time; retain only truncated results.
      ...(await readMail(env, principal, inboundMessageId(item.external_id), "full", base, labels)),
      ...copyFields(item),
    });
  }
  return {
    thread_id: inboundMessageId(row.gmail_thread_anchor ?? row.external_id),
    messages,
    truncated: rows.length > limit,
    threading:
      row.source_kind === "gmail"
        ? row.gmail_thread_id
          ? "gmail_account_thread_id"
          : "gmail_provenance_unavailable"
        : "direct_message_id_header_links_only",
    copies: expand ? "every_original" : "one_representative_per_copy_group",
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
