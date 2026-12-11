// Mail for the web client's screens (ADR 0013, docs/web-client.md): the functions the
// Worker binds to the request's principal and hands to the server functions.
import * as v from "valibot";
import { searchMailContent } from "./content-search.ts";
import { readRuleLabels } from "./routing-dispatch-config.ts";
import { cleanFileName } from "./mail-download.ts";
import { readMailHandling } from "./mail-handling.ts";
import {
  listLiveMail,
  MailReadError,
  type MailReadEnvironment,
  readMailPage,
  readMailRows,
  readMailSender,
  type RoutingRecord,
  searchMail,
} from "./mail-read.ts";
import { htmlToText } from "./html-text.ts";
import { readMailConversation, readSentConversation } from "./mail-conversation.ts";
import { previewText } from "./mail-preview.ts";
import { getSentMail, OutboundError } from "./outbound.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";
import type {
  ConversationResult,
  ConversationRow,
  MailListDirection,
  MailListResult,
  MailListRow,
  MailDetailsResult,
  MailHandling,
  MailListShow,
  MailOutcome,
  MailPageResult,
  MailSearchInvalid,
  MailSearchResult,
  MailSearchRow,
  SentDelivery,
  SentListResult,
  SentListRow,
  SentPageResult,
  WebMail,
} from "./web-context.ts";

export const WEB_MAIL_LIMITS = {
  /** Rows of one page of the list. */
  rows: 50,
  /** Characters of a page position; the ones the list gives out are far shorter. */
  pageCharacters: 400,
  /** Matches one page of search results reads; matches in one mail show as one row. */
  searchRows: 30,
  /** Characters of a search, as the address bar carries it. */
  searchCharacters: 1000,
  /** Characters of a search's page position; the search tools' tokens are shorter. */
  searchPageCharacters: 8192,
  /** Rows of one page of the Sent list. */
  sentRows: 30,
} as const;

// Extraction metadata is JSON built from the mail's headers: every field is checked
// before it reaches a screen.
const text = v.fallback(v.nullable(v.string()), null);
// The header fields of the identity row (ADR 0007) carry an address without a name.
const address = v.fallback(
  v.nullable(v.object({ name: v.optional(text, null), address: text })),
  null,
);
const metadataSchema = v.fallback(
  v.object({
    subject: text,
    from: address,
    to: v.fallback(v.array(address), []),
    cc: v.fallback(v.array(address), []),
  }),
  { subject: null, from: null, to: [], cc: [] },
);
type Addresses = v.InferOutput<typeof metadataSchema>["to"];
const addresses = (entries: Addresses) =>
  entries.flatMap((entry) => (entry?.address ? [entry.address] : []));
/** The sender's display name and address, each when known. */
const fromField = (from: v.InferOutput<typeof address>) =>
  from && (from.name || from.address)
    ? { name: from.name || null, address: from.address || null }
    : null;
const senderSchema = v.fallback(
  v.object({ from: address, replyTo: v.fallback(v.array(address), []) }),
  { from: null, replyTo: [] },
);
/** A mail ID the web routes take; others name no route. */
const MAIL_ID = /^mail_[A-Za-z0-9-]{1,128}$/;
// What the extraction stored for an attachment; the name is the sender's.
const attachmentSchema = v.object({
  index: v.fallback(
    v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(9999))),
    null,
  ),
  image: v.fallback(v.boolean(), false),
  pdf: v.fallback(v.boolean(), false),
  filename: text,
  mime_type: v.fallback(v.string(), "application/octet-stream"),
  size: v.fallback(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
});

// Codes and IDs are fumi's own symbols, but the category and the evidence code pass
// through the classifier's answer: anything that is not such a symbol reads as missing.
const symbol = (value: string | null) =>
  value !== null && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : null;
