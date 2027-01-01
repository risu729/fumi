// Writing mail in the web client (ADR 0030, docs/web-client.md "Writing"): drafts and sends
// are those of the MCP tools (src/outbound/), checked against the request's principal. Nothing a mail
// says decides who gets an answer without the owner: its addresses only fill the fields.
import { waitUntil } from "cloudflare:workers";
import * as v from "valibot";
import { htmlToText } from "../extraction/html-text.ts";
import { mailAddress } from "../shared/mail-address.ts";
import { resolveMailRawKey } from "../mail/mail-rows.ts";
import { readMailSender } from "./mail-queries.ts";
import { inboundMessageId, type MailReadEnvironment, SENT_ID } from "../shared/mail-record.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import type { MailLiveEnvironment } from "../mail/mail-live.ts";
import { forwardSubject, replySubject } from "../outbound/outbound-compose.ts";
import { controlFree, truncateBytes } from "../shared/plain-text.ts";
import {
  cancelScheduledSend,
  dispatchUndoable,
  scheduleSend,
  sendWithUndo,
  UNDO_SECONDS,
  againDraft,
  DRAFT_WAITS_SQL,
  newerSend,
  waitingSend,
  waitingSends,
} from "../outbound/outbound-schedule.ts";
import { ownFiles, uploadFile } from "../outbound/outbound-attachments.ts";
import {
  createDraftAs,
  deleteDraft,
  draftedInput,
  getDraft,
  updateDraft,
} from "../outbound/outbound-drafts.ts";
import {
  type DraftInput,
  type NormalizedMail,
  replyHeaders,
  type OutboundContext,
} from "../outbound/outbound-input.ts";
import { getSentMail, sentMessageId, sentRecord } from "../outbound/outbound-sent.ts";
import { getSendStatus } from "../outbound/outbound-submission.ts";
import { OutboundError } from "../outbound/outbound-error.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import { whyHeld } from "../push/send-push.ts";
import type {
  DraftAuthor,
  DraftRevision,
  DraftRow,
  ReviseResult,
  SendDraftResult,
  SendOutcome,
  WaitingRow,
  WebWrite,
  WriteOpening,
  WriteRefusal,
  WriteSource,
  Written,
  WrittenFile,
} from "./web-context.ts";

export type WebWriteEnvironment = MailReadEnvironment &
  MailLiveEnvironment &
  OutboundContext & { MAIL_GRANTS: string };

export const WEB_WRITE_LIMITS = {
  /** Drafts one list shows. */
  drafts: 50,
  /** Mails held, and as many waiting for their time, that one list shows. */
  waiting: 50,
  /** Addresses offered to send from. */
  senders: 20,
  /** Characters of a draft's text its row shows. */
  previewCharacters: 160,
} as const;

const text = v.fallback(v.nullable(v.string()), null);
const address = v.fallback(
  v.nullable(v.object({ name: v.optional(text, null), address: text })),
  null,
);
const people = v.fallback(v.array(address), []);
/** The header fields of a mail that fill the fields of its answer. */
const headersSchema = v.fallback(
  v.object({ subject: text, from: address, to: people, cc: people, replyTo: people }),
  { subject: null, from: null, to: [], cc: [], replyTo: [] },
);
/** The addresses fumi can send to, each once. */
function usable(entries: v.InferOutput<typeof people>, but: string[] = []): string[] {
  const seen = new Set(but.map((one) => one.toLowerCase()));
  return entries.flatMap((entry) => {
    const found = entry?.address ? mailAddress(entry.address.trim()) : null;
    if (found === null || seen.has(found.toLowerCase())) return [];
    seen.add(found.toLowerCase());
    return [found];
  });
}

const DRAFT_ID = /^draft_[A-Za-z0-9_-]{1,150}$/;
/** An ID that the browser chose (web/draft-keeper.ts). */
const NEW_DRAFT_ID = /^draft_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OPERATION_ID = /^send_[A-Za-z0-9_-]{1,150}$/;

const mayWrite = (principal: MailPrincipal) =>
  (["mail:read", "mail:draft", "mail:send"] as const).every((scope) => hasScope(principal, scope));

/** This address as the principal's grant has it, when it may send from it
 * (src/outbound/outbound-input.ts checks that again, letter for letter, at every save and
 * send); else null. */
