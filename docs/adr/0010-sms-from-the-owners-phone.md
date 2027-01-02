# ADR 0010: Receive SMS from the owner's phone as its own record type

Status: accepted by the owner on 2026-12-10. The owner wanted fumi to hold SMS
itself rather than turn it into mail (11:22 UTC:
"fumi should be extended to support SMS; converting it to mail seems wrong"),
wanted the relay app on the owner's Pixel and only one Japanese number captured
(11:16 UTC: "the Pixel is better; basically I only need the 070 number"), and
approved the design below at 11:31 UTC ("go ahead with this plan").
The design was reviewed by an independent subagent against the code and the
relay app's source before it went to the owner. Implemented and in production
since 2026-12-10 13:43 UTC; see [SMS](../sms.md#production). Its path is one of
the [paths without Access](../agent-mail.md#paths-without-access), which are
listed there since 2027-01-02. Amended on 2026-12-10: fumi
keeps every SMS the phone forwards, on any line, instead of only the Japanese
line (owner, 13:20 UTC: "keeping all of them is fine"; see the decision below).
Amended again at 13:54 UTC: fumi records the owner's number of the line each SMS
arrived on, from a private map of SIM indexes to numbers, because the phone does
not report it ("do the linking to the numbers on the fumi side"). Amended at
13:55 UTC: SMS go through the same routing rules, classifier and notification
webhook as mail ("SMS the same way; treat it basically like mail"); see
[routing dispatch](../routing-dispatch.md#sms). Amended on 2026-12-31 at 19:34
UTC: the scope `sms:read` is retired and `mail:read` reads SMS too (owner,
recorded in [#787](https://github.com/risu729/fumi/issues/787); see
[Reading](#decision) below), and SMS originals move into the source catalog
beside mail (see [Storage](#decision)).

Date: 2026-12-10

## Context

- The owner keeps a Japanese mobile number for verification codes while abroad.
  The carrier delivers SMS to it while roaming, but agents can read those codes
  only through Google Messages for Web in the owner's Chrome.

- The owner's Pixel runs two lines at once: a local SIM and the Japanese line.

- [SMS Gateway for Android](https://github.com/capcom6/android-sms-gateway)
  (Apache-2.0, distributed as an APK on GitHub releases) posts a webhook for
  each received SMS. In local mode it needs no account and no third-party
  server. Its [webhook payload](https://docs.sms-gate.app/features/webhooks/)
  for `sms:received` is:

  ```json
  {
    "deviceId": "ffffffffceb0b1db",
    "event": "sms:received",
    "id": "Ey6ECgOkVVFjz3CL48B8C",
    "webhookId": "LreFUt-Z3sSq0JufY9uWB",
    "payload": {
      "messageId": "abc123",
      "message": "Your code is 123456",
      "sender": "+81000000000",
      "recipient": "+81000000001",
      "simNumber": 1,
      "receivedAt": "2026-12-10T20:15:00.000+09:00"
    }
  }
  ```

  `simNumber` is a SIM index, not a phone number. `recipient` is meant to be the
  device's own number, but it is `null` on the owner's Pixel even with
  `READ_PHONE_STATE` granted (see the line map below). `messageId` is derived
  from the content; the envelope `id` is built once and repeated on every retry.

- The app signs each attempt with `X-Signature`, the hex HMAC-SHA256 of the raw
  body followed by `X-Timestamp` (Unix seconds, regenerated per attempt), keyed
  with the UTF-8 signing key (`PayloadSingingPlugin.kt`). The default key is an
  8-character NanoId (`WebhooksSettings.kt`). The app cannot add custom headers,
  so it cannot present a Cloudflare Access service token. Any non-2xx answer is
  retried with exponential backoff, 15 times by default in code (the
  documentation says 14).

- [ADR 0009](0009-attachment-upload-target.md) and the comment in `src/http.ts`
  make `/api/uploads/` the only route without an Access JWT. Scopes live in
  `MAIL_SCOPES` (`src/principal.ts`), and a grant naming a scope the running
  code does not know fails validation for every principal
  ([agent mail API](../agent-mail.md#authentication-and-sender-policy)).

## Decision

- **Ingress.** `POST https://fumi.takuk.me/api/sms/ingest` is the only new path,
  and Access bypasses exactly that path (risu729/infra), with a WAF rate limit,
  as for uploads. `/api/smsX` and other `/api/sms/*` paths still get Access 401.
  - The signature is the only credential: HMAC-SHA256 over raw body and
    `X-Timestamp`, verified with `crypto.subtle.verify`, timestamp within ±5
    minutes. Up to two signing keys are configured so a key can be rotated. The
    owner replaces the app's default key with a random key of at least 32 bytes.
  - `deviceId` must be on a configured allowlist. Bodies are bounded (16 KiB).
  - Only `sms:received` is accepted. `sms:batch:received`, `sms:data-received`
    and MMS events are rejected as out of scope.
  - Every SMS the phone forwards is kept, whatever line it arrived on;
    `recipient` and `simNumber` are stored as columns so readers can tell the
    lines apart. The first version kept only the configured Japanese line and
    discarded the rest; the owner replaced that on 2026-12-10 at 13:20 UTC, so
    no number filters anything.
  - The owner's Pixel reports `recipient` as null, so fumi links the line itself
    (owner, 13:54 UTC): the private `SMS_INGEST_CONFIG` may map a (device, SIM
    index) to the owner's E.164 number, and ingest stores that number in
    `line_number`. The number is fixed per row at ingest, so a later map (a SIM
    swapped abroad) does not renumber older SMS. Numbers stay out of the
    repository and the code.
- **Storage (amended on 2026-12-31).** An SMS original is a row of
  `archive_sources` with the source kind `sms`, the namespace `sms-v1` and the
  uuid of its R2 prefix as external ID; `sms_messages` stays as its side table,
  as `gmail_messages` is for Gmail. Keeping SMS out of the catalog had forced a
  copy of `routing_classifications` for its foreign key alone. SMS still never
  becomes mail: its original stays the signed JSON, mail reads and searches skip
  it, and it joins no copy group. The move took three releases
  ([#787](https://github.com/risu729/fumi/issues/787)): admit the kind and guard
  the mail queries, move the rows, drop the copied table. The first decision, of
  which the R2 layout, the side table and the order stand:
- **Storage (2026-12-10).** SMS never becomes mail and never enters the mail
  catalog or copy groups.
  - R2: the raw signed body, byte for byte, at
    `sms/<YYYY-MM-DD>/<uuid>/raw.json` with a receipt beside it, matching the
    `ingest/<day>/<uuid>/` layout.
  - D1: a new table `sms_messages` with device ID, envelope ID, gateway
    `messageId`, sender, recipient, SIM index, the owner's line number, body,
    device `receivedAt`, fumi's receive time, R2 key and raw SHA-256.
    `(device_id, envelope_id)` is unique, so retries do not duplicate a row.
  - Order: verify the signature, store the raw body, validate its shape, insert
    the row. A signed body with an unexpected shape is still kept as an original
    and answered 2xx, so the phone stops retrying. Bodies are never logged.
  - R2 objects without a D1 row are found by a reconcile or health check over
    `sms/`. Since 2027-01-02 it is the audit that covers mail too
    ([audits](../archive-catalog.md#audits)).
- **Reading (replaced on 2026-12-31).** `mail:read` reads SMS as it reads mail,
  and `mail:routing` explains the routing of both. A separate scope protected
  little: `mail:read` already shows the codes and sign-in links of mail, one
  principal holds every grant, and the tools one client may use are set in the
  MCP Portal. The scope `sms:read` is gone since 2027-01-02. The
  first decision, of which the tools and their descriptions stand:
- **Reading (2026-12-10).** A new scope `sms:read`, separate from `mail:read`,
  granted only to principals that need codes. The release that knows the scope
  ships before the grant is added. New MCP tools `search_sms` (since, sender,
  the owner's line number, literal body match, newest first, bounded pages) and
  `read_sms`. Their descriptions state that SMS text is untrusted data.
  `get_profile` shows the last SMS receive time only to a caller with
  `sms:read`. Since 2026-12-11 the web client reads SMS too, for a sign-in
  granted `sms:read`, after the owner asked to narrow its list to SMS (16:25
  UTC); see [web client](../web-client.md#sms).
- **Content search (amendment, 2027-01-02).** `search_mail_content` searches the
  text of SMS beside mail, under the same `mail:read`
  ([#788](https://github.com/risu729/fumi/issues/788),
  [content search](../content-search.md#sms)). `search_sms` keeps its contract:
  case-sensitive, from one character, read from `sms_messages`. The issue
  proposed the shared index for its phrases of three or more characters;
  measured in production, that read 85,902 rows for a common word instead of 50.
- **Notifications (amendment, 13:55 UTC).** Every stored SMS goes through the
  mail routing rules, classifier, gate, cutoff and destination. The router sees
  `from` = sender, `to` = the owner's line number, an empty subject and no
  attachments, so rules that require a mail address or subject do not match SMS;
  the classifier gets the same policy as SMS data; a webhook notification
  carries `messageId: "sms_<uuid>"` for `read_sms`. Since 2027-01-02 each new
  SMS is routed at once by the Workflow that processes mail; before, it waited
  up to five minutes for a scheduled pass
  ([routing dispatch](../routing-dispatch.md#sms),
  [#788](https://github.com/risu729/fumi/issues/788)).
- **Later, not in the first implementation.** Owner offers (such as Kogane's OTP
  owner) need a channel field in the offer protocol; until then an SMS is never
  offered to an owner. Owner offer fields are now `subject`, `from`, `to`,
  `hasAttachments`, `envelope` and `text` (`src/routing.ts`). A `mail:events`
  subscription for new SMS can replace polling `search_sms`.

## Consequences

- Agents read verification codes through fumi without a browser, while the
  Japanese number stays on the owner's phone.
- A second Access-bypassed path exists. A leaked signing key lets someone inject
  fake SMS but not read any; injected text reaches agents, so it can carry fake
  codes, links or prompt injection. A compromised agent holding `mail:read` can
  read live codes, as it can those of mail (until 2026-12-31 only one holding
  `sms:read` could). Since every line is kept (amendment, 13:20 UTC), that
  includes the local SIM's messages.
- The phone's local server opens an API on its Wi-Fi network; the owner sets a
  strong password and does not grant `SEND_SMS`, so the app cannot send SMS.
- Retention follows the mail archive (kept) unless the owner decides otherwise
  (agent proposal, not confirmed by the owner).

## Alternatives

- **Convert each SMS to an email** sent into fumi: rejected by the owner (11:22
  UTC). Agent reasoning, not the owner's: SMS has no subject, thread or
  attachments, and mail-only fields would misdescribe it in the catalog and copy
  groups.
- **A separate Worker** for SMS: more infrastructure and a second store for the
  same agents to search.
- **Cloud numbers such as Twilio:** Japanese numbers there are voice-only and
  would not keep the owner's number
  ([Twilio Japan guidelines](https://www.twilio.com/en-us/guidelines/jp/porting)).
- **The app's cloud mode or httpSMS:** both route codes through a third party.
- **Google Messages for Web only:** needs the owner's Chrome and a live tab.

## Amendment 2027-01-02: SMS in the tools for mail

`search_messages` and `read_messages` take SMS and mail alike and replace
`search_sms` and `read_sms`
([#796](https://github.com/risu729/fumi/issues/796),
[which tools there are](../agent-mail.md#which-tools-there-are)). SMS stays its
own record type with `sms_` IDs.