/** Who decided, from the evidence code the dispatch wrote. */
function decidedBy(
  code: string | null,
  ruleId: string | null,
): Pick<MailOutcome, "by" | "rule" | "reason"> {
  if (code === "static_rule") return { by: "rule", rule: symbol(ruleId), reason: null };
  if (code?.startsWith("model_"))
    return { by: "model", rule: null, reason: symbol(code.slice("model_".length)) };
  return { by: null, rule: null, reason: symbol(code) };
}
/** Exported for its test: what the dispatch recorded, and what the list says about it. */
export function mailOutcome(row: RoutingRecord): MailOutcome | null {
  const none = {
    by: null,
    rule: null,
    label: null,
    category: null,
    owner: null,
    reason: null,
  } as const;
  // The lanes say what left fumi, whatever the job says meanwhile: a job is restated
  // only on the next routing pass after a receipt settles a lane.
  if (row.action_state === "accepted" || row.action_state === "handled") {
    const decided = decidedBy(row.action_evidence, row.action_rule_id);
    const category = symbol(row.action_category);
    return {
      ...none,
      result: "notified",
      ...decided,
      // A failure notification's category repeats its evidence code.
      category: category === decided.reason ? null : category,
    };
  }
  const owner = symbol(row.owner);
  if (owner) return { ...none, result: "owner", owner };
  switch (row.state) {
    case "ignored":
      return {
        ...none,
        result: "not_notified",
        ...decidedBy(row.job_failure_code, row.job_rule_id),
      };
    case "held":
      return { ...none, result: "held", ...decidedBy(row.job_failure_code, row.job_rule_id) };
    case "waiting":
      return { ...none, result: "pending", reason: symbol(row.job_failure_code) };
    case "dead":
      // A notification refused for good still carries the code of its last wait.
      return {
        ...none,
        result: "failed",
        reason:
          row.job_failure_code === "notification_pending" ? null : symbol(row.job_failure_code),
      };
    default:
      // `complete` with neither lane, or a state this code does not know.
      return null;
  }
}

// A position in the list: the time and ID of the last row of the page before, as
// base64url JSON. It is the caller's text (the address bar), so it is checked.
const positionSchema = v.strictTuple([
  v.pipe(v.string(), v.maxLength(64)),
  v.pipe(v.string(), v.regex(/^mail_[a-zA-Z0-9-]{1,128}$/)),
]);
const base64url = {
  encode: (value: string) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(value)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", ""),
  decode: (value: string) =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (character) =>
        character.charCodeAt(0),
      ),
    ),
};
function position(page: string): { time: string; id: string } | null {
  if (page.length > WEB_MAIL_LIMITS.pageCharacters || !/^[A-Za-z0-9_-]+$/.test(page)) return null;
  try {
    const [time, id] = v.parse(positionSchema, JSON.parse(base64url.decode(page)));
    return { time, id };
  } catch {
    return null;
  }
}

/** The outcome with the readable label the active rules give its rule, if any. */
function labelled(outcome: MailOutcome | null, labels: Map<string, string>) {
  return outcome?.rule ? { ...outcome, label: labels.get(outcome.rule) ?? null } : outcome;
}

type Listed = Awaited<ReturnType<typeof listLiveMail>>[number];
/** A mail as a row of the list or of search results shows it. */
function listRow(mail: Listed, labels: Map<string, string> = new Map()): MailListRow {
  const metadata = v.parse(metadataSchema, mail.metadata);
  const to = addresses(metadata.to);
  return {
    id: mail.id,
    receivedAt: mail.received_at,
    from: metadata.from?.name || metadata.from?.address || null,
    to: to[0] === undefined ? null : { address: to[0], others: to.length - 1 },
    subject: metadata.subject,
    preview: mail.preview,
    code: mail.code,
    outcome: labelled(mail.routing ? mailOutcome(mail.routing) : null, labels),
    files: mail.files,
  };
}

async function list(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  page: string | null,
  show: MailListShow,
  direction: MailListDirection,
  timeZone: string,
  now: () => number,
): Promise<MailListResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  const at = page === null ? null : position(page);
  if (page !== null && !at) return { status: "page_gone" };
  const upwards = direction === "newer" && at !== null;
  // One more than a page shows, to know whether the list goes on that way.
  // The rules' labels are read beside the rows; without them rules show by ID.
  const [found, labels] = await Promise.all([
    listLiveMail(env, principal, {
      limit: WEB_MAIL_LIMITS.rows + 1,
      before: upwards ? null : at,
      after: upwards ? at : null,
      notNotified: show === "not_notified",
    }),
    readRuleLabels(env.MAIL_ARCHIVE),
  ]);
  const more = found.length > WEB_MAIL_LIMITS.rows;
  // Upwards the extra row is the newest, so the page keeps the rows nearest the position.
  const mails = upwards
    ? found.slice(found.length - Math.min(found.length, WEB_MAIL_LIMITS.rows))
    : found.slice(0, WEB_MAIL_LIMITS.rows);
  const first = mails[0];
  const last = mails.at(-1);
  const of = (mail: typeof first) =>
    mail ? base64url.encode(JSON.stringify([mail.received_at ?? "", mail.id])) : null;
  return {
    status: "ready",
    rows: mails.map((mail) => listRow(mail, labels)),
    // Downwards from a newer page, older mail always follows its last row; upwards, only
    // while rows remained beyond the page. A page that found nothing keeps the position.
    older: upwards ? (of(last) ?? page) : more ? of(last) : null,
    // A position came from a row, so mail is above it even when nothing is below; an
    // upward read stops once it has reached the newest mail.
    newer: upwards ? (more ? of(first) : null) : at ? (of(first) ?? page) : null,
    now: now(),
    timeZone,
  };
}