function ownOf(principal: MailPrincipal, one: string): string | null {
  const value = one.toLowerCase();
  const domain = value.slice(value.lastIndexOf("@") + 1);
  return (
    principal.fromAddresses.find((own) => own.toLowerCase() === value) ??
    ((principal.fromDomains ?? []).some((own) => own.toLowerCase() === domain) ? one : null)
  );
}

/** The addresses this principal last sent from, then those other mail was sent from, that it may
 * use, then the ones its grant names. */
async function senders(env: WebWriteEnvironment, principal: MailPrincipal): Promise<string[]> {
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT from_address FROM outbound_operations WHERE state<>'rejected'
      GROUP BY from_address
      ORDER BY MAX(principal_id=?) DESC,MAX(iif(principal_id=?,created_at,NULL)) DESC,
        MAX(created_at) DESC LIMIT ?`,
  )
    .bind(principal.id, principal.id, WEB_WRITE_LIMITS.senders)
    .all<{ from_address: string }>();
  const found = [...results.map((row) => row.from_address), ...principal.fromAddresses];
  return [...new Set(found)]
    .filter((one) => ownOf(principal, one) !== null)
    .slice(0, WEB_WRITE_LIMITS.senders);
}

const EMPTY: Written = {
  from: "",
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  text: "",
  html: null,
  files: [],
  about: null,
  quote: true,
  originals: false,
  replyTo: null,
};

/** The draft last kept that answers or forwards this mail and has not been sent. */
async function draftAbout(
  env: WebWriteEnvironment,
  field: "reply_message_id" | "forward_message_id",
  rawKey: string,
): Promise<string | null> {
  return env.MAIL_CATALOG.prepare(
    `SELECT d.draft_id FROM outbound_drafts d WHERE
      json_extract(d.input_json,'$.${field}')=? AND ${NOT_SENT} ORDER BY d.updated_at DESC LIMIT 1`,
  )
    .bind(rawKey)
    .first<string>("draft_id");
}

/** A draft whose current revision has not been handed over, and does not wait to be. */
const NOT_SENT = `NOT EXISTS (SELECT 1 FROM outbound_operations o WHERE o.draft_id=d.draft_id AND o.draft_revision=d.revision AND o.state<>'rejected')
  AND NOT EXISTS (SELECT 1 FROM outbound_schedules q WHERE q.draft_id=d.draft_id AND q.draft_revision=d.revision AND q.state='scheduled')`;

/** The answer that was begun, when it is Reply to all's: nobody is missing from it. */
async function openedForAll(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  begun: string,
  everyone: string[],
): Promise<WriteOpening | null> {
  const opening = await openDraft(env, principal, begun);
  if (opening.status !== "ready") return opening;
  const { to, cc, bcc } = opening.written;
  const there = new Set([...to, ...cc, ...bcc].map((one) => one.toLowerCase()));
  return everyone.every((one) => there.has(one.toLowerCase())) ? opening : null;
}

/** A follow-up on a mail that fumi sent: to whom that went, from the address it came from. */
async function followUp(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  kind: "reply" | "replyAll",
  id: string,
): Promise<WriteOpening> {
  const begun = await draftAbout(env, "reply_message_id", id);
  if (begun && kind === "reply") return openDraft(env, principal, begun);
  const [{ operation, input }, own, about] = await Promise.all([
    sentRecord(env, principal, id.slice(5)),
    senders(env, principal),
    aboutMail(env, principal, id),
  ]);
  if (begun) {
    const opening = await openedForAll(env, principal, begun, [...input.to, ...input.cc]);
    if (opening) return opening;
  }
  if (sentMessageId(operation) === null) throw new OutboundError("reply_headers_unavailable");
  return {
    status: "ready",
    draft: null,
    authors: null,
    written: {
      ...EMPTY,
      from: ownOf(principal, input.from_address) ?? own[0] ?? "",
      to: input.to,
      cc: kind === "replyAll" ? input.cc : [],
      subject: replySubject("", { subject: input.subject }),
      about: { how: "reply", id },
    },
    senders: own,
    about,
    failed: [],
  };
}

/** The addresses among these that the last mail to them did not reach. */
async function unreached(env: WebWriteEnvironment, { to, cc, bcc }: Written): Promise<string[]> {
  const everyone = [...to, ...cc, ...bcc];
  if (!everyone.length) return [];
  // CROSS JOIN: from the few that failed (outbound_recipients_failed), not from all that was
  // ever sent. A mail that was refused whole says nothing about an address.
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT DISTINCT lower(r.address) AS address FROM outbound_recipients r
      CROSS JOIN outbound_operations o ON o.operation_id=r.operation_id
      WHERE r.state IN ('bounced','rejected','suppressed','failed')
        AND lower(r.address) IN (SELECT value FROM json_each(?))
        AND o.state<>'rejected'
        AND NOT EXISTS (SELECT 1 FROM outbound_operations l
          JOIN outbound_recipients n ON n.operation_id=l.operation_id
          WHERE l.created_at>o.created_at
            AND l.state<>'rejected' AND lower(n.address)=lower(r.address))`,
  )
    .bind(JSON.stringify(everyone.map((one) => one.toLowerCase())))
    .all<{ address: string }>();
  const failed = new Set(results.map(({ address: one }) => one));
  return everyone.filter((one) => failed.has(one.toLowerCase()));
}
/** A recipient whom a mail did not reach (docs/web-client.md, "Sent"). */
const FAILED = new Set(["bounced", "rejected", "suppressed", "failed"]);

