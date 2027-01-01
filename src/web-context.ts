import type { MailPrincipal } from "./principal.ts";
import type { Reservation } from "./reservation.ts";

/** What a browser's `PushSubscription.toJSON()` gives; checked again on the Worker. */
export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/**
 * Web Push for the signed-in principal (src/web-push.ts). The Worker passes these
 * functions instead of its bindings, so the browser's program never sees Workers types
 * and the UI code cannot name another principal.
 */
export interface WebPush {
  state(): Promise<PushState>;
  /** `name`: the device in words, as its browser gives them. */
  save(subscription: PushSubscriptionInput, name?: string): Promise<PushSaveResult>;
  /** Whether this browser's endpoint is stored: `missing` once the push service answered
   * 404 or 410 for it, so the page subscribes again; `removed` when the owner removed the
   * device, which stays off; `unnamed` when it is stored without its name; `other` when it
   * belongs to another principal, which the page leaves; `stored` otherwise, and when there
   * is nothing to repair (no `mail:read`, no keys, an endpoint fumi would not store). */
  registered(endpoint: string): Promise<"stored" | "unnamed" | "other" | "missing" | "removed">;
  /** Removes a device, which then stays off. */
  remove(device: string): Promise<PushRemoveResult>;
  /** Sends a device one test notification. `gone`: it takes none any more. */
  sendTest(device: string): Promise<"sent" | "refused" | "gone">;
}

/** `gone`: it was not registered any more, and its browser may be back as another device. */
export type PushRemoveResult = "removed" | "gone" | "failed";

/** A browser that gets this principal's notifications. */
export interface PushDevice {
  /** The SHA-256 of its endpoint: the endpoint itself is its push address, and no one's to see. */
  id: string;
  name: string | null;
  /** When it last subscribed (ISO 8601). */
  registeredAt: string;
}

/**
 * `ready` carries the key a browser subscribes with and this principal's devices.
 * `not_configured`: the key pair is not set. `not_allowed`: the principal lacks
 * `mail:read`. `unavailable`: the devices could not be read.
 */
export type PushState =
  | { status: "ready"; publicKey: string; devices: PushDevice[]; now: number; timeZone: string }
  | { status: "not_configured" | "not_allowed" | "unavailable" };

/** Subscriptions per principal: a few browsers and phones, not a growing list. */
export const WEB_PUSH_DEVICES = 10;

export type PushSaveResult =
  | { saved: true }
  | {
      saved: false;
      reason: "not_configured" | "not_allowed" | "invalid_subscription" | "too_many_devices";
    };

/**
 * What fumi did with a mail's notification (docs/web-client.md, "Outcome"): the job of
 * the routing dispatch and its lanes, read under `mail:read`.
 */
export interface MailOutcome {
  /**
   * `notified`: the notification was accepted by its destination (outcome `notify`).
   * `left`: nobody was woken; the inbox sweep reads it (`leave`: a rule, the classifier,
   * the cutoff or a gate). `ignored`: a rule decided nothing is owed (`ignore`). `owner`:
   * an owner plugin took the mail. `unknown`: no decision yet, retried as things change.
   * `pending`: an offer or notification is still under way. `failed`: the notification
   * was refused for good (ADR 0017 item 7).
   */
  result: "notified" | "left" | "ignored" | "owner" | "unknown" | "pending" | "failed";
  /**
   * Where the outcome came from: a static rule, the classifier step (also when it gave
   * no answer, such as `reason: "budget_exhausted"`), or neither of them.
   */
  by: "rule" | "model" | null;
  /** The ID of the deciding rule; null for the default and for rows from before it was kept. */
  rule: string | null;
  /**
   * The rule's readable name, as the active rules label it now; null for a rule without
   * one, or no longer among them, which the screens name by its ID in words.
   */
  label: string | null;
  /** The category a notification carries, such as `security`. */
  category: string | null;
  /** The owner plugin that took the mail. */
  owner: string | null;
  /** The decision marked the mail as spam: a spam rule or the classifier's spam answer
   * (ADR 0021 decision 4). False for any other decision, and while there is none. */
  spam: boolean;
  /** The symbolic reason otherwise, such as `body_not_supported` or `policy_exclusion`. */
  reason: string | null;
}

/**
 * A verification code as the web client shows it (docs/verification-codes.md#expiry):
 * `expiresAt` (ISO 8601) is when it stops working, as the text states it (`stated`) or
 * receipt plus 30 minutes; `expired` is the server's reading when it answered.
 */
export interface WebCode {
  value: string;
  display: string;
  expiresAt: string;
  stated: boolean;
  expired: boolean;
}