/** No such mail, no mail ID at all, or two sources sharing the ID. */
const noSuchMail = (error: unknown) =>
  error instanceof MailReadError &&
  ["message_not_found", "invalid_message_id", "message_conflict"].includes(error.code);

/** The longest envelope sender shown; SMTP allows 256 octets of path. */
const ENVELOPE_CHARACTERS = 320;
/** The most Reply-To addresses shown; a mail names one or two. */
const REPLY_TO_ADDRESSES = 10;

async function mailDetails(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  timeZone: string,
  now: () => number,
): Promise<MailDetailsResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  let sender: Awaited<ReturnType<typeof readMailSender>>;
  let handling: MailHandling | null;
  try {
    // The handling never fails the details: it reads as null instead.
    [sender, handling] = await Promise.all([
      readMailSender(env, principal, id),
      readMailHandling(env, principal, id),
    ]);
  } catch (error) {
    if (noSuchMail(error)) return { status: "not_found" };
    throw error;
  }
  const metadata = v.parse(senderSchema, sender.metadata);
  const auth = sender.authentication;
  return {
    status: "ready",
    sender: {
      from: fromField(metadata.from),
      replyTo: addresses(metadata.replyTo).slice(0, REPLY_TO_ADDRESSES),
      live: sender.live,
      envelopeFrom:
        sender.envelope_from === null
          ? null
          : // A null reverse path, however it was written.
            sender.envelope_from === "<>"
            ? ""
            : [...sender.envelope_from].slice(0, ENVELOPE_CHARACTERS).join(""),
      relayed: sender.relayed,
      auth: auth && { found: auth.found, results: auth.results, server: auth.server },
    },
    handling,
    now: now(),
    timeZone,
  };
}

async function read(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  timeZone: string,
  now: () => number,
): Promise<MailPageResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  let mail: Awaited<ReturnType<typeof readMailPage>>;
  let labels: Map<string, string>;
  try {
    [mail, labels] = await Promise.all([
      readMailPage(env, principal, id),
      readRuleLabels(env.MAIL_ARCHIVE),
    ]);
  } catch (error) {
    if (noSuchMail(error)) return { status: "not_found" };
    throw error;
  }
  const metadata = v.parse(metadataSchema, mail.metadata);
  return {
    status: "ready",
    mail: {
      id: mail.id,
      receivedAt: mail.received_at,
      from: fromField(metadata.from),
      to: addresses(metadata.to),
      cc: addresses(metadata.cc),
      subject: metadata.subject,
      code: mail.code,
      outcome: labelled(mail.routing ? mailOutcome(mail.routing) : null, labels),
      body: mail.body,
      html: mail.html,
      attachments: mail.attachments.map((entry) => {
        const {
          index,
          image,
          pdf,
          filename,
          mime_type: type,
          size,
        } = v.parse(attachmentSchema, entry);
        const path = index === null || !MAIL_ID.test(mail.id) ? null : `/api/web/mail/${mail.id}`;
        return {
          // As it is saved: no direction marks that would show another extension.
          name: cleanFileName(filename),
          type,
          size,
          download: path && `${path}/attachment/${index}`,
          // Typed by its first bytes when it is served: an image that is none shows nothing.
          image: path && image ? `${path}/inline/${index}` : null,
          // Drawn by PDF.js in the page, which reads the bytes from this path.
          pdf: path && pdf ? `${path}/pdf/${index}` : null,
        };
      }),
    },
    now: now(),
    timeZone,
  };
}

