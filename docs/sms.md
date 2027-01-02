# SMS from the owner's phone

Status: in production since 2026-12-10 13:43 UTC
([ADR 0010](adr/0010-sms-from-the-owners-phone.md), owner, 2026-12-10 11:31
UTC). Implemented: the ingest path, storage and the recovery below
(`src/sms/sms-ingest.ts`, migrations `0030_sms_messages.sql`,
`0031_sms_line_number.sql` and `0078_sms_sources.sql`), and `search_sms` and
`read_sms` (`src/sms/sms-read.ts`). The production setup and its checks are
under [Production](#production). Still open: adopting the Access bypass into
Terraform once HCP Terraform is back. The work items are in
[the roadmap](roadmap.md#phase-2e-sms-from-the-owners-phone).

fumi receives every SMS that reaches the owner's phone, on any of its lines,
from [SMS Gateway for Android](https://github.com/capcom6/android-sms-gateway)
on the owner's phone and keeps it as its own record type: a source of the same
catalog as mail, which mail reads skip. `search_mail_content` searches its text
beside that of mail.
Agents read it over MCP with the `mail:read` scope, which reads mail too. The
web client shows it among the mail of its list, with a page for each SMS
([web client](web-client.md#sms)).

## Choosing a relay for an existing number

The December 2026 comparison assumed that an existing Japanese mobile number
must remain usable while its owner is abroad. There are two independent
deliveries. The carrier must deliver the SMS to the phone, then the phone
must reach the ingest service over a data connection. A working webhook
cannot repair a roaming or subscription problem.

| Option | Existing number | Operational consequence |
| --- | --- | --- |
| Android receiver with a local-mode webhook | Yes | The phone can travel with the owner. The app must remain able to receive and retry in the background. |
| Google Messages for Web | Yes | Useful as a manual fallback. Automated reading depends on a paired browser session. |
| A second phone left at home | Yes, with the line on that phone | Removes the roaming dependency but makes local recovery harder if the phone stops. |
| Carrier forwarding | Unconfirmed | The review found no suitable documented automatic forwarding service. Recheck with the specific carrier. |
| Hosted SMS gateway or relay cloud mode | Depends on the service | Adds another party that may handle message content. |
| Rent a new number or use a shared inbox | No | A different number cannot receive messages addressed to the existing line. A shared inbox also exposes messages to others. |

For ahamo and povo, check roaming eligibility, the SIM generation, receipt of
SMS in the destination country and any contract maintenance requirements before
relying on the setup. Consult the
[ahamo overseas guide](https://ahamo.com/services/roaming-data/) and
[povo conditions](https://povo.jp/explanation/). Test the actual line with an
ordinary message. Keep the device reachable for a permission reset or app
restart. Avoid testing with a verification code.

The
[Android gateway release](https://github.com/capcom6/android-sms-gateway/releases/tag/v1.79.6)
was the version studied. Local mode avoids a cloud account for the relay. It
still requires protecting the device's management interface. Receive-only ingest
does not need permission to send SMS. Distinguish permission to receive a
broadcast from permission to read stored history.

To test a replacement, send a synthetic envelope twice with the same ID, then a
second envelope with a new ID and the same content. For one device, expect the
first and third deliveries to create records. The second is a duplicate.
Exercise a missing recipient, an unknown SIM, a delayed delivery, a changed body
and an interrupted acknowledgement. Test notification deduplication as well as
storage. The early one-line filter and mail-conversion ideas were superseded by
[ADR 0010](adr/0010-sms-from-the-owners-phone.md). See the ingest contract below
for the implemented behavior.

## Flow

```mermaid
flowchart LR
  Carrier[Japanese carrier roaming, and the local carrier] --> Phone[Owner's Pixel]
  Phone --> App[SMS Gateway for Android, local mode]
  App -->|signed POST /api/sms/ingest| Ingest[fumi Worker, Access bypassed for this path]
  Ingest --> Raw["R2 sms/&lt;day&gt;/&lt;uuid&gt;/raw.json"]
  Ingest --> Table[D1 archive_sources and sms_messages]
  Table --> MCP[search_sms, read_sms behind mail:read]
  Table --> Routing[rules, classifier, notification webhook, as for mail]
```

New SMS go through the same routing rules, classifier and notification webhook
as live mail, with an `sms_` message ID
([routing dispatch](routing-dispatch.md#sms)). Before that, an SMS whose line
number is known is offered at once to exclusive owners whose manifest reads
`channel` ([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md)). The
rest of its routing follows at once in the
[processing Workflow](processing-workflows.md#sms).

## Ingest contract

- Path: `POST /api/sms/ingest`, with no query string. Access bypasses that path
  and its subpaths (an Access path without a wildcard covers its subpaths), and
  the Worker answers 404 to every path but the exact one. `/api/smsX` and the
  other `/api/sms/*` paths keep Access.
- Headers: `X-Signature` = hex HMAC-SHA256(key, raw body + `X-Timestamp`), and
  `X-Timestamp` in Unix seconds. The key is the UTF-8 text entered in the app.
  The Worker accepts either configured key, compares with `crypto.subtle.verify`
  and rejects timestamps more than 5 minutes from its clock.
- Accepted event: `sms:received` only, from an allowlisted `deviceId`, at most
  16 KiB (counted while reading, with or without `Content-Length`).
- Lines: every SMS is kept, whichever SIM received it (owner, 2026-12-10 13:20
  UTC, [ADR 0010](adr/0010-sms-from-the-owners-phone.md)). `recipient` and
  `simNumber` are stored as the phone sent them, and `line_number` is the
  owner's number for that SIM from the configuration (below), so `search_sms`
  results show the line.
- Deduplication: `(deviceId, id)`; the app repeats the envelope `id` on every
  retry. `payload.messageId` is content-derived and is stored only as a column.

Responses. Checks run in this order: path, origin, method, encoding, declared
`Content-Length`, configuration, signature headers and timestamp, body size
while reading, signature, then the body. The app retries every non-2xx answer,
so a refusal that configuration can fix (403, 422, 503) is retried until it is
fixed or the app gives up (about 15 attempts).

| Status | Body | When |
| --- | --- | --- |
| 404 | `not_found` | Another path or a query string |
| 403 | `origin_not_allowed` | Another host, or an `Origin` header for another origin |
| 405 | `method_not_allowed` | Not `POST` |
| 415 | `content_encoding_not_allowed` | `Content-Encoding` is set |
| 413 | `body_too_large` | Above 16 KiB, declared or read, or a `Content-Length` that is not a number |
| 503 | `sms_not_configured` | Secrets missing or invalid (the log says which) |
| 401 | `signature_invalid`, `timestamp_invalid` | Missing or wrong signature, stale timestamp |
| 403 | `device_not_allowed` | Signed, but `deviceId` is not on the allowlist |
| 422 | `event_not_accepted` | Signed, but not `sms:received` |
| 200 | `{"status":"duplicate"}` | The envelope is already stored; nothing stored |
| 200 | `{"status":"stored"}` | Stored (raw, row and receipt) |
| 200 | `{"status":"malformed"}` | Signed, but not the documented shape; raw and receipt kept, no row |

The log line per request (`{"event":"sms_ingest",...}`) carries only the status
and code: never the text, sender, numbers or device ID. These are logged as
errors, because a real SMS may be waiting on them: `sms_config_invalid`,
`device_not_allowed`, `event_not_accepted`, `malformed` and `storage_failed`
(the request answered 500 and the phone retries).

## Storage

- R2 `sms/<YYYY-MM-DD>/<uuid>/raw.json`: the signed body byte for byte, with
  metadata `schemaVersion`, `receivedAt` (fumi's UTC time), `sha256` and
  `signature: verified`. The day is fumi's receive day in UTC.

- R2 `sms/<YYYY-MM-DD>/<uuid>/receipt.json`, written last:

  ```json
  {
    "schemaVersion": 1,
    "id": "sms_<uuid>",
    "status": "stored",
    "receivedAt": "2026-12-10T11:15:00.000Z",
    "raw": { "key": "sms/2026-12-10/<uuid>/raw.json", "size": 312, "sha256": "<hex>" },
    "deviceId": "<device>",
    "envelopeId": "<envelope id>"
  }
  ```

  `status` is `stored`, `duplicate` (with `duplicateOf`, the stored row's id) or
  `malformed` (with `reason`: `invalid_json`, `invalid_envelope`,
  `invalid_payload` or `event_not_accepted`).

- D1 `mail_previews`: the start of the text and its verification code for the
  web client, written in the same batch as the next row
  ([verification codes](verification-codes.md)).

- D1 `sms_messages` (migration `0030_sms_messages.sql`): `sms_id` (`sms_<uuid>`,
  the same uuid as the R2 prefix), `device_id`, `envelope_id`, `message_id`,
  `sender`, `recipient`, `sim_number`, `body`, `device_received_at` (as the
  phone sent it), `received_at` (fumi, UTC), `raw_key` and `raw_sha256`.
  `(device_id, envelope_id)` is unique. `line_number` (migration
  `0031_sms_line_number.sql`) is set when the row is written, from the
  configured map, and fumi never changes it later, so a new map (a SIM swapped
  abroad) leaves older SMS with the number they arrived on. It is null when the
  SIM has no configured number, and for SMS stored before the column existed or
  before `lines` was set, until an operator fills it in.

- D1 `archive_sources`: the SMS as a source of the catalog, beside mail
  ([one catalog](archive-catalog.md#one-catalog-for-every-channel)), written in
  the same batch. A `duplicate` or `malformed` body gets no row in either table.

When a request stops before its receipt, an
[audit](archive-catalog.md#audits) finishes it (`finishSms`), and starts its
processing when it is stored: every hour for the last three UTC days, and for
any day when an operator starts the full audit. It does what the request would
have done: the row, or `duplicate` or `malformed`, then the receipt. A raw
object whose own row exists already gets a `stored` receipt. An SMS with a
`duplicate` or `malformed` receipt is never given a row, a preview or a search
entry. The row gets `line_number` from the map in force then, or none when the
configuration cannot be parsed.

fumi trusts a raw object only when its metadata says `signature: verified` and
its bytes match the recorded SHA-256. Otherwise the audit logs
`archive_recovery` with the code `sms_not_verified`, fails its run and leaves
the object for an operator.

## Configuration

Three optional Worker secrets. Without `SMS_SIGNING_KEY` and `SMS_INGEST_CONFIG`
the path answers 503 and stores nothing. Set them in the GitHub `production`
environment, and the next deploy sends them
([Worker secrets](repository-conventions.md#worker-secrets)).

- `SMS_SIGNING_KEY`: the signing key text set in the app, 32 to 256 characters.

- `SMS_SIGNING_KEY_PREVIOUS`: only during a rotation. Copy the current key here,
  put the new key in `SMS_SIGNING_KEY`, deploy, change the app, then delete this
  secret in GitHub and on the Worker. GitHub never shows a stored secret, so
  read the current key in the app or the owner's password manager.

- `SMS_INGEST_CONFIG`: the phones allowed to send and the owner's number on each
  of their SIMs, for example (synthetic values):

  ```json
  {
    "deviceIds": ["ffffffff00000000"],
    "lines": [
      { "deviceId": "ffffffff00000000", "simNumber": 1, "number": "+817000000000" },
      { "deviceId": "ffffffff00000000", "simNumber": 2, "number": "+61400000000" }
    ]
  }
  ```

  `deviceIds` holds 1 to 8 IDs of at most 128 characters. `lines` is optional:
  at most 16 entries, each a listed device, a SIM index from 1 to 8 (the app's
  `simNumber`) and an E.164 number, with no repeated (device, SIM index) and no
  other key. The phone does not report its own number (`recipient` is null on
  the owner's Pixel), so this map is how fumi knows which line an SMS arrived on
  (owner, 2026-12-10 13:54 UTC). Change it when a SIM is swapped. A SIM index
  without an entry still delivers; its SMS has no `line_number`. An invalid
  `lines` makes the whole configuration invalid, so the path answers 503 and the
  phone retries until it is fixed: after changing the secret, an unsigned POST
  must still answer 401 `signature_invalid`, not 503. Other top-level keys are
  ignored (a `line` key from the first version no longer filters anything), so a
  misspelled `lines` silently records no number; check `line_number` on the next
  SMS.

The device ID, numbers and keys are private configuration and never belong in
this repository.

## Reading

`mail:read` reads SMS as it reads mail
([agent mail API](agent-mail.md#authentication-and-sender-policy)). Every line
of the phone is kept, so it reads the local SIM's messages as well as the
Japanese line's. Until 2027-01-01 SMS had a scope of its own, `sms:read`
([ADR 0010](adr/0010-sms-from-the-owners-phone.md)). To let a client read mail
but no SMS, turn `search_sms`, `read_sms` and `search_mail_content` off for it
in the MCP Portal: that search covers the text of SMS too.

- `search_sms`: newest first by `received_at`, then `sms_id`. Optional `since`
  (an ISO 8601 time; receive time at or after it), `sender` (exact, as the phone
  reported it), `line_number` (exact E.164 number of the owner's line) and
  `text` (literal, case-sensitive substring, 1 to 200 characters); `max_results`
  1 to 50 (default 20) and `next_page_token`, valid only with the same filters.
  Each result has `id`, `sender`, `recipient`, `sim_number`, `line_number`,
  `received_at`, `device_received_at` and up to 2,000 characters of `text` with
  `text_truncated`. It reads `sms_messages` itself
  ([why not the index](content-search.md#sms)). Storing an SMS writes that index
  too: if the write fails, the whole row does, the route answers 500, and the
  phone's retry or an [audit](archive-catalog.md#audits) stores it later.
- `search_mail_content`: a phrase of 3 or more characters, in any letter case,
  over mail and SMS together ([content search](content-search.md#sms)).
- `read_sms`: one `sms_` ID with the whole `text`, `gateway_message_id` (the
  app's content-derived `messageId`), `raw_sha256` of the stored original and
  `routing_outcome`: what the routing did with it, in the shape `read_email` has
  ([agent mail API](agent-mail.md)), null while no routing job exists and when
  its record says nothing.
  The device ID and the R2 key are not returned.
- `explain_routing` takes an `sms_` ID from a caller with `mail:routing`, and
  returns the evidence behind that outcome: the deciding
  rule, owner or classifier answer, with the rule set it was decided under
  ([explanation](routing-shadow.md#reading-rules-and-their-usage-over-mcp)). The
  web client shows the same on the SMS's page
  ([handling](web-client.md#handling)). The owner asked on 2026-12-28 at 06:20
  UTC to see how rules were applied to an SMS as for mail.
- `get_profile` adds `sms: {status, last_received_at, content_trust}` only for a
  caller with `mail:read`.
- Pages walk backwards from the first page's newest row, so an SMS that arrives
  while paging is not on a later page. To wait for a new code, repeat the first
  page (with `since`).

Both tool descriptions and every result say that SMS text is untrusted data: a
message can carry fake codes, links or prompt injection, and an injected message
reaches agents if the signing key leaks.

## Phone setup

1. Install the APK from the project's GitHub releases. Android 15 and later grey
   out the SMS permission for sideloaded apps; allow it from the app's info
   screen.
2. Grant `RECEIVE_SMS` and `READ_PHONE_STATE` only. Do not grant `SEND_SMS`.
3. Choose local mode (no account). Change the local server password, and replace
   the default 8-character webhook signing key with a random key of at least 32
   bytes.
4. Turn off battery optimization for the app.
5. From a computer on the same Wi-Fi, register one webhook for `sms:received`
   with the fumi URL.
6. Do not re-send old messages from the app (export or re-process): each re-send
   has a new envelope `id`, so fumi stores it again as a new row.

Learned on the owner's Pixel 9a (Android 17, app v1.79.6, 2026-12-10):

- Google Play Protect blocks the install because the app targets an older
  Android; the owner chose "Install anyway" on the phone. It reported no
  malware.
- Starting the local server let Android add `SEND_SMS`, `READ_SMS`,
  `RECEIVE_MMS` and `READ_PHONE_NUMBERS` without a prompt, because a permission
  of the same group was already granted. They were revoked about two minutes
  later and set to "don't ask again"; check the app's permissions after every
  start.
- Webhooks are sent only while the local server runs, so it stays on, with
  "Start on boot" on.
- The local API's webhook list is reached over USB: `adb forward` to the phone's
  port and the HOME tab's basic-auth credentials; the device ID is `id` in
  `GET /devices`.
- This phone reports `recipient` as `null`; `sim_number` tells the lines apart,
  and `line_number` names them once `lines` is configured.

## Production

Set up on 2026-12-10 with the owner (UTC times; JST is +9 h):

- 12:41: the Access application `Fumi SMS ingest` (bypass, this path only) and
  its policy, and the zone rate-limit rule widened to this path, created through
  the Cloudflare API while HCP Terraform was suspended (owner's choice, 12:40);
  risu729/infra#247 imports them once HCP is back.
- 12:47: `sms:read` added to the owner's grant in `MAIL_GRANTS` (owner, 12:46).
- 13:07: `SMS_SIGNING_KEY` set by the owner with the CLI; the key lives in the
  owner's password manager and in the app.
- 13:31: `SMS_INGEST_CONFIG` set to the phone's device ID only.
- 13:38: one webhook for `sms:received` registered on the phone, with no SIM
  filter.
- 14:31: fumi#317 (SMS notifications) and risu729/tayori#57 deployed, with the
  owner's approval (14:29).
- 14:34: `SMS_INGEST_CONFIG` gained `lines` for both SIM indexes of the phone
  (the numbers stay in the secret), and the 13:43 SMS was given its
  `line_number` by hand (the only row stored before the column).

Checks: at 12:42, `POST /api/smsX` and `POST /mcp` without credentials got
Access's 401 and `POST /api/sms/ingest/x` got the Worker's 404; at 13:38 an
unsigned `POST /api/sms/ingest` got the Worker's 401 `signature_invalid`. At
13:43 a real SMS to the Japanese line was stored once (one `sms_messages` row,
`sim_number` 1, raw and receipt in R2), delivered by the app on its first
attempt. At 14:34 an unsigned POST still got 401 `signature_invalid`, so the new
configuration parses. At 14:36 the first scheduled pass after the deploy routed
that SMS: no rule matched, the classifier answered `ignore`
(`model_policy_exclusion`), and no notification was sent. A real SMS has not yet
been notified to tayori end to end.

## Acceptance

- Without Access credentials, `POST /api/sms/ingest` reaches the Worker and an
  unsigned request gets 401; `/api/smsX` and `/mcp` still get Access 401.
- A real SMS appears in `search_sms` with one row after the phone's retries, on
  either line, with its `recipient` or `sim_number`.
- A caller without `mail:read` gets no SMS from any tool, including
  `get_profile`.