/** One live mail as the list shows it. Every text field is the sender's, untrusted. */
export interface MailListRow {
  /**
   * `mail_<id>`, the ID the MCP tools and `/m/<id>` use; for an SMS, `sms_<uuid>`, the
   * ID of `read_sms` and `/sms/<id>`.
   */
  id: string;
  /** When fumi received it (ISO 8601), or null when the catalog has no time. */
  receivedAt: string | null;
  /** The sender's display name, else its MIME From address, else Cloudflare's recorded SMTP envelope sender; null when none is known. */
  from: string | null;
  /** The first To address of the headers, and how many more there are. */
  to: { address: string; others: number } | null;
  subject: string | null;
  /** The first characters of the body (docs/verification-codes.md), when stored. */
  preview: string | null;
  /**
   * The verification code the mail asks to type (docs/verification-codes.md), when the
   * patterns found one: `display` as the mail wrote it, `value` as the copy button
   * copies it. From a phishing mail as from any other. Shown until `expiresAt`, then for
   * 12 hours as expired (likely expired when not `stated`); null after that.
   */
  code: WebCode | null;
  /**
   * The one sign-in link the mail offers (docs/sign-in-links.md#in-the-web-client): only
   * when Cloudflare's verdict authenticated `domain` as the From domain (docs/dkim.md,
   * `signed`) and the signed To
   * holds the address it was delivered to. `url` is null once `expired`; the row is
   * null when nothing is shown any more.
   */
  signInLink: {
    url: string | null;
    host: string;
    domain: string;
    expiresAt: string;
    /** The mail states the lifetime: an expired link is then shown as expired for 15
     * minutes; otherwise it disappears at `expiresAt`. */
    stated: boolean;
    expired: boolean;
  } | null;
  /** Null when the mail has no routing job, or one about other bytes than it holds now. */
  outcome: MailOutcome | null;
  /** How many attachments the mail has as files, not counting images its HTML shows. */
  files: number;
  /**
   * Set for an SMS (docs/web-client.md, "SMS"): `line` is the owner's number of the line
   * it arrived on, when known. An SMS has no subject, no To, no attachments and no
   * sign-in link; `from` is its sender as the phone reported it and `preview` its text.
   */
  sms: { line: string | null } | null;
  /**
   * Whether anything is still owed on it (docs/mail-state.md): `new` (nobody has
   * decided), `kept` or `done`; null for imported mail and for items before the state
   * start time that nobody marked.
   */
  state: "new" | "kept" | "done" | null;
  /** What is still owed on a kept item, in the words of whoever kept it; null without. */
  note: string | null;
  /**
   * The path of the sender's BIMI logo (docs/bimi.md), when the check at receipt showed
   * one: a verified mark, a common mark or a self-asserted logo. Null otherwise and for
   * an SMS.
   */
  logo: string | null;
}

/**
 * The BIMI check of one live mail as it held when checked (docs/bimi.md, ADR 0018).
 * `kind` is null when no logo shows, `result` then saying why (`no_record`,
 * `dmarc_not_enforced`, ...). `certificate` is the mark certificate's summary when one
 * was read and passed its checks (also beside a revoked one); every text field in it is
 * the certificate's. `certificateFailure` is why a certificate did not count, beside a
 * self-asserted logo or none. `afterReceipt`: checked later than the mail arrived, with
 * that day's DNS and certificates.
 */
export interface MailBimi {
  result: string;
  kind: "vmc" | "cmc" | "self_asserted" | null;
  logo: string | null;
  recordDomain: string | null;
  checkedAt: string;
  afterReceipt: boolean;
  certificateFailure: string | null;
  revocation: "good" | "revoked" | "unchecked" | null;
  certificate: {
    kind: "vmc" | "cmc";
    markType: string;
    holder: string | null;
    country: string | null;
    trademarkOffice: string | null;
    trademarkCountry: string | null;
    trademarkNumber: string | null;
    /** A CMC's prior-use evidence URL, shown as text, never as a link. */
    priorUseEvidence: string | null;
    issuer: string;
    root: string;
    notAfter: string;
    /** The first ten domains it names; `moreDomains` counts the rest. */
    domains: string[];
    moreDomains: number;
  } | null;
}

/**
 * The S/MIME check of one mail, live or imported, as it held when checked (docs/smime.md,
 * ADR 0024). The signature covers the body only. `result` is `signed`, or why not
 * (`address_mismatch`, `revoked`, `expired`, `untrusted`, `weak_algorithm`,
 * `bad_signature`, `content_changed`, `bad_structure`). `signer` is the signer
 * certificate's facts when its path to a trusted root passed (`signed`,
 * `address_mismatch`); every text field in it is the certificate's. `signedAt` is the
 * sender's own clock. `afterReceipt`: checked later than the mail arrived.
 */