/** The operators of the search tools (docs/content-search.md); other words are searched for. */
const OPERATOR = /^(?:from|to|subject|after|before|has|in):./;
/** Exported for its test: a search split into words to find and operators that narrow it. */
export function splitSearch(query: string): { words: string; operators: string } {
  // The search tools' own tokens: runs of characters, where quotes keep spaces in a value.
  const tokens = query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  const operators = tokens.filter((token) => OPERATOR.test(token));
  // Words are searched as one phrase, joined by one space; quotes only group them.
  const words = tokens
    .filter((token) => !OPERATOR.test(token))
    .map((token) => token.replaceAll('"', "").replace(/\s+/g, " ").trim())
    .filter((token) => token !== "")
    .join(" ");
  return { words, operators: operators.join(" ") };
}
/** What a search tool's refusal means to the screen; any other error is a failure. */
function searchRefusal(code: string, words: string): MailSearchResult | null {
  const invalid = (reason: MailSearchInvalid) => ({ status: "invalid", reason }) as const;
  switch (code) {
    case "forbidden":
      return { status: "not_allowed" };
    case "invalid_content_query":
      // The content search refuses fewer than 3 characters, more than 200 code units,
      // and control characters, which only an address can carry.
      return invalid(words.length > 200 ? "long" : [...words].length < 3 ? "short" : "characters");
    case "query_too_long":
      return invalid("long");
    case "unsupported_query":
      return invalid("operator");
    case "invalid_search_date":
      return invalid("date");
    case "invalid_page_token":
    case "page_query_mismatch":
      return { status: "page_gone" };
    default:
      return null;
  }
}
/** The citations of content matches carry addresses on this base; the screens show none. */
const CITATION_BASE = "https://fumi.invalid/";

async function search(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  query: string,
  page: string | null,
  timeZone: string,
  now: () => number,
): Promise<MailSearchResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  if (query.length > WEB_MAIL_LIMITS.searchCharacters) return { status: "invalid", reason: "long" };
  if (page !== null && page.length > WEB_MAIL_LIMITS.searchPageCharacters)
    return { status: "page_gone" };
  const { words, operators } = splitSearch(query);
  if (words === "" && operators === "") return { status: "invalid", reason: "empty" };
  // Mails in the order of their first match, each with the IDs of its copies on the
  // page and the excerpt of that match. Mail fumi sent has no page in the client yet, so
  // neither search returns it.
  let found: { ids: string[]; excerpt: string | null }[];
  let older: string | null;
  try {
    if (words !== "") {
      const result = await searchMailContent(
        env,
        principal,
        {
          query: words,
          filters: operators,
          max_results: WEB_MAIL_LIMITS.searchRows,
          next_page_token: page ?? undefined,
          // Every copy's match, so the row can show the live copy as the list does.
          expand_copies: true,
        },
        CITATION_BASE,
        { sent: false },
      );
      // One row per copy group (ADR 0004), and per mail outside one. A mail matched
      // again on a later page shows again there.
      const groups = new Map<string, { ids: string[]; excerpt: string | null }>();
      for (const match of result.matches) {
        if (!MAIL_ID.test(match.message_id)) continue;
        const key = match.group_id ?? match.message_id;
        const group = groups.get(key);
        if (!group) groups.set(key, { ids: [match.message_id], excerpt: match.excerpt });
        else if (!group.ids.includes(match.message_id)) group.ids.push(match.message_id);
      }
      found = [...groups.values()];
      older = result.next_page_token;
    } else {
      const result = await searchMail(env, principal, {
        query: operators,
        max_results: WEB_MAIL_LIMITS.searchRows,
        next_page_token: page ?? undefined,
        archive_source: "all",
      });
      // Copies are collapsed already, onto the live copy first.
      found = result.emails.flatMap((mail) =>
        MAIL_ID.test(mail.id) ? [{ ids: [mail.id], excerpt: null }] : [],
      );
      older = result.next_page_token;
    }
  } catch (error) {
    const refusal = error instanceof MailReadError ? searchRefusal(error.code, words) : null;
    if (refusal) return refusal;
    throw error;
  }
  const [mails, labels] = await Promise.all([
    readMailRows(
      env,
      principal,
      found.flatMap((entry) => entry.ids),
    ),
    readRuleLabels(env.MAIL_ARCHIVE),
  ]);
  return {
    status: "ready",
    words: words === "" ? null : words,
    rows: found.flatMap(({ ids, excerpt }): MailSearchRow[] => {
      const copies = ids.flatMap((id) => mails.get(id) ?? []);
      // The live copy, which has the outcome and the code, else the first match's.
      const mail =
        copies.find((copy) => copy.provenance.source_kind === "email_routing") ?? copies[0];
      return mail
        ? [
            {
              ...listRow(mail, labels),
              excerpt,
              imported: mail.provenance.source_kind !== "email_routing",
            },
          ]
        : [];
    }),
    older,
    now: now(),
    timeZone,
  };
}