async function openMail(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  kind: "reply" | "replyAll" | "forward",
  id: string,
): Promise<WriteOpening> {
  if (SENT_ID.test(id)) {
    if (kind === "forward") return { status: "not_found" };
    return followUp(env, principal, kind, id);
  }
  const rawKey = await resolveMailRawKey(env, principal, id);
  const how = kind === "forward" ? "forward" : "reply";
  // One that was begun is gone on with, whoever began it; Reply to all looks at it below.
  const begun = await draftAbout(env, `${how}_message_id` as const, rawKey);
  if (begun && kind !== "replyAll") return openDraft(env, principal, begun);
  const [sender, own, about] = await Promise.all([
    readMailSender(env, principal, id),
    senders(env, principal),
    aboutMail(env, principal, rawKey),
  ]);
  // Said before it is written, not as it is saved: nothing can answer a mail without an ID.
  if (how === "reply") replyHeaders(sender.metadata ?? {});
  const mail = v.parse(headersSchema, sender.metadata);
  const mine = (one: string) => ownOf(principal, one) !== null;
  const from = usable([mail.from])[0];
  const to = usable(mail.to);
  const cc = usable(mail.cc);
  // It goes out from the address that the mail came to: the envelope's, which is the
  // forwarding address for mail that Gmail passed on, else one its header names.
  const came = sender.relayed || !sender.envelope_to ? null : mailAddress(sender.envelope_to);
  const written: Written = {
    ...EMPTY,
    from:
      [from, came, ...to, ...cc]
        .map((one) => (one ? ownOf(principal, one) : null))
        .find((one) => one !== null) ??
      own[0] ??
      "",
    about: { how, id },
  };
  const parent = { subject: mail.subject ?? "" };
  if (how === "forward") {
    written.subject = forwardSubject("", parent);
    written.originals = true;
  } else {
    written.subject = replySubject("", parent);
    const answers = usable(mail.replyTo);
    // An answer to one's own mail goes to whom that went.
    written.to = from && mine(from) ? to : answers.length ? answers : from ? [from] : [];
    if (kind === "replyAll")
      written.cc = usable([...mail.to, ...mail.cc], written.to).filter((one) => !mine(one));
    if (begun) {
      const everyone = [...written.to, ...written.cc];
      const opening = await openedForAll(env, principal, begun, everyone);
      if (opening) return opening;
    }
  }
  return { status: "ready", draft: null, authors: null, written, senders: own, about, failed: [] };
}

/** Who wrote a mail, or whom it went to when fumi sent it, and every file that would go with
 * it: also those its page leaves out, as an image its HTML shows. */
async function aboutMail(env: WebWriteEnvironment, principal: MailPrincipal, key: string) {
  if (SENT_ID.test(key)) {
    const { input } = await getSentMail(env, principal, key.slice(5));
    return {
      who: input.to[0] ?? null,
      files: input.payload.attachments.map(({ filename, size }) => ({ name: filename, size })),
    };
  }
  const row = await env.MAIL_CATALOG.prepare(
    "SELECT metadata_json,attachments_json FROM mail_extractions WHERE raw_key=? AND status='complete'",
  )
    .bind(key)
    .first<{ metadata_json: string; attachments_json: string }>();
  if (!row) return { who: null, files: [] };
  const { from } = v.parse(headersSchema, JSON.parse(row.metadata_json));
  return {
    who: from?.name || from?.address || null,
    files: v.parse(partsSchema, JSON.parse(row.attachments_json)).map(({ filename, size }) => ({
      name: filename || "Unnamed file",
      size,
    })),
  };
}
const partsSchema = v.array(v.object({ filename: text, size: v.number() }));