export interface MailSmime {
  result: string;
  signer: {
    organization: string | null;
    country: string | null;
    commonName: string | null;
    emails: string[];
    validation: "mailbox" | "organization" | "sponsor" | "individual" | null;
    issuer: string | null;
    root: string | null;
    notBefore: string;
    notAfter: string;
  } | null;
  signedAt: string | null;
  revocation: "good" | "revoked" | "unchecked" | null;
  revocationCheckedAt: string | null;
  /** A certificate of the path was revoked after the mail arrived, for key compromise. */
  keyCompromiseLater: boolean;
  checkedAt: string;
  afterReceipt: boolean;
}

/**
 * The state of one mail or SMS on its page (docs/mail-state.md), with its last changes,
 * newest first. `canChange`: the sign-in holds `mail:state` (and `sms:read` for an SMS).
 * The actor and note are an agent's own words, shown as text.
 */
export interface WebMailState {
  value: "new" | "kept" | "done";
  at: string | null;
  actor: string | null;
  note: string | null;
  changes: {
    at: string;
    from: "kept" | "done" | null;
    /** `new`: the decision was taken back. */
    to: "new" | "kept" | "done";
    actor: string;
    note: string | null;
  }[];
  canChange: boolean;
  /**
   * "Back to To do" may be offered: with no decision the item reads `new`, being received
   * at or after the state start time (fumi refuses it for earlier ones).
   */
  canReopen: boolean;
}

/**
 * The result of a Done, Keep or Back to To do button: `changed` with the state now held;
 * `mismatch` when the state changed since the page read it (the page reads it again);
 * `invalid` for a change fumi refuses (a note, or To do for an item received before the
 * start time); `not_allowed` without `mail:state`.
 */
export type SetMailStateResult =
  | { status: "changed"; state: "new" | "kept" | "done" | null }
  | { status: "mismatch" | "invalid" | "not_allowed" | "not_found" | "unavailable" };

/** One change of a state, as a row or a page asks for it; `expected` is what it showed. */
export interface MailStateAsk {
  id: string;
  state: "new" | "kept" | "done";
  expected: "new" | "kept" | "done";
  note: string | null;
}

/**
 * Whether a swipe may change the rows' states (docs/mail-state.md#the-web-client): null
 * without `mail:state`. `start` is the state start time: a row taken back to To do reads
 * `new` only when received at or after it, so fumi takes back no earlier row.
 */
export type ListStateChange = { start: string | null } | null;

/**
 * `ready` carries one page of live mail, newest first; `older` continues it downwards
 * and `newer` upwards, each null where the list ends (`newer` also on the newest page,
 * which the screen reads again instead). `now` and
 * `timeZone` are the Worker's, so the server's HTML and the browser format times alike.
 * `not_allowed`: the principal lacks `mail:read`. `page_gone`: `older` was not a
 * position this list gave out.
 */
export type MailListResult =
  | {
      status: "ready";
      rows: MailListRow[];
      older: string | null;
      newer: string | null;
      now: number;
      timeZone: string;
      stateChange: ListStateChange;
      /** Bounded count of recent live mail still awaiting MIME extraction. */
      processingCount: number;
    }
  /** `operator`: the query holds an operator the list does not read itself. */
  | { status: "invalid"; reason: "operator" }
  | { status: "not_allowed" | "page_gone" | "unavailable" };

/** A lane of the routing dispatch: the notification's, or an owner plugin's offer. */
export interface MailHandlingLane {
  /** `accepted`, `handled`, `not_applicable`, `rejected`, `revoked`, `dead`, `retry`, … */
  state: string;
  /** Its failure code, such as `http_acceptance_only` or `no_sign_in`. */
  failure: string | null;
  attempts: number;
  /** When the lane last changed (ISO 8601). */
  at: string;
  /** The classification its payload carries: category, urgency and evidence code. */
  category: string | null;
  urgent: boolean | null;
  reason: string | null;
}

/**
 * How fumi handled a mail or an SMS, in detail (docs/web-client.md, "Handling"): the evidence
 * `explain_routing` reads, under `mail:routing`. Codes and IDs are fumi's symbols; a
 * rule's `match` is the private configuration's expression.
 */