const SENT_ID = /^sent_[A-Za-z0-9_-]{1,200}$/;
const FAILED_STATES = new Set(["bounced", "rejected", "suppressed", "failed"]);
/** A complaint comes after delivery: the mail arrived, and was marked as spam. */
const DELIVERED_STATES = new Set(["delivered", "complained"]);

/** How a send stands, from its operation state and its recipients' states. */
function delivery(state: string, recipients: string[]): SentDelivery {
  // A recipient's delivery event shows the provider took the mail, also while the
  // submission's own answer is unknown.
  if (recipients.some((recipient) => FAILED_STATES.has(recipient))) return "failed";
  if (recipients.length && recipients.every((recipient) => DELIVERED_STATES.has(recipient)))
    return "delivered";
  if (state === "unknown" || state === "submitting") return "unknown";
  return "pending";
}

/**
 * Delivery states and first body characters of this principal's sends, by operation ID.
 * The preview is the first chunk of the sent body index (docs/sent-body-search.md).
 */
async function sentDetails(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  operations: string[],
  withDelivery = hasScope(principal, "mail:send"),
) {
  const details = new Map<string, { preview: string | null; delivery: SentDelivery | null }>();
  if (!operations.length) return details;
  const ids = JSON.stringify(operations);
  const statements = [
    env.MAIL_CATALOG.prepare(
      `SELECT c.operation_id,c.text FROM sent_search_chunks c
       JOIN outbound_operations o ON o.operation_id=c.operation_id AND o.principal_id=?
       WHERE c.part='body' AND c.ordinal=0 AND c.operation_id IN (SELECT value FROM json_each(?))`,
    ).bind(principal.id, ids),
  ];
  // Delivery is read only under the scope that shows it, and only where it is shown.
  if (withDelivery)
    statements.push(
      env.MAIL_CATALOG.prepare(
        `SELECT o.operation_id,o.state,json_group_array(r.state) AS recipients FROM outbound_operations o
         LEFT JOIN outbound_recipients r ON r.operation_id=o.operation_id
         WHERE o.principal_id=? AND o.operation_id IN (SELECT value FROM json_each(?))
         GROUP BY o.operation_id`,
      ).bind(principal.id, ids),
    );
  const [chunks, states] = await env.MAIL_CATALOG.batch(statements);
  const previews = new Map(
    (chunks!.results as { operation_id: string; text: string }[]).map((row) => [
      row.operation_id,
      previewText(row.text),
    ]),
  );
  const deliveries = new Map(
    ((states?.results ?? []) as { operation_id: string; state: string; recipients: string }[]).map(
      (row) => [
        row.operation_id,
        delivery(
          row.state,
          (JSON.parse(row.recipients) as (string | null)[]).flatMap((state) =>
            state === null ? [] : [state],
          ),
        ),
      ],
    ),
  );
  for (const operation of operations)
    details.set(operation, {
      preview: previews.get(operation) ?? null,
      delivery: deliveries.get(operation) ?? null,
    });
  return details;
}