const authorFor = (principal: MailPrincipal, id: string): DraftAuthor =>
  id === principal.id ? "you" : id.startsWith("service:") ? "agent" : "other";

async function openDraft(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  id: string,
): Promise<WriteOpening> {
  const [{ draft_id, revision, input, created_by, updated_by }, own] = await Promise.all([
    getDraft(env, principal, id),
    senders(env, principal),
  ]);
  const key = input.reply_message_id ?? input.forward_message_id;
  const source =
    key === undefined || SENT_ID.test(key)
      ? null
      : await env.MAIL_CATALOG.prepare("SELECT external_id FROM archive_sources WHERE raw_key=?")
          .bind(key)
          .first<string>("external_id");
  const mail = key === undefined ? null : source === null ? key : inboundMessageId(source);
  const how = input.forward_message_id === undefined ? "reply" : "forward";
  const { text: body, html, attachments = [] } = input.payload;
  return {
    status: "ready",
    draft: { id: draft_id, revision },
    authors: {
      created: authorFor(principal, created_by),
      changed: authorFor(principal, updated_by),
    },
    written: {
      from: input.from_address ?? "",
      to: input.to,
      cc: input.cc ?? [],
      bcc: input.bcc ?? [],
      subject: input.subject,
      // What most recipients see, when an agent wrote both.
      text: html ? htmlToText(html) : (body ?? ""),
      html: html ?? null,
      files: await filesOf(env, attachments),
      about: mail === null ? null : { how, id: mail },
      quote: input.quote !== false,
      originals: input.include_attachments ?? how === "forward",
      replyTo: input.reply_to ?? null,
    },
    senders: own,
    // The mail may be gone since; the draft is still worth showing.
    about:
      key === undefined || mail === null
        ? null
        : await aboutMail(env, principal, key).catch(nothingAbout),
    failed: [],
  };
}
const nothingAbout = () => ({ who: null, files: [] });

async function filesOf(
  env: WebWriteEnvironment,
  attachments: { attachment_id: string; sha256: string }[],
): Promise<WrittenFile[]> {
  if (!attachments.length) return [];
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT attachment_id,filename,size FROM outbound_attachments
      WHERE attachment_id IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(attachments.map((one) => one.attachment_id)))
    .all<{ attachment_id: string; filename: string; size: number }>();
  const known = new Map(results.map((row) => [row.attachment_id, row]));
  return attachments.map(({ attachment_id: id, sha256 }) => ({
    id,
    sha256,
    name: known.get(id)?.filename ?? id,
    size: known.get(id)?.size ?? 0,
  }));
}

/** What is written, as the draft of the tools holds it. */
async function drafted(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  written: Written,
): Promise<DraftInput> {
  const { about } = written;
  const parent =
    about === null
      ? null
      : SENT_ID.test(about.id)
        ? about.id
        : await resolveMailRawKey(env, principal, about.id);
  return {
    from_address: written.from,
    to: written.to,
    cc: written.cc,
    bcc: written.bcc,
    subject: written.subject,
    payload: {
      text: written.text,
      // Its text is what the screen showed: HTML that says something else would go unseen.
      ...(written.html === null || htmlToText(written.html) !== written.text
        ? {}
        : { html: written.html }),
      attachments: written.files.map(({ id, sha256 }) => ({ attachment_id: id, sha256 })),
    },
    ...(written.replyTo === null ? {} : { reply_to: written.replyTo }),
    ...(about === null || parent === null
      ? {}
      : {
          include_attachments: written.originals,
          ...(about.how === "reply"
            ? { reply_message_id: parent, quote: written.quote }
            : { forward_message_id: parent }),
        }),
  };
}

