// Mail for the web client's screens (ADR 0013, docs/web-client.md): the functions the
// Worker binds to the request's principal and hands to the server functions.
import * as v from "valibot";
import { searchMailContent } from "../search/content-search.ts";
import { readCorrespondents } from "../mail/mail-correspondents.ts";
import { readRuleLabels } from "../routing/routing-dispatch-config.ts";
import { labelled, mailOutcome } from "../mail/mail-outcome.ts";
import { cleanFileName } from "./mail-download.ts";
import { partsShownInFrame } from "../mail/mail-html.ts";
import { mayLoadRemoteImages } from "../mail/remote-image-gate.ts";
import { readHandling, readMailHandling } from "./mail-handling.ts";
import { readMailRows } from "../mail/mail-list-rows.ts";
import { readMailHtml } from "../mail/mail-resources.ts";
import { searchMail } from "../search/mail-search.ts";
import { listFilterSql } from "../search/query-parser.ts";
import {
  countProcessingLiveMail,
  listLiveMail,
  readMailReservations,
  readMailPage,
  readMailSender,
} from "./mail-queries.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { type MailReadEnvironment, SENT_ID } from "../shared/mail-record.ts";
import { htmlToText } from "../extraction/html-text.ts";
import {
  readMailConversation,
  readSentConversation,
  sentSummaries,
} from "../mail/mail-conversation.ts";
import { previewText } from "../processing/mail-preview.ts";
import type { NormalizedMail } from "../outbound/outbound-input.ts";
import { sentMessageId, sentRecord } from "../outbound/outbound-sent.ts";
import { OutboundError } from "../outbound/outbound-error.ts";
import { newerSend, waitingSend } from "../outbound/outbound-schedule.ts";
import { whyHeld } from "../push/send-push.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import type { Reservation } from "../extraction/reservation.ts";
import { newestFirst } from "./list-order.ts";
import { listSmsRows, readSms } from "../sms/sms-read.ts";
import {
  MAIL_STATE_LIMITS,
  type MailState,
  safeStateOfMail,
  readsNew,
  safeStateOfSms,
  setMailStateSchema,
  setMailStates,
  stateStart,
  type SetResult,
} from "../mail/mail-state.ts";
import { notifyMailLiveLater, type MailLiveEnvironment } from "../mail/mail-live.ts";
import { extractVerificationCode } from "../extraction/verification-code.ts";
import { codeExpiresAt, codeView, type CodeView } from "../extraction/code-expiry.ts";
import type {
  MailStateAsk,
  SetMailStateResult,
  WebMailState,
  ConversationResult,
  ConversationRow,
  MailListDirection,
  MailListResult,
  MailListRow,
  MailDetailsResult,
  MailHandling,
  MailListKind,
  MailPageResult,
  MailSearchInvalid,
  MailSearchResult,
  MailSearchRow,
  SentDelivery,
  SentListResult,
  SentListRow,
  SentPage,
  SentPageResult,
  SmsPageResult,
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
    bcc: v.fallback(v.array(address), []),
    inReplyTo: text,
  }),
  { subject: null, from: null, to: [], cc: [], bcc: [], inReplyTo: null },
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