export interface MailHandling {
  /** The dispatch job: `complete`, `ignored`, `held`, `waiting` or `dead`, and why. */
  /** `outcome`: ADR 0017's `notify`, `leave`, `ignore` or `unknown`; null for a job an
   * owner ended, or one with no decision of its own. */
  job: {
    state: string;
    outcome: "notify" | "leave" | "ignore" | "unknown" | null;
    reason: string | null;
    revision: number;
    /** The latest readable rule set, even for a result without a deciding rule. */
    newestRevision: number | null;
    at: string;
  } | null;
  /**
   * The static rule that decided, as the newest rule set has it. `found`: `configured`,
   * `removed` (no rule of this ID any more) or `unreadable` (the rule set could not be
   * read); `match` and `outcome` are null unless configured. `ruleSets`: for a configured
   * rule whose dispatch decision has another revision (rule set id) than the newest set,
   * which may hold another version of it, the decision's and the newest set's ids; null
   * otherwise. The revision is recorded beside the rule ID on the notification or
   * job. A notification retry may itself update that revision.
   */
  rule: {
    id: string;
    /** Its readable name, as the active configuration has it; null for none. */
    label: string | null;
    match: string | null;
    outcome: string | null;
    category: string | null;
    urgent: boolean;
    found: "configured" | "removed" | "unreadable";
    ruleSets: { decided: number; newest: number } | null;
  } | null;
  notification: MailHandlingLane | null;
  /** Every owner plugin's lane, with the manifest version its offer was built under. */
  owners: (MailHandlingLane & { id: string; version: string | null })[];
  /**
   * The classifier's answers, one per policy it ran under: `policy` is the first eight
   * hex digits of the policy's SHA-256, `current` whether it is the policy in force now
   * (null when that cannot be read) and `model` that policy's model. `reason` is the
   * evidence code, `hold` the code of a held answer.
   */
  classifications: {
    policy: string;
    current: boolean | null;
    model: string | null;
    state: string;
    outcome: string | null;
    category: string | null;
    urgent: boolean | null;
    reason: string | null;
    hold: string | null;
    at: string;
  }[];
}

/**
 * Cloudflare's verdict on a live mail at receipt (docs/web-client.md, "Authentication"):
 * its `Authentication-Results` field, read fail-closed from the original. `found` is
 * false when the original holds none that passes the checks. `properties` hold domains
 * and the DMARC policy only, lowercased.
 */
export interface MailAuth {
  found: boolean;
  results: {
    method: "dkim" | "spf" | "dmarc" | "arc";
    result: string;
    properties: Record<string, string>;
  }[];
  /**
   * The server that handed the mail to Cloudflare: the address it connected from, its
   * reverse DNS name (null when Cloudflare's field records none, as it usually does) and
   * the name it gave itself (HELO, its own claim). Null when not found.
   */
  server: { ip: string; host: string | null; helo: string | null } | null;
}

/**
 * Who sent a mail (docs/web-client.md, "Details"): the header fields, the SMTP envelope
 * sender (`""` for a null one, as bounces have) and Cloudflare's record at receipt.
 * `live`: fumi received the mail itself; the envelope and `auth` are null for imports,
 * and `auth` also when the original cannot be read.
 * `relayed`: Gmail forwarded the mail to fumi, so the envelope, the server and the
 * verdict are of that delivery. Every text field but the verdict's codes is the sender's.
 */
export interface MailSender {
  from: { name: string | null; address: string | null } | null;
  replyTo: string[];
  live: boolean;
  envelopeFrom: string | null;
  /** The SMTP envelope recipient (RCPT TO): the address fumi received the mail at. */
  envelopeTo: string | null;
  relayed: boolean;
  auth: MailAuth | null;
  /** Null for imported mail and a mail not checked yet. */
  bimi: MailBimi | null;
  /** Null for mail without an S/MIME signature and a mail not checked yet. */
  smime: MailSmime | null;
}

/**
 * The details a tap opens on a mail or an SMS: its sender (null for an SMS, whose page
 * shows all that is known of it), and how fumi handled it (null without `mail:routing` and
 * for one no routing looked at). Read apart from the page.
 */
export type MailDetailsResult =
  | {
      status: "ready";
      sender: MailSender | null;
      handling: MailHandling | null;
      now: number;
      timeZone: string;
    }
  | { status: "not_allowed" | "not_found" | "unavailable" };