async function save(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  draft: DraftRevision,
  written: Written,
  lost: Written[],
) {
  const input = await drafted(env, principal, written);
  if (draft.revision === 0) {
    if (!NEW_DRAFT_ID.test(draft.id)) throw new OutboundError("draft_not_found");
    const saved = await createDraftAs(env, principal, input, draft.id);
    if (saved) return { status: "saved", draft: { id: draft.id, revision: 1 } } as const;
  }
  try {
    // One that was there already: the answer to its first save was lost.
    const revision = draft.revision || 1;
    const saved = await updateDraft(env, principal, draft.id, revision, input);
    return { status: "saved", draft: { id: draft.id, revision: saved.revision } } as const;
  } catch (error) {
    if (!(error instanceof OutboundError) || error.code !== "draft_conflict") throw error;
    // The answer to an earlier save may have been lost: then that is what is there.
    const there = await getDraft(env, principal, draft.id);
    const stored = JSON.stringify(there.input);
    const holds = async (one: DraftInput) =>
      JSON.stringify(await draftedInput(env, principal, one)) === stored;
    if (await holds(input))
      return { status: "saved", draft: { id: draft.id, revision: there.revision } } as const;
    for (const one of lost.slice(-LOST_SAVES))
      // oxlint-disable-next-line no-await-in-loop -- Three at most, and rarely any.
      if (await holds(await drafted(env, principal, one))) {
        // oxlint-disable-next-line no-await-in-loop -- See above.
        const saved = await updateDraft(env, principal, draft.id, there.revision, input);
        return { status: "saved", draft: { id: draft.id, revision: saved.revision } } as const;
      }
    throw error;
  }
}
/** As many as web/draft-keeper.ts remembers. */
const LOST_SAVES = 3;

async function send(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  key: string,
  draft: DraftRevision,
  dispatch: (operation: string) => void,
  at: string | null,
): Promise<SendDraftResult> {
  const { operation_id: operation, state } = await (at === null
    ? sendWithUndo(env, principal, key, draft)
    : scheduleSend(env, principal, key, at, { draft }));
  if (state === "scheduled") {
    if (at !== null) return { status: "scheduled", operation };
    dispatch(operation);
    return { status: "waiting", operation, seconds: UNDO_SECONDS };
  }
  // Asked again with the key of one that is over.
  const outcome = OUTCOMES[state] ?? "unknown";
  return { status: outcome === "waiting" ? "unknown" : outcome };
}

const OUTCOMES: Record<string, SendOutcome> = {
  scheduled: "waiting",
  accepted: "sent",
  unknown: "unknown",
  cancelled: "failed",
  needs_review: "failed",
  rejected: "failed",
};

/** The draft with this ID, when there is still one. */
async function draftThere(env: WebWriteEnvironment, principal: MailPrincipal, id: string | null) {
  if (id === null) return null;
  try {
    return (await getDraft(env, principal, id)).draft_id;
  } catch (error) {
    if (error instanceof OutboundError && error.code === "draft_not_found") return null;
    throw error;
  }
}

/** The drafts that were made of a send to send it again, and what was sent of them, each the
 * last first. A draft's ID ends with the places of its recipients among those of the send, as
 * the bits of a hexadecimal number: the owner may have put another address in it since. */
async function madeOf(env: WebWriteEnvironment, operation: string) {
  const range = [againDraft(operation), `${againDraft(operation)}g`];
  const [drafts, sends] = await env.MAIL_CATALOG.withSession("first-primary").batch<{
    draft_id: string;
    operation_id: string;
  }>([
    env.MAIL_CATALOG.prepare(
      `SELECT draft_id FROM outbound_drafts
        WHERE draft_id>=? AND draft_id<? ORDER BY created_at DESC`,
    ).bind(...range),
    env.MAIL_CATALOG.prepare(
      `SELECT draft_id,operation_id FROM (
        SELECT draft_id,operation_id,created_at FROM outbound_operations
          WHERE draft_id>=?1 AND draft_id<?2
            AND state NOT IN ('rejected','prepared')
        UNION ALL SELECT q.draft_id,q.operation_id,q.created_at FROM outbound_schedules q
          WHERE q.draft_id>=?1 AND q.draft_id<?2 AND ${DRAFT_WAITS_SQL}
      ) ORDER BY created_at DESC`,
    ).bind(...range),
  ]);
  const places = (id: string) => BigInt(`0x${id.slice(againDraft(operation).length)}`);
  const sent = sends!.results.map((row) => ({ ...row, places: places(row.draft_id) }));
  const kept = drafts!.results
    .filter(({ draft_id: id }) => !sent.some((one) => one.draft_id === id))
    .map(({ draft_id: id }) => ({ id, places: places(id) }));
  return { sent, kept };
}
const together = (all: { places: bigint }[]) => all.reduce((sum, one) => sum | one.places, 0n);