async function sent(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  page: string | null,
  timeZone: string,
  now: () => number,
): Promise<SentListResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  if (page !== null && page.length > WEB_MAIL_LIMITS.searchPageCharacters)
    return { status: "page_gone" };
  let result: Awaited<ReturnType<typeof searchMail>>;
  try {
    // The MCP tools' in:sent: this principal's sends and imported sent mail, one row per
    // copy group, newest first.
    result = await searchMail(env, principal, {
      query: "in:sent",
      max_results: WEB_MAIL_LIMITS.sentRows,
      next_page_token: page ?? undefined,
    });
  } catch (error) {
    if (
      error instanceof MailReadError &&
      ["invalid_page_token", "page_query_mismatch"].includes(error.code)
    )
      return { status: "page_gone" };
    throw error;
  }
  const imported = await readMailRows(
    env,
    principal,
    result.emails.flatMap((mail) => (MAIL_ID.test(mail.id) ? [mail.id] : [])),
  );
  const details = await sentDetails(
    env,
    principal,
    result.emails.flatMap((mail) => (SENT_ID.test(mail.id) ? [mail.id.slice(5)] : [])),
  );
  const rows = result.emails.flatMap((mail): SentListRow[] => {
    if (SENT_ID.test(mail.id)) {
      const record = mail as unknown as {
        created_at: number;
        metadata: { subject: string | null; to: string[] };
      };
      const detail = details.get(mail.id.slice(5));
      const to = record.metadata.to;
      return [
        {
          id: mail.id,
          sentAt: new Date(record.created_at).toISOString(),
          to: to[0] === undefined ? null : { address: to[0], others: to.length - 1 },
          subject: record.metadata.subject,
          preview: detail?.preview ?? null,
          imported: false,
          delivery: detail?.delivery ?? null,
        },
      ];
    }
    const row = imported.get(mail.id);
    if (!row) return [];
    const listed = listRow(row);
    return [
      {
        id: listed.id,
        sentAt: listed.receivedAt,
        to: listed.to,
        subject: listed.subject,
        preview: listed.preview,
        imported: true,
        delivery: null,
      },
    ];
  });
  return { status: "ready", rows, older: result.next_page_token, now: now(), timeZone };
}

async function readSent(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  timeZone: string,
  now: () => number,
): Promise<SentPageResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  if (!SENT_ID.test(id)) return { status: "not_found" };
  const operation = id.slice(5);
  let mail: Awaited<ReturnType<typeof getSentMail>>;
  try {
    // Only this principal's own operations; its input.json is checked by its digest.
    mail = await getSentMail({ ...env, EMAIL: undefined as never }, principal, operation);
  } catch (error) {
    if (error instanceof OutboundError && error.code === "send_not_found")
      return { status: "not_found" };
    // Its input.json is missing or not what was sent: a reload cannot bring it back.
    if (error instanceof OutboundError && error.code === "send_content_unavailable")
      return { status: "content_unavailable" };
    throw error;
  }
  // As the list: only what was handed to the provider. A rejected submission, or one that
  // never started, sent nothing.
  if (mail.state !== "accepted" && mail.state !== "unknown") return { status: "not_found" };
  const input = mail.input;
  const source =
    input.payload.text ??
    (input.payload.html === undefined ? undefined : htmlToText(input.payload.html));
  const recipients = hasScope(principal, "mail:send")
    ? (
        await env.MAIL_CATALOG.prepare(
          `SELECT r.address,r.kind,r.state FROM outbound_recipients r
           JOIN outbound_operations o ON o.operation_id=r.operation_id AND o.principal_id=?
           WHERE r.operation_id=? ORDER BY CASE r.kind WHEN 'to' THEN 0 WHEN 'cc' THEN 1 ELSE 2 END,r.address`,
        )
          .bind(principal.id, operation)
          .all<{ address: string; kind: "to" | "cc" | "bcc"; state: string }>()
      ).results
    : null;
  return {
    status: "ready",
    mail: {
      id,
      sentAt: new Date(mail.created_at).toISOString(),
      from: input.from_address,
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      subject: input.subject,
      body:
        source === undefined
          ? null
          : { text: source, from: input.payload.text === undefined ? "html" : "text" },
      attachments: input.payload.attachments.map((attachment) => ({
        name: attachment.filename,
        type: attachment.content_type,
        size: attachment.size,
      })),
      recipients,
      delivery: recipients
        ? delivery(
            mail.state,
            recipients.map((recipient) => recipient.state),
          )
        : null,
    },
    now: now(),
    timeZone,
  };
}