/** One mail as its page shows it. Every text field is the sender's, untrusted. */
export interface MailPage {
  id: string;
  receivedAt: string | null;
  /** The sender's display name and address, each when known. */
  from: { name: string | null; address: string | null } | null;
  /** The To, Cc and Bcc addresses of the headers; a received mail seldom has a Bcc. */
  to: string[];
  cc: string[];
  bcc: string[];
  /**
   * The address fumi received the mail at (the SMTP envelope recipient, RCPT TO) when
   * none of the To, Cc and Bcc addresses is it, as for a mailing list, a Bcc or an empty
   * To; else null, and null for imported mail and mail Gmail forwarded to fumi.
   */
  deliveredTo: string | null;
  subject: string | null;
  /** Its headers name a mail it answers: the page keeps a place for the earlier messages. */
  answers: boolean;
  code: MailListRow["code"];
  /**
   * The sign-in links the page shows, at most three, with their warnings: `words`
   * (exclusion words around the link), `crossDevice` (a word about another device in the
   * mail), a `neutral` label (not labelled as a sign-in), `domain` null (fumi verified
   * no sender) and `addressed` false (the mail's To does not hold the address it was
   * delivered to). `offered` marks the list's link. `url` is null once `expired`.
   * Null when there is none, or nothing is shown any more.
   */
  signIn: {
    candidates: {
      url: string | null;
      host: string;
      label: "sign_in" | "neutral";
      words: string[];
      offered: boolean;
    }[];
    crossDevice: string | null;
    domain: string | null;
    addressed: boolean;
    expiresAt: string;
    /** The mail states the lifetime: an expired link is then shown as expired for 15
     * minutes; otherwise it disappears at `expiresAt`. */
    stated: boolean;
    expired: boolean;
  } | null;
  /**
   * The flights and events the mail states about itself as schema.org data, shown above
   * the body (docs/reservations.md). Empty unless fumi received the mail itself, its
   * sender passed authentication and routing did not hold its images as spam's.
   */
  reservations: Reservation[];
  outcome: MailOutcome | null;
  /** As the list row's. */
  logo: string | null;
  /** Null for imported mail and for mail before the state start time nobody marked. */
  state: WebMailState | null;
  /**
   * The body as text: the mail's text part, or its HTML part read as text (`from:
   * "html"`) when it has none. `truncated` when the part is longer than what was read.
   * Null while the mail has no current extraction or the stored part is missing.
   * `omitted`: body text parts too large for the extraction's body, not shown.
   */
  body: { text: string; from: "text" | "html"; truncated: boolean; omitted: number } | null;
  /** The mail has an HTML part, shown in a frame from `/api/web/mail/<id>/html`. */
  html: boolean;
  /**
   * The frame shows no remote images until the owner presses "Show images": the mail is
   * treated as spam (ADR 0019 decision 5).
   */
  remoteImagesHeld: boolean;
  /**
   * `download`: the path that downloads it, or null while it cannot be downloaded.
   * `image`: the path that shows it as an image, for a part declared as one. `pdf`: the
   * path a script of the page reads it from to draw it with PDF.js, for a part declared
   * as a PDF.
   */
  attachments: {
    name: string | null;
    type: string;
    size: number;
    download: string | null;
    image: string | null;
    pdf: string | null;
  }[];
}

/**
 * `not_found`: no mail has this ID, or it is no mail ID. `not_allowed`: the principal
 * lacks `mail:read`.
 */
export type MailPageResult =
  | { status: "ready"; mail: MailPage; now: number; timeZone: string }
  | { status: "not_allowed" | "not_found" | "unavailable" };

/**
 * One mail a search found, live or imported, with the list's fields. `excerpt`: the
 * body or text attachment around the words searched for, the sender's text; null for a
 * search of headers alone. `imported`: the mail came from an import, not live intake.
 * `fileNames`: the names of its first five files.
 */
export interface MailSearchRow extends MailListRow {
  excerpt: string | null;
  imported: boolean;
  fileNames: string[];
}

/**
 * `ready` carries one page of what the search found: `words` is the phrase searched
 * for in bodies and text attachments, or null when the search was of headers alone;
 * `older` continues it. `invalid`: the search cannot be run as written, `reason` says
 * why. `page_gone`: `older` was not a position this search gave out.
 */
export type MailSearchResult =
  | {
      status: "ready";
      words: string | null;
      rows: MailSearchRow[];
      older: string | null;
      now: number;
      timeZone: string;
      stateChange: ListStateChange;
    }
  | { status: "invalid"; reason: MailSearchInvalid }
  | { status: "not_allowed" | "page_gone" | "unavailable" };
/**
 * `short`: fewer than 3 characters of words. `long`: over the search's lengths.
 * `characters`: control characters in the words.
 * `operator`: an operator value fumi does not know, such as `in:trash`. `date`: a date
 * that is not `YYYY-MM-DD`. `empty`: nothing to search for.
 */
export type MailSearchInvalid = "short" | "long" | "characters" | "operator" | "date" | "empty";