/** A composed message as a draft of its own, its text with what it quotes or forwards as it
 * went or was to go: for all its recipients, or for those that `failed`. Nobody is in two
 * drafts of one send, nor in one after they were sent another. */
async function draftAgain(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  operation: string,
  whole: NormalizedMail,
  failed: Set<string> | null = null,
): Promise<{ status: "draft" | "newer"; id: string; made: boolean }> {
  const everyone = [...whole.to, ...whole.cc, ...whole.bcc];
  const isFor = (one: string) => !failed || failed.has(one.toLowerCase());
  const bit = (index: number) => 1n << BigInt(index);
  const wanted = everyone.reduce((sum, one, index) => (isFor(one) ? sum | bit(index) : sum), 0n);
  const { sent, kept: all } = await madeOf(env, operation);
  // One that is also for somebody it has reached is of a time before that: it is no answer.
  const kept = all.filter((one) => !(one.places & ~wanted));
  const left = wanted & ~together(sent);
  if (left === 0n) return { status: "newer", id: `sent_${sent[0]!.operation_id}`, made: false };
  const places = left & ~together(kept);
  if (places === 0n) {
    const { id } = kept.find((one) => one.places & left)!;
    return { status: "draft", id, made: false };
  }
  const id = againDraft(operation) + places.toString(16);
  const mail = { ...whole };
  if (places !== bit(everyone.length) - 1n) {
    const chosen = new Set(everyone.filter((_one, index) => places & bit(index)));
    const only = (addresses: string[]) => addresses.filter((one) => chosen.has(one));
    let [to, cc, bcc] = [only(whole.to), only(whole.cc), only(whole.bcc)];
    if (!to.length) [to, cc] = [cc, []];
    if (!to.length && bcc.length === 1) [to, bcc] = [bcc, []];
    Object.assign(mail, { to, cc, bcc });
  }
  return { status: "draft", id, made: await makeDraft(env, principal, id, mail) };
}

/** Keeps a composed message as this draft; false when there was one already. */
async function makeDraft(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  id: string,
  mail: NormalizedMail,
): Promise<boolean> {
  const { text: body, html, attachments } = mail.payload;
  const input: DraftInput = {
    from_address: mail.from_address,
    to: mail.to,
    cc: mail.cc,
    bcc: mail.bcc,
    subject: mail.subject,
    payload: {
      ...(body === undefined ? {} : { text: body }),
      ...(html === undefined ? {} : { html }),
      attachments: await ownFiles(env, principal, attachments),
    },
    ...(mail.reply_to === undefined ? {} : { reply_to: mail.reply_to }),
  };
  try {
    if (mail.reply_message_id !== undefined) {
      const answer = { reply_message_id: mail.reply_message_id, quote: false };
      return !!(await createDraftAs(env, principal, { ...input, ...answer }, id));
    }
  } catch (error) {
    // What it answered is gone: it still says what it says.
    if (!(error instanceof OutboundError) || !PARENT_GONE.has(error.code)) throw error;
  }
  return !!(await createDraftAs(env, principal, input, id));
}
const PARENT_GONE = new Set(["reply_not_found", "reply_headers_unavailable", "send_not_found"]);

/** The draft of a send that was held or refused, made again when it is gone. One that was
 * itself made to send another again is that one's draft again: under a name of its own, the
 * first send would not know that it was sent. */
async function draftBack(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  operation: string,
  own: string | null,
  mail: NormalizedMail | null,
): ReturnType<typeof draftAgain> {
  if (own !== null && (await draftThere(env, principal, own)))
    return { status: "draft", id: own, made: false };
  if (mail === null) throw new OutboundError("send_content_unavailable");
  if (own?.startsWith("draft_again_"))
    return { status: "draft", id: own, made: await makeDraft(env, principal, own, mail) };
  return draftAgain(env, principal, operation, mail);
}

