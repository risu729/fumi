/**
 * An administrator's comparison of models for link selection (ADR 0023 decision 2):
 * `POST /api/admin/link-selection/compare` runs `selectLinkDownloads` on stored live mail
 * with each named model and returns the indexes each chose and how long it took. Nothing
 * is fetched or stored. The answer holds the candidate URLs, which can carry tokens, so it
 * is behind Access and the `mail:routing` scope like the other administrator routes.
 */
import * as v from "valibot";
import { extractLinkCandidates } from "./link-extraction.ts";
import { htmlLabels, selectLinkDownloads } from "./link-selection.ts";
import { CURRENT_EXTRACTION_SQL } from "./mail-read.ts";
import { objectPrefix } from "./object-prefix.ts";
import { readDispatchBytes } from "./plugin-offer.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";

export const LINK_SELECTION_COMPARE_PATH = "/api/admin/link-selection/compare";
/** Body parts read per mail, as the mail page reads them. */
const PART_BYTES = 1024 * 1024;
const requestSchema = v.strictObject({
  mailIds: v.pipe(
    v.array(v.pipe(v.string(), v.regex(/^mail_[a-zA-Z0-9-]{1,128}$/))),
    v.minLength(1),
    v.maxLength(10),
  ),
  models: v.pipe(
    v.array(v.pipe(v.string(), v.regex(/^claude-[a-z0-9.-]{1,100}$/))),
    v.minLength(1),
    v.maxLength(3),
  ),
});
const error = (code: string, status: number) => Response.json({ error: { code } }, { status });

interface Source {
  received_at: string | null;
  subject: string | null;
  body_text_key: string | null;
  body_html_key: string | null;
}

async function part(bucket: R2Bucket, key: string | null) {
  if (!key) return null;
  return (await objectPrefix(bucket, key, PART_BYTES))?.text ?? null;
}

/** Only mounted after the parent's same-origin and Access JWT verification. */
export async function handleLinkSelectionCompare(
  request: Request,
  env: Env,
  principal: MailPrincipal,
): Promise<Response> {
  if (!hasScope(principal, "mail:routing")) return error("forbidden", 403);
  if (request.method !== "POST") return error("method_not_allowed", 405);
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    return error("invalid_request", 400);
  let input: v.InferOutput<typeof requestSchema>;
  try {
    input = v.parse(
      requestSchema,
      JSON.parse(await readDispatchBytes(request.body, 4096, 1000)) as unknown,
    );
  } catch {
    return error("invalid_request", 400);
  }
  const mails = [];
  for (const mailId of input.mailIds) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- One mail at a time keeps calls bounded.
      mails.push(await compareMail(env, mailId, input.models));
    } catch {
      // Results already gathered, and paid for, are still returned.
      mails.push({ mail_id: mailId, error: "unavailable" });
    }
  }
  return Response.json({ mails });
}

/** One mail's candidates and each model's choice. */
async function compareMail(env: Env, mailId: string, models: readonly string[]) {
  const source = await env.MAIL_CATALOG.prepare(`SELECT s.received_at,
        json_extract(e.metadata_json,'$.subject') AS subject,e.body_text_key,e.body_html_key
      FROM archive_sources s CROSS JOIN mail_extractions e ON e.raw_key=s.raw_key
      WHERE s.external_id=? AND s.source_kind='email_routing' AND e.extractor_version='mime-v1'
        AND e.status='complete' AND ${CURRENT_EXTRACTION_SQL}`)
    .bind(mailId.slice("mail_".length))
    .first<Source>();
  if (!source) return { mail_id: mailId, error: "not_found" };
  const [text, html] = await Promise.all([
    part(env.MAIL_ARCHIVE, source.body_text_key),
    part(env.MAIL_ARCHIVE, source.body_html_key),
  ]);
  const extraction = extractLinkCandidates({ text, html });
  const labels = htmlLabels(html, new Set(extraction.candidates.map((entry) => entry.url)));
  const results = await Promise.all(
    models.map(async (model) => {
      const started = Date.now();
      const result = await selectLinkDownloads(
        env,
        {
          subject: source.subject,
          text,
          html,
          labels,
          extraction,
          receivedAt: source.received_at,
        },
        { model },
      );
      return {
        model,
        ms: Date.now() - started,
        ...(result.ok
          ? {
              indexes: result.selected.map((entry) => entry.index),
              expires_at: result.expiresAt,
            }
          : { code: result.code }),
      };
    }),
  );
  return {
    mail_id: mailId,
    subject: source.subject,
    candidates: extraction.candidates.map((candidate) => ({
      index: candidate.index,
      url: candidate.url,
      label: labels.get(candidate.url) ?? null,
    })),
    results,
  };
}