/** Subject, first To address and preview of this principal's sends, by operation ID. */
async function sentRows(env: MailReadEnvironment, principal: MailPrincipal, operations: string[]) {
  const rows = new Map<string, Pick<ConversationRow, "subject" | "to" | "preview">>();
  if (!operations.length) return rows;
  const [{ results }, details] = await Promise.all([
    env.MAIL_CATALOG.prepare(
      `SELECT o.operation_id,o.subject,
         (SELECT MIN(r.address) FROM outbound_recipients r WHERE r.operation_id=o.operation_id AND r.kind='to') AS first_to,
         (SELECT COUNT(*) FROM outbound_recipients r WHERE r.operation_id=o.operation_id AND r.kind='to') AS to_count
       FROM outbound_operations o WHERE o.principal_id=? AND o.operation_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(principal.id, JSON.stringify(operations))
      .all<{
        operation_id: string;
        subject: string | null;
        first_to: string | null;
        to_count: number;
      }>(),
    sentDetails(env, principal, operations, false),
  ]);
  for (const row of results) {
    rows.set(row.operation_id, {
      subject: row.subject,
      to: row.first_to === null ? null : { address: row.first_to, others: row.to_count - 1 },
      preview: details.get(row.operation_id)?.preview ?? null,
    });
  }
  return rows;
}

async function conversation(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  timeZone: string,
  now: () => number,
): Promise<ConversationResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  let found;
  if (SENT_ID.test(id)) {
    found = await readSentConversation(env, principal, id.slice(5));
    if (!found) return { status: "not_found" };
  } else {
    try {
      found = await readMailConversation(env, principal, id);
    } catch (error) {
      if (
        error instanceof MailReadError &&
        ["message_not_found", "message_conflict", "invalid_message_id"].includes(error.code)
      )
        return { status: "not_found" };
      throw error;
    }
  }
  const mailIds = found.members.flatMap((member) => (MAIL_ID.test(member.id) ? [member.id] : []));
  const operations = found.members.flatMap((member) =>
    SENT_ID.test(member.id) ? [member.id.slice(5)] : [],
  );
  const [mail, sends] = await Promise.all([
    readMailRows(env, principal, mailIds),
    sentRows(env, principal, operations),
  ]);
  const rows = found.members.flatMap((member): ConversationRow[] => {
    const current = member.id === id;
    const send = SENT_ID.test(member.id) ? sends.get(member.id.slice(5)) : undefined;
    if (send)
      return [
        { id: member.id, at: member.at, from: null, ...send, sent: true, imported: false, current },
      ];
    const row = mail.get(member.id);
    if (!row) return [];
    const listed = listRow(row);
    return [
      {
        id: member.id,
        at: listed.receivedAt,
        from: listed.from,
        to: null,
        subject: listed.subject,
        preview: listed.preview,
        sent: false,
        imported: row.provenance.source_kind !== "email_routing",
        current,
      },
    ];
  });
  return { status: "ready", rows, truncated: found.truncated, now: now(), timeZone };
}

/** The time zone to show times in: the one Cloudflare derives for the request, or UTC. */
export function requestTimeZone(request: Request): string {
  const zone = (request.cf as { timezone?: unknown } | undefined)?.timezone;
  if (typeof zone !== "string") return "UTC";
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

/** The functions the web client's server code gets for this request's principal. */
export function webMail(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  timeZone: string,
  now: () => number = Date.now,
): WebMail {
  return {
    async list(page, show = "all", direction = "older") {
      try {
        return await list(env, principal, page, show, direction, timeZone, now);
      } catch (error) {
        // A thrown error would reach the browser with its message, which can quote the
        // catalog's rows or SQL. The screen gets a state instead, and the log the name.
        console.error(
          JSON.stringify({
            event: "web_mail_list_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
    async read(id) {
      try {
        return await read(env, principal, id, timeZone, now);
      } catch (error) {
        // As above: a state for the screen, the error's name for the log.
        console.error(
          JSON.stringify({
            event: "web_mail_read_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
    async details(id) {
      try {
        return await mailDetails(env, principal, id, timeZone, now);
      } catch (error) {
        // As above.
        console.error(
          JSON.stringify({
            event: "web_mail_details_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
    async sent(page) {
      try {
        return await sent(env, principal, page, timeZone, now);
      } catch (error) {
        // As above.
        console.error(
          JSON.stringify({
            event: "web_mail_sent_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
    async readSent(id) {
      try {
        return await readSent(env, principal, id, timeZone, now);
      } catch (error) {
        // As above.
        console.error(
          JSON.stringify({
            event: "web_mail_read_sent_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
    async conversation(id) {
      try {
        return await conversation(env, principal, id, timeZone, now);
      } catch (error) {
        // As above.
        console.error(
          JSON.stringify({
            event: "web_mail_conversation_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
    async search(query, page) {
      try {
        return await search(env, principal, query, page, timeZone, now);
      } catch (error) {
        // As above.
        console.error(
          JSON.stringify({
            event: "web_mail_search_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
  };
}