/**
 * The addresses mail named in its From or To header, most mails first, for the filters'
 * suggestions (docs/web-client.md, "Filters"). `name` is a display name it was given.
 */
export type CorrespondentsResult =
  | { status: "ready"; rows: { address: string; name: string | null; mails: number }[] }
  | { status: "not_allowed" | "unavailable" };

/**
 * Where a send through fumi stands, from its recipients' delivery events first:
 * `failed` when one is bounced, rejected, suppressed or failed, `delivered` when every
 * one is delivered (a later spam complaint included), else `unknown` while the
 * submission's own outcome is not known, else `pending`.
 */
export type SentDelivery = "delivered" | "failed" | "pending" | "unknown";

/**
 * One sent mail as the Sent list shows it: a `sent_<id>` sent through fumi, or an
 * imported `mail_<id>` (Gmail `SENT`, Takeout `Sent`, PST `Sent Items`). Text fields of
 * imported mail are as its headers say.
 */
export interface SentListRow {
  id: string;
  /** When it was sent (fumi) or received by the mailbox it came from (imports). */
  sentAt: string | null;
  /** The first To address, and how many more To addresses there are. */
  to: { address: string; others: number } | null;
  subject: string | null;
  /** The first characters of the body, when stored. */
  preview: string | null;
  imported: boolean;
  /** Only for mail sent through fumi, read under `mail:send`. */
  delivery: SentDelivery | null;
}

export type SentListResult =
  | { status: "ready"; rows: SentListRow[]; older: string | null; now: number; timeZone: string }
  | { status: "not_allowed" | "page_gone" | "unavailable" };

/** One mail sent through fumi, as its page shows it: the message as composed. */
export interface SentPage {
  id: string;
  /** Of one that waits, when it goes; of one that was held, when it was to go. */
  sentAt: string;
  /**
   * Null once it was handed to the provider. `scheduled` waits for its time; `held` missed
   * it, for `why`; `refused`: the provider did not take it.
   */
  notSent: { state: "scheduled" | "held" | "refused"; why: string | null } | null;
  /** `sent_<operation id>` of the last send since of its draft, or of one that was made of it
   * to send it again. */
  newer: string | null;
  /** Whether it can be answered with a follow-up. */
  followUp: boolean;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  /**
   * The text as sent, or the HTML of an HTML-only send read as text (`from: "html"`).
   * A send's body is at most 256 KiB (`OUTBOUND_LIMITS.bodyBytes`), so all of it is here.
   */
  body: { text: string; from: "text" | "html" } | null;
  attachments: { name: string; type: string; size: number }[];
  /** Each recipient's delivery state, read under `mail:send`; null without it. */
  recipients: { address: string; kind: "to" | "cc" | "bcc"; state: string }[] | null;
  delivery: SentDelivery | null;
}

/**
 * `not_found`: no send of this principal has this ID, or it was taken back;
 * `content_unavailable`: its stored message is missing or altered.
 */
/** One SMS on its page (docs/web-client.md, "SMS"). Its text is the sender's. */
export interface SmsPage {
  id: string;
  sender: string;
  /** The owner's number of the line it arrived on, when known. */
  line: string | null;
  /** When fumi received it (ISO 8601). */
  receivedAt: string;
  text: string;
  code: WebCode | null;
  outcome: MailOutcome | null;
  state: WebMailState | null;
}

/** `not_allowed`: the sign-in lacks `sms:read`. */
export type SmsPageResult =
  | { status: "ready"; sms: SmsPage; now: number; timeZone: string }
  | { status: "not_allowed" | "not_found" | "unavailable" };

export type SentPageResult =
  | { status: "ready"; mail: SentPage; now: number; timeZone: string }
  | { status: "not_allowed" | "not_found" | "content_unavailable" | "unavailable" };

/**
 * One mail or send of a conversation (docs/web-client.md, "Conversation"): a `mail_<id>`
 * (one per copy group) or one of this principal's sends, `sent_<operation id>`.
 */
export interface ConversationRow {
  id: string;
  /** When it was received (mail) or sent (fumi), ISO 8601. */
  at: string | null;
  /** A mail's sender, its display name or else its address. */
  from: string | null;
  /** A send's first To address in address order, and how many more. */
  to: { address: string; others: number } | null;
  subject: string | null;
  preview: string | null;
  sent: boolean;
  imported: boolean;
  /** The mail or send whose page this is. */
  current: boolean;
}