// A position in the list: the time and ID of the last row of the page before, a mail
// or an SMS, as base64url JSON. It is the caller's text (the address bar), so it is
// checked.
const positionSchema = v.strictTuple([
  v.pipe(v.string(), v.maxLength(64)),
  v.pipe(
    v.string(),
    v.regex(
      /^(?:mail_[a-zA-Z0-9-]{1,128}|sms_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
    ),
  ),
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

/**
 * Cloudflare's recorded SMTP envelope sender fallback when MIME From headers are absent.
 * Sender-supplied untrusted input, bounded and rendered as text only.
 */
function envelopeSenderFallback(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" || trimmed === "<>" ? null : bounded(trimmed);
}

type Listed = Awaited<ReturnType<typeof listLiveMail>>[number];
/** A mail as a row of the list or of search results shows it. */
function listRow(mail: Listed, at: number, labels: Map<string, string> = new Map()): MailListRow {
  const metadata = v.parse(metadataSchema, mail.metadata);
  const to = addresses(metadata.to);
  return {
    id: mail.id,
    receivedAt: mail.received_at,
    from:
      metadata.from?.name || metadata.from?.address || envelopeSenderFallback(mail.envelope_from),
    to: to[0] === undefined ? null : { address: to[0], others: to.length - 1 },
    subject: metadata.subject,
    preview: mail.preview,
    code: webCode(mail.code, mail.received_at, at),
    signInLink: mail.sign_in_link && {
      url: mail.sign_in_link.url,
      host: mail.sign_in_link.host,
      domain: mail.sign_in_link.domain,
      expiresAt: mail.sign_in_link.expires_at,
      stated: mail.sign_in_link.stated,
      expired: mail.sign_in_link.expired,
    },
    outcome: labelled(mail.routing ? mailOutcome(mail.routing) : null, labels),
    files: mail.files,
    sms: null,
    state: mail.state,
    note: mail.note,
    logo: mail.logo,
  };
}

type ListedSms = Awaited<ReturnType<typeof listSmsRows>>[number];
/** A stored code as the page reads it at `now`: null once 12 hours past its expiry. */
function webCode(
  code: { value: string; display: string; expires_at: number | null; stated: boolean } | null,
  receivedAt: string | null,
  now: number,
) {
  return viewed(
    code &&
      codeView(
        { value: code.value, display: code.display },
        code.expires_at,
        code.stated,
        receivedAt,
        now,
      ),
  );
}
function viewed(code: CodeView | null) {
  return (
    code && {
      value: code.value,
      display: code.display,
      expiresAt: code.expires_at,
      stated: code.stated,
      expired: code.expired,
    }
  );
}
/**
 * The code an SMS asks to type, by the same patterns as a mail's (no subject), with the
 * expiry its text states, read at the time of the request.
 */
function smsCode(body: string, receivedAt: string, now: number) {
  const code = extractVerificationCode("", body, "sms");
  if (code === null) return null;
  const received = Date.parse(receivedAt);
  const stated = Number.isFinite(received) ? codeExpiresAt("", body, received) : null;
  return viewed(
    codeView(
      { value: code.value, display: code.display },
      stated,
      stated !== null,
      receivedAt,
      now,
    ),
  );
}
/** Characters of an SMS's text a row shows; it holds two lines. */
const SMS_PREVIEW_CHARACTERS = 300;
/** An SMS as a row of the list shows it: its sender, its text and how it was handled. */
function smsListRow(sms: ListedSms, at: number, labels: Map<string, string>): MailListRow {
  // By code points, so that no surrogate pair is cut in half.
  const preview = Array.from(sms.text.replace(/\s+/g, " ").trim())
    .slice(0, SMS_PREVIEW_CHARACTERS)
    .join("");
  return {
    id: sms.id,
    receivedAt: sms.received_at,
    from: sms.sender,
    to: null,
    subject: null,
    preview,
    code: smsCode(sms.text, sms.received_at, at),
    signInLink: null,
    outcome: labelled(sms.routing ? mailOutcome(sms.routing) : null, labels),
    files: 0,
    sms: { line: sms.line_number },
    state: sms.state,
    note: sms.note,
    logo: null,
  };
}

async function list(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  page: string | null,
  query: string,
  direction: MailListDirection,
  kind: MailListKind,
  timeZone: string,
  now: () => number,
): Promise<MailListResult> {
  if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
  if (query.length > WEB_MAIL_LIMITS.searchCharacters)
    return { status: "invalid", reason: "operator" };
  const where = listFilterSql(query);
  if (!where) return { status: "invalid", reason: "operator" };
  const at = page === null ? null : position(page);
  if (page !== null && !at) return { status: "page_gone" };
  const upwards = direction === "newer" && at !== null;
  // Each query reads from the position as its own kind sees it (`ListPosition`).
  const mailAt = at && { time: at.time, id: at.id.startsWith("mail_") ? at.id : null };
  const smsAt = at && { time: at.time, id: at.id.startsWith("sms_") ? at.id : null };
  // One more than a page shows, to know whether the list goes on that way. SMS are read
  // beside mail where the sign-in may read them (`sms:read`), and the two merged.
  // The rules' labels are read beside the rows; without them rules show by ID. `kind`
  // leaves one of the two out: SMS alone is an empty list to a sign-in without the scope.
  const [mailRows, smsRows, labels, start, processingCount] = await Promise.all([
    kind === "sms"
      ? []
      : listLiveMail(env, principal, {
          limit: WEB_MAIL_LIMITS.rows + 1,
          before: upwards ? null : mailAt,
          after: upwards ? mailAt : null,
          where: where.mail,
        }),
    kind !== "mail" && hasScope(principal, "sms:read")
      ? listSmsRows(env, principal, {
          limit: WEB_MAIL_LIMITS.rows + 1,
          before: upwards ? null : smsAt,
          after: upwards ? smsAt : null,
          where: where.sms,
        })
      : [],
    readRuleLabels(env),
    canSetState(principal) ? safeStateStart(env) : null,
    page === null && kind !== "sms" && where.showsProcessing
      ? countProcessingLiveMail(env, principal)
      : 0,
  ]);
  const found = [
    ...mailRows.map((row) => ({
      received_at: row.received_at,
      id: row.id,
      row: listRow(row, now(), labels),
    })),
    ...smsRows.map((row) => ({
      received_at: row.received_at,
      id: row.id,
      row: smsListRow(row, now(), labels),
    })),
  ].toSorted((a, b) =>
    newestFirst({ time: a.received_at, id: a.id }, { time: b.received_at, id: b.id }),
  );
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
    rows: mails.map((mail) => mail.row),
    // Downwards from a newer page, older mail always follows its last row; upwards, only
    // while rows remained beyond the page. A page that found nothing keeps the position.
    older: upwards ? (of(last) ?? page) : more ? of(last) : null,
    // A position came from a row, so mail is above it even when nothing is below; an
    // upward read stops once it has reached the newest mail.
    newer: upwards ? (more ? of(first) : null) : at ? (of(first) ?? page) : null,
    now: now(),
    timeZone,
    stateChange: canSetState(principal) ? { start } : null,
    processingCount,
  };
}

/** No such mail, no mail ID at all, or two sources sharing the ID. */
const noSuchMail = (error: unknown) =>
  error instanceof MailReadError &&
  ["message_not_found", "invalid_message_id", "message_conflict"].includes(error.code);

/** The longest envelope sender shown; SMTP allows 256 octets of path. */
const ENVELOPE_CHARACTERS = 320;

/** An envelope address as the page shows it: its first characters, as Cloudflare gave it. */
function bounded(value: string | null): string | null {
  return value === null ? null : [...value].slice(0, ENVELOPE_CHARACTERS).join("");
}

/**
 * The envelope recipient the mail page shows beside the headers: only when no To, Cc or
 * Bcc address is it, so a mail sent to the address it arrived at shows no extra line. A
 * mail Gmail forwarded to fumi arrived at fumi's own address: nothing to show.
 */
function deliveredTo(
  mail: { envelope_to: string | null; relayed: boolean },
  metadata: { to: Addresses; cc: Addresses; bcc: Addresses },
): string | null {
  const to = mail.envelope_to?.trim() ?? "";
  if (mail.relayed || to === "") return null;
  const named = [metadata.to, metadata.cc, metadata.bcc]
    .flatMap((field) => addresses(field))
    .map((entry) => entry.toLowerCase());
  return named.includes(to.toLowerCase()) ? null : bounded(to);
}
/** The most Reply-To addresses shown; a mail names one or two. */
const REPLY_TO_ADDRESSES = 10;

async function mailDetails(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  timeZone: string,
  now: () => number,
): Promise<MailDetailsResult> {
  if (id.startsWith("sms_")) {
    if (!hasScope(principal, "sms:read")) return { status: "not_allowed" };
    // The handling is all there is, so a failed read is not `ready`: the sheet offers
    // to try again.
    try {
      const handled = await readHandling(env, principal, id);
      return { status: "ready", sender: null, handling: handled, now: now(), timeZone };
    } catch (error) {
      if (noSuchMail(error)) return { status: "not_found" };
      throw error;
    }
  }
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
      envelopeTo: bounded(sender.envelope_to),
      relayed: sender.relayed,
      auth: auth && { found: auth.found, results: auth.results, server: auth.server },
      bimi: sender.bimi,
      smime: sender.smime,
    },
    handling,
    now: now(),
    timeZone,
  };
}