async function revise(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  id: string,
  shownWaiting: boolean,
): Promise<ReviseResult> {
  if (!SENT_ID.test(id)) throw new OutboundError("send_not_found");
  const operation = id.slice(5);
  const waits = await waitingSend(env, principal, operation);
  // It has gone since, or was taken back elsewhere: whom it did not reach was not asked about.
  if (!waits && shownWaiting) return { status: "gone" };
  if (waits) {
    const taken = async () => {
      try {
        await cancelScheduledSend(env, principal, operation);
        return true;
      } catch (error) {
        if (error instanceof OutboundError && error.code === "too_late_to_cancel") return false;
        throw error;
      }
    };
    if (waits.newer) {
      // One that still waits would go as well.
      if (waits.state === "scheduled" && !(await taken())) return { status: "gone" };
      return { status: "newer", id: `sent_${waits.newer}` };
    }
    // Kept before it is taken back, whose message goes with it.
    const draft = await draftBack(env, principal, operation, waits.draft_id, waits.mail);
    if (!(await taken())) {
      if (draft.made) await deleteDraft(env, principal, draft.id);
      return { status: "gone" };
    }
    return { status: draft.status, id: draft.id };
  }
  const { operation: record, input } = await sentRecord(env, principal, operation);
  if (record.state === "rejected") {
    const newer = await newerSend(env, principal, operation);
    if (newer) return { status: "newer", id: `sent_${newer}` };
    const draft = await draftBack(env, principal, operation, record.draft_id, input);
    return { status: draft.status, id: draft.id };
  }
  const { results } = await env.MAIL_CATALOG.prepare(
    "SELECT address,state FROM outbound_recipients WHERE operation_id=?",
  )
    .bind(operation)
    .all<{ address: string; state: string }>();
  const failed = new Set(
    results.filter(({ state }) => FAILED.has(state)).map(({ address: one }) => one.toLowerCase()),
  );
  // It has reached them since its page was shown.
  if (!failed.size) return { status: "gone" };
  // Those whom it reached do not get it twice.
  const again = await draftAgain(env, principal, operation, input, failed);
  return { status: again.status, id: again.id };
}

/** The first of these recipients, and how many more there are. */
const first = (...fields: string[][]) => {
  const everyone = fields.flat();
  return everyone.length ? { address: everyone[0]!, others: everyone.length - 1 } : null;
};
const preview = (payload: { text?: string | undefined; html?: string | undefined }) =>
  [...(payload.text || (payload.html ? htmlToText(payload.html) : "")).replace(/\s+/g, " ").trim()]
    .slice(0, WEB_WRITE_LIMITS.previewCharacters)
    .join("");

interface StoredDraft {
  draft_id: string;
  updated_at: number;
  input_json: string;
}
function draftRow(row: StoredDraft): DraftRow {
  const input = JSON.parse(row.input_json) as DraftInput;
  return {
    id: row.draft_id,
    updatedAt: new Date(row.updated_at).toISOString(),
    to: first(input.to, input.cc ?? [], input.bcc ?? []),
    subject: input.subject,
    preview: preview(input.payload),
    how: input.reply_message_id ? "reply" : input.forward_message_id ? "forward" : null,
  };
}