/** `truncated`: more mail was linked than the 50 rows nearest this one in time. */
export type ConversationResult =
  | { status: "ready"; rows: ConversationRow[]; truncated: boolean; now: number; timeZone: string }
  | { status: "not_allowed" | "not_found" | "unavailable" };

/** Mail for the signed-in principal (src/web-mail.ts). */
export interface WebMail {
  /**
   * `query` narrows the list with the search's operators that select live items by
   * their own records (`is:<state>`, `is:spam`, `outcome:`, `-outcome:`), as the search
   * tools read them, for mail and SMS alike; any other operator or a word is `invalid`
   * (the search reads it). `page` is an `older` value, or a `newer` one with `direction:
   * "newer"`. `kind` keeps mail or SMS alone; SMS show only to a sign-in with `sms:read`.
   */
  list(
    page: string | null,
    query?: string,
    direction?: MailListDirection,
    kind?: MailListKind,
  ): Promise<MailListResult>;
  /** One mail by its `mail_<id>`, live or imported. */
  read(id: string): Promise<MailPageResult>;
  /**
   * The sender and handling details of one mail, or the handling of one SMS (its
   * `sms_<uuid>`; needs `sms:read`), read when a tap opens them.
   */
  details(id: string): Promise<MailDetailsResult>;
  /** Live and imported mail that `query` finds (docs/web-client.md, "Search"). */
  search(query: string, page: string | null): Promise<MailSearchResult>;
  /** Sent mail, newest first: the `in:sent` search (docs/web-client.md, "Sent"). */
  sent(page: string | null): Promise<SentListResult>;
  /** One mail sent through fumi by its `sent_<id>`. */
  readSent(id: string): Promise<SentPageResult>;
  /** One SMS by its `sms_<uuid>`; needs `sms:read`. */
  readSms(id: string): Promise<SmsPageResult>;
  /** The conversation of a `mail_<id>` or a `sent_<id>`, oldest first. */
  conversation(id: string): Promise<ConversationResult>;
  /** The senders or To addresses to suggest in the filters. */
  correspondents(field: "from" | "to"): Promise<CorrespondentsResult>;
  /**
   * Done, Keep or To do (`new`, taking a decision back) on a `mail_<id>` or `sms_<uuid>`,
   * recorded with the actor `web`. `expected` is the state the page showed; `note` is
   * optional.
   */
  setState(
    id: string,
    state: "new" | "kept" | "done",
    expected: "new" | "kept" | "done",
    note: string | null,
  ): Promise<SetMailStateResult>;
  /**
   * The same for several at once, each with its own answer, in the order asked: one that
   * is refused does not stop the rest. More than 50 are `invalid`, all of them.
   */
  setStates(asks: MailStateAsk[]): Promise<SetMailStateResult[]>;
}
export type MailListDirection = "older" | "newer";

/** What writing starts from: nothing, a mail it answers or forwards, or a kept draft. */
export type WriteSource =
  | { kind: "new" }
  | { kind: "reply" | "replyAll" | "forward"; id: string }
  | { kind: "draft"; id: string };

/** An outgoing file, stored already: a draft and a send name it by both. */
export interface WrittenFile {
  id: string;
  sha256: string;
  name: string;
  size: number;
}

/** The mail that is written, as it is saved. */
export interface Written {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  /** The HTML of a draft that an agent wrote, until its text is changed here. It is never
   * drawn, only kept. */
  html: string | null;
  files: WrittenFile[];
  /** The mail it answers or forwards: a `mail_<id>`, or a `sent_<id>` it follows up on. */
  about: { how: "reply" | "forward"; id: string } | null;
  /** Whether the mail it answers is quoted under it; a forward always holds its mail. */
  quote: boolean;
  /** Whether the files of that mail go with it. */
  originals: boolean;
  /** An address answers go to that an agent's draft names. */
  replyTo: string | null;
}

export interface DraftRevision {
  id: string;
  revision: number;
}

/**
 * What the screen for writing starts with. The names in it are a sender's, untrusted.
 * `draft` is null while nothing is saved.
 */
export type WriteOpening =
  | {
      status: "ready";
      draft: DraftRevision | null;
      written: Written;
      /** Addresses to send from, the one last used first; any other that the principal's
       * grant allows can be typed. */
      senders: string[];
      /** Who wrote the mail that it answers or forwards, and the files of that mail. */
      about: { who: string | null; files: { name: string; size: number }[] } | null;
      /** Its recipients whom the last mail to them did not reach. */
      failed: string[];
    }
  /** `not_allowed`: the sign-in lacks `mail:read`, `mail:draft` or `mail:send`.
   * `not_found`: no such draft or mail, or one that cannot be answered. */
  | { status: "not_allowed" | "not_found" | "unavailable" };