/** The page's view of a state: the stored fields and whether the buttons may change it. */
function webState(
  state: MailState | null,
  canChange: boolean,
  canReopen: boolean,
): WebMailState | null {
  return (
    state && {
      value: state.value,
      at: state.at,
      actor: state.actor,
      note: state.note,
      changes: state.changes,
      canChange,
      canReopen,
    }
  );
}

/** Whether the sign-in may change states: as set_mail_state requires. */
function canSetState(principal: MailPrincipal) {
  return hasScope(principal, "mail:read") && hasScope(principal, "mail:state");
}

/** The state start time, or null when it cannot be read (the page then offers no To do). */
async function safeStateStart(env: MailReadEnvironment) {
  try {
    return await stateStart(env);
  } catch {
    return null;
  }
}

/** How many of the items asked for at once are set side by side. */
const STATES_AT_ONCE = 10;

/**
 * Done, Keep or Back to To do from the web client, on one item or on several
 * (docs/mail-state.md#the-web-client). Each is set on its own, so that one that fails says
 * nothing of the rest.
 */
async function setStates(
  env: MailReadEnvironment & MailLiveEnvironment,
  principal: MailPrincipal,
  asks: MailStateAsk[],
): Promise<SetMailStateResult[]> {
  const all = (status: "not_allowed" | "invalid") => asks.map(() => ({ status }));
  if (!canSetState(principal)) return all("not_allowed");
  if (asks.length > MAIL_STATE_LIMITS.ids) return all("invalid");
  const answers: SetMailStateResult[] = [];
  for (let from = 0; from < asks.length; from += STATES_AT_ONCE)
    answers.push(
      // oxlint-disable-next-line no-await-in-loop -- A few at a time.
      ...(await Promise.all(
        asks.slice(from, from + STATES_AT_ONCE).map((ask) => setOneState(env, principal, ask)),
      )),
    );
  // A write whose answer was lost may have been made.
  if (answers.some(({ status }) => status === "changed" || status === "unavailable"))
    notifyMailLiveLater(env);
  return answers;
}