export function webWrite(
  env: WebWriteEnvironment,
  principal: MailPrincipal,
  timeZone: string,
  now: () => number = Date.now,
  /** Sends it once its seconds are over, after the answer. */
  dispatch: (operation: string) => void = (operation) =>
    waitUntil(dispatchUndoable(env, operation)),
): WebWrite {
  /** An error's message can quote the catalog's rows or SQL: the screen gets a state, and
   * the log the error's name. */
  const failed = (what: string, error: unknown) =>
    console.error(
      JSON.stringify({
        event: `web_write_${what}_failed`,
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
  const guarded = async <T>(what: string, work: () => Promise<T>): Promise<T | WriteRefusal> => {
    if (!mayWrite(principal)) return { status: "not_allowed" };
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof OutboundError &&
        ["draft_conflict", "draft_not_found"].includes(error.code)
      )
        return { status: "conflict" };
      // The one code of src/outbound/outbound-error.ts for whatever failed below it: nothing is
      // known then.
      const unknown = error instanceof OutboundError && error.code === "storage_unavailable";
      if (!unknown && (error instanceof OutboundError || error instanceof MailReadError))
        return { status: "refused", code: error.code };
      failed(what, error);
      return { status: "unavailable" };
    }
  };
  return {
    async open(source: WriteSource) {
      const opening = await guarded("open", async (): Promise<WriteOpening> => {
        if (source.kind === "new") {
          const own = await senders(env, principal);
          return {
            status: "ready",
            draft: null,
            authors: null,
            written: { ...EMPTY, from: own[0] ?? "" },
            senders: own,
            about: null,
            failed: [],
          };
        }
        if (source.kind === "draft" && !DRAFT_ID.test(source.id)) return { status: "not_found" };
        const ready = await (source.kind === "draft"
          ? openDraft(env, principal, source.id)
          : openMail(env, principal, source.kind, source.id));
        return ready.status === "ready"
          ? { ...ready, failed: await unreached(env, ready.written) }
          : ready;
      });
      if (opening.status === "refused" || opening.status === "conflict")
        return { status: "not_found" };
      return opening as WriteOpening;
    },
    save: (draft, written, lost = []) =>
      guarded("save", () => save(env, principal, draft, written, lost)),
    async discard(id) {
      const answer = await guarded("discard", async () => {
        await deleteDraft(env, principal, id);
        return { status: "discarded" } as const;
      });
      return answer.status === "discarded" || answer.status === "conflict";
    },
    attach: (file) =>
      guarded("attach", async () => {
        const type = file.type.split(";")[0]!;
        const stored = await uploadFile(env, principal, {
          filename:
            truncateBytes(controlFree(file.name, "_").replace(/[/\\]/g, "_"), 200) || "file",
          contentType: /^[\w!#$&^.+-]{1,49}\/[\w!#$&^.+-]{1,50}$/.test(type)
            ? type
            : "application/octet-stream",
          bytes: new Uint8Array(await file.arrayBuffer()),
        });
        const { attachment_id: id, sha256, filename: name, size } = stored;
        return { status: "stored", file: { id, sha256, name, size } } as const;
      }),
    send: (key, draft, at = null) =>
      guarded("send", () => send(env, principal, key, draft, dispatch, at)),
    async takeBack(operation) {
      const answer = await guarded("take_back", async () => {
        await cancelScheduledSend(env, principal, operation);
        return { status: "taken" } as const;
      });
      return answer.status === "taken"
        ? "taken"
        : answer.status === "refused"
          ? "gone"
          : "unavailable";
    },
    async outcome(operation) {
      const answer = await guarded("outcome", async () => {
        if (!OPERATION_ID.test(operation)) throw new OutboundError("send_not_found");
        const { state } = await getSendStatus(env, principal, operation);
        return { status: "known", outcome: OUTCOMES[state] ?? "unknown" } as const;
      });
      return answer.status === "known" ? answer.outcome : "unavailable";
    },
    revise: (id, waits) => guarded("revise", () => revise(env, principal, id, waits)),
    async waiting() {
      const answer = await guarded("waiting", async () => {
        const limit = WEB_WRITE_LIMITS.waiting;
        const { held, waits } = await waitingSends(env, principal, limit + 1);
        const rows = [held, waits]
          .flatMap((found) => found.slice(0, limit))
          .map(
            ({
              operation_id: operation,
              state,
              send_at: at,
              failure_code: code,
              mail,
            }): WaitingRow => ({
              id: `sent_${operation}`,
              at: new Date(at).toISOString(),
              held: state === "scheduled" ? null : whyHeld(code),
              to: mail && first(mail.to, mail.cc, mail.bcc),
              subject: mail && mail.subject,
              preview: mail ? preview(mail.payload) : "",
            }),
          );
        const more = Math.max(held.length, waits.length) > limit;
        return { status: "ready", rows, more, now: now(), timeZone } as const;
      });
      return "rows" in answer
        ? answer
        : { status: answer.status === "not_allowed" ? "not_allowed" : "unavailable" };
    },
    async drafts() {
      if (!hasScope(principal, "mail:draft")) return { status: "not_allowed" };
      try {
        const { results } = await env.MAIL_CATALOG.prepare(
          `SELECT d.draft_id,d.updated_at,d.input_json FROM outbound_drafts d
            WHERE ${NOT_SENT} ORDER BY d.updated_at DESC,d.draft_id LIMIT ?`,
        )
          .bind(WEB_WRITE_LIMITS.drafts + 1)
          .all<StoredDraft>();
        return {
          status: "ready",
          rows: results.slice(0, WEB_WRITE_LIMITS.drafts).map(draftRow),
          more: results.length > WEB_WRITE_LIMITS.drafts,
          now: now(),
          timeZone,
        };
      } catch (error) {
        failed("drafts", error);
        return { status: "unavailable" };
      }
    },
  };
}