/** `conflict`: the draft was changed or deleted elsewhere. `refused`: fumi does not take
 * what was written, by the code of the MCP tools' error. */
export type WriteRefusal =
  | { status: "refused"; code: string }
  | { status: "conflict" | "not_allowed" | "unavailable" };
export type SaveDraftResult = { status: "saved"; draft: DraftRevision } | WriteRefusal;
/**
 * `waiting`: it goes in `seconds`, unless it is taken back by then. `scheduled`: it goes at
 * the time that was asked for. The others answer a repeated ask, with the outcome of the
 * first one.
 */
export type SendDraftResult =
  | { status: "waiting"; operation: string; seconds: number }
  | { status: "scheduled"; operation: string }
  | { status: Exclude<SendOutcome, "waiting"> }
  | WriteRefusal;
/** Where a send by hand stands: `failed` was refused or held and nothing was sent;
 * `unknown` may have been sent. */
export type SendOutcome = "waiting" | "sent" | "failed" | "unknown";

export interface DraftRow {
  id: string;
  /** ISO 8601. */
  updatedAt: string;
  to: { address: string; others: number } | null;
  subject: string;
  preview: string;
  how: "reply" | "forward" | null;
}
/** `more`: there are older drafts than the ones listed. */
export type DraftListResult =
  | { status: "ready"; rows: DraftRow[]; more: boolean; now: number; timeZone: string }
  | { status: "not_allowed" | "unavailable" };

/** `gone`: it is on its way or was sent. */
/** `newer`: that draft was sent already, as `id`. `gone`: it is not any more what it was. */
export type ReviseResult =
  | { status: "draft"; id: string }
  | { status: "newer"; id: string }
  | { status: "gone" }
  | WriteRefusal;

export interface WaitingRow {
  /** `sent_<operation id>`, the page it has. */
  id: string;
  /** When it goes, or was to go (ISO 8601). */
  at: string;
  /** Why it did not go; null while it waits. */
  held: string | null;
  to: { address: string; others: number } | null;
  /** Null when its message is not stored. */
  subject: string | null;
  preview: string;
}
/** `more`: there are others than the ones listed. */
export type WaitingListResult =
  | { status: "ready"; rows: WaitingRow[]; more: boolean; now: number; timeZone: string }
  | { status: "not_allowed" | "unavailable" };

/** Writing and sending mail for the signed-in principal (src/web-write.ts). */
export interface WebWrite {
  open(source: WriteSource): Promise<WriteOpening>;
  /** Keeps what is written as the draft's next revision: of revision 0, whose ID the browser
   * chose, as a new draft. `lost`: what earlier saves held whose answer did not come, one of
   * which the draft may hold already. */
  save(draft: DraftRevision, written: Written, lost?: Written[]): Promise<SaveDraftResult>;
  /** Removes a draft; true also when there is none any more. */
  discard(id: string): Promise<boolean>;
  /** Stores a file to send. */
  attach(file: File): Promise<{ status: "stored"; file: WrittenFile } | WriteRefusal>;
  /** Sends exactly this revision once its seconds have passed, or at the time `at` (ISO
   * 8601). `key` names the attempt: the same one, asked again, sends nothing twice. */
  send(key: string, draft: DraftRevision, at?: string | null): Promise<SendDraftResult>;
  /** Takes a send back: `taken`, or `gone` when it was already on its way. */
  takeBack(operation: string): Promise<"taken" | "gone" | "unavailable">;
  outcome(operation: string): Promise<SendOutcome | "unavailable">;
  /** Makes a draft again of a mail that waits, which then does not go, or of one that did not
   * arrive: then for the recipients it did not reach. `id`: its `sent_<id>`; `waits`: its page
   * showed it as one that waits or was held. */
  revise(id: string, waits: boolean): Promise<ReviseResult>;
  /** Drafts not sent, the last changed first. */
  drafts(): Promise<DraftListResult>;
  /** Mail that was held and not sent since, then mail that waits for its time, the next first. */
  waiting(): Promise<WaitingListResult>;
}
export type MailListKind = "all" | "mail" | "sms";

/**
 * What the Worker hands to the web client's server code for one request. The principal
 * comes from the verified Access JWT, never from the request's own content.
 */
export interface WebContext {
  principal: MailPrincipal;
  nonce: string;
  /** The host of the request, fumi's own: links in mail text to it stay text. */
  host: string;
  mail: WebMail;
  write: WebWrite;
  push: WebPush;
}

declare module "@tanstack/react-router" {
  interface Register {
    server: { requestContext: WebContext };
  }
}