async function setOneState(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  { id, state, expected, note }: MailStateAsk,
): Promise<SetMailStateResult> {
  const input = v.safeParse(setMailStateSchema, {
    ids: [id],
    state,
    expected_state: expected,
    // Replaced by `web` below; the schema needs a valid name here.
    actor: "web-client",
    ...(note === null ? {} : { note }),
  });
  if (!input.success) return { status: "invalid" };
  try {
    const { results } = await setMailStates(env, principal, input.output, { actor: "web" });
    return answerOf(results[0]!);
  } catch (error) {
    if (error instanceof MailReadError)
      return { status: error.code === "forbidden" ? "not_allowed" : "invalid" };
    // A thrown error would reach the browser with its message, which can quote the
    // catalog's rows or SQL. The screen gets a state instead, and the log the name.
    console.error(
      JSON.stringify({
        event: "web_mail_set_state_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return { status: "unavailable" };
  }
}

function answerOf(result: SetResult): SetMailStateResult {
  if (result.error === "state_mismatch") return { status: "mismatch" };
  if (result.error === "forbidden") return { status: "not_allowed" };
  if (result.error === "before_start") return { status: "invalid" };
  if (result.error !== undefined) return { status: "not_found" };
  return { status: "changed", state: result.state };
}

/** The mail's reservations, or none when they cannot be read: the mail opens without them. */
async function safeReservations(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  timeZone: string,
): Promise<Reservation[]> {
  try {
    return await readMailReservations(env, principal, id, timeZone);
  } catch (error) {
    // No such mail is the page's own answer, given by the reads beside this one.
    if (!noSuchMail(error))
      console.error(
        JSON.stringify({
          event: "mail_reservations_read_failed",
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
    return [];
  }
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
  let html: Awaited<ReturnType<typeof readMailHtml>>;
  let reservations: Reservation[];
  let state: MailState | null;
  let remoteImages: boolean;
  let start: string | null;
  try {
    [mail, labels, html, reservations, state, remoteImages, start] = await Promise.all([
      readMailPage(env, principal, id),
      readRuleLabels(env),
      readMailHtml(env, principal, id, { withImagePartsOnly: true }),
      safeReservations(env, principal, id, timeZone),
      safeStateOfMail(env, id),
      mayLoadRemoteImages(env, id),
      safeStateStart(env),
    ]);
  } catch (error) {
    if (noSuchMail(error)) return { status: "not_found" };
    throw error;
  }
  // The images the frame shows from the mail's own parts are not listed again (owner,
  // 2026-12-11 17:05 UTC). HTML the cleaner cannot read shows as text, without them.
  const inFrame =
    html && MAIL_ID.test(mail.id)
      ? await partsShownInFrame(html.html, mail.id, html.inline).catch(() => new Set<number>())
      : new Set<number>();
  const metadata = v.parse(metadataSchema, mail.metadata);
  return {
    status: "ready",
    mail: {
      id: mail.id,
      receivedAt: mail.received_at,
      from: fromField(metadata.from),
      to: addresses(metadata.to),
      cc: addresses(metadata.cc),
      bcc: addresses(metadata.bcc),
      deliveredTo: deliveredTo(mail, metadata),
      subject: metadata.subject,
      answers: Boolean(metadata.inReplyTo?.trim()),
      code: webCode(mail.code, mail.received_at, now()),
      signIn: mail.sign_in && {
        candidates: mail.sign_in.candidates.map(({ url, host, label, words, offered }) => ({
          url,
          host,
          label,
          words,
          offered,
        })),
        crossDevice: mail.sign_in.cross_device,
        domain: mail.sign_in.domain,
        addressed: mail.sign_in.addressed,
        expiresAt: mail.sign_in.expires_at,
        stated: mail.sign_in.stated,
        expired: mail.sign_in.expired,
      },
      // The same answer as for its images (`mayLoadRemoteImages`): mail treated as spam, or
      // still waiting for routing, is given no block that reads like fumi's own words.
      reservations: remoteImages ? reservations : [],
      outcome: labelled(mail.routing ? mailOutcome(mail.routing) : null, labels),
      logo: mail.logo,
      state: webState(state, canSetState(principal), readsNew(mail.received_at, start)),
      body: mail.body,
      html: mail.html,
      remoteImagesHeld: mail.html && !remoteImages,
      attachments: mail.attachments.flatMap((entry) => {
        const {
          index,
          image,
          pdf,
          filename,
          mime_type: type,
          size,
        } = v.parse(attachmentSchema, entry);
        if (index !== null && inFrame.has(index)) return [];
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
const OPERATOR =
  /^(?:(?:from|to|subject|after|before|has|in|is|outcome|rfc822msgid):.|-outcome:.|-is:(?:[Ss][Pp][Aa][Mm]|"[Ss][Pp][Aa][Mm]")$)/;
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
  const [mails, labels, start] = await Promise.all([
    readMailRows(
      env,
      principal,
      found.flatMap((entry) => entry.ids),
    ),
    readRuleLabels(env),
    canSetState(principal) ? safeStateStart(env) : null,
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
              ...listRow(mail, now(), labels),
              excerpt,
              imported: mail.provenance.source_kind !== "email_routing",
              // As they are saved; a file without a name adds nothing to look for.
              fileNames: mail.file_names.flatMap((name) => cleanFileName(name) ?? []),
            },
          ]
        : [];
    }),
    older,
    now: now(),
    timeZone,
    stateChange: canSetState(principal) ? { start } : null,
  };
}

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
    const listed = listRow(row, now());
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

async function smsPage(
  env: MailReadEnvironment,
  principal: MailPrincipal,
  id: string,
  timeZone: string,
  now: () => number,
): Promise<SmsPageResult> {
  if (!hasScope(principal, "sms:read")) return { status: "not_allowed" };
  let sms: Awaited<ReturnType<typeof readSms>>;
  let state: MailState | null;
  let start: string | null;
  try {
    [sms, state, start] = await Promise.all([
      readSms(env, principal, id),
      safeStateOfSms(env, id),
      safeStateStart(env),
    ]);
  } catch (error) {
    if (noSuchMail(error)) return { status: "not_found" };
    throw error;
  }
  return {
    status: "ready",
    sms: {
      id: sms.id,
      sender: sms.sender,
      line: sms.line_number,
      receivedAt: sms.received_at,
      text: sms.text,
      code: smsCode(sms.text, sms.received_at, now()),
      outcome: sms.routing_outcome,
      state: webState(state, canSetState(principal), readsNew(sms.received_at, start)),
    },
    now: now(),
    timeZone,
  };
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
  const context = { ...env, EMAIL: undefined as never };
  // One that waits or was held is nobody's to see but who can take it back.
  const waits = hasScope(principal, "mail:send")
    ? await waitingSend(context, principal, operation)
    : null;
  if (waits)
    return waits.mail === null
      ? { status: "content_unavailable" }
      : {
          status: "ready",
          mail: {
            ...sentPage(id, waits.send_at, waits.mail),
            notSent:
              waits.state === "scheduled"
                ? { state: "scheduled", why: null }
                : { state: "held", why: whyHeld(waits.failure_code) },
            newer: waits.newer && `sent_${waits.newer}`,
          },
          now: now(),
          timeZone,
        };
  let mail: Awaited<ReturnType<typeof sentRecord>>;
  try {
    // Only this principal's own operations; its input.json is checked by its digest.
    mail = await sentRecord(context, principal, operation);
  } catch (error) {
    if (error instanceof OutboundError && error.code === "send_not_found")
      return { status: "not_found" };
    // Its input.json is missing or not what was sent: a reload cannot bring it back.
    if (error instanceof OutboundError && error.code === "send_content_unavailable")
      return { status: "content_unavailable" };
    throw error;
  }
  const { input } = mail;
  const { state } = mail.operation;
  // One that never started. A refused one is not in the list, but its push opens it here.
  if (state === "prepared") return { status: "not_found" };
  const page = sentPage(id, mail.operation.created_at, input);
  const newer = hasScope(principal, "mail:send")
    ? await newerSend(context, principal, operation)
    : null;
  page.newer = newer && `sent_${newer}`;
  if (state === "rejected")
    return {
      status: "ready",
      mail: { ...page, notSent: { state: "refused", why: null } },
      now: now(),
      timeZone,
    };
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
      ...page,
      followUp: sentMessageId(mail.operation) !== null,
      recipients,
      delivery: recipients
        ? delivery(
            state,
            recipients.map((recipient) => recipient.state),
          )
        : null,
    },
    now: now(),
    timeZone,
  };
}

/** What the page of a send shows of its message, as it was composed. */
function sentPage(id: string, at: number, input: NormalizedMail): SentPage {
  const { text: plain, html, attachments } = input.payload;
  const source = plain ?? (html === undefined ? undefined : htmlToText(html));
  return {
    id,
    sentAt: new Date(at).toISOString(),
    notSent: null,
    newer: null,
    followUp: false,
    from: input.from_address,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    body:
      source === undefined ? null : { text: source, from: plain === undefined ? "html" : "text" },
    attachments: attachments.map((attachment) => ({
      name: attachment.filename,
      type: attachment.content_type,
      size: attachment.size,
    })),
    recipients: null,
    delivery: null,
  };
}

/** Subject, first To address and preview of this principal's sends, by operation ID. */
async function sentRows(env: MailReadEnvironment, principal: MailPrincipal, operations: string[]) {
  const rows = new Map<string, Pick<ConversationRow, "subject" | "to" | "preview">>();
  if (!operations.length) return rows;
  const [summaries, details] = await Promise.all([
    sentSummaries(env, principal, operations),
    sentDetails(env, principal, operations, false),
  ]);
  for (const [operation, send] of summaries)
    rows.set(operation, {
      subject: send.subject,
      to: send.to,
      preview: details.get(operation)?.preview ?? null,
    });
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
    const listed = listRow(row, now());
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
  env: MailReadEnvironment & MailLiveEnvironment,
  principal: MailPrincipal,
  timeZone: string,
  now: () => number = Date.now,
): WebMail {
  return {
    async list(page, query = "", direction = "older", kind = "all") {
      try {
        return await list(env, principal, page, query, direction, kind, timeZone, now);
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
    async readSms(id) {
      try {
        return await smsPage(env, principal, id, timeZone, now);
      } catch (error) {
        // As above.
        console.error(
          JSON.stringify({
            event: "web_sms_read_failed",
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
    async correspondents(field) {
      if (!hasScope(principal, "mail:read")) return { status: "not_allowed" };
      try {
        return { status: "ready", rows: await readCorrespondents(env, field) };
      } catch (error) {
        // As above.
        console.error(
          JSON.stringify({
            event: "web_mail_correspondents_failed",
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        return { status: "unavailable" };
      }
    },
    async setState(id, state, expected, note) {
      const [answer] = await setStates(env, principal, [{ id, state, expected, note }]);
      return answer!;
    },
    setStates: (asks) => setStates(env, principal, asks),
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
