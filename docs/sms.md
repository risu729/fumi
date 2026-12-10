# SMS from the owner's phone

Status: accepted design
([ADR 0010](adr/0010-sms-from-the-owners-phone.md), owner, 2026-12-10 11:31 UTC).
Implemented: the ingest path, storage and the reconcile below (`src/sms-ingest.ts`,
migration `0030_sms_messages.sql`), and the `sms:read` scope with `search_sms` and
`read_sms` (`src/sms-read.ts`). Not yet done: granting `sms:read` to a principal, the
Access bypass and WAF rule in risu729/infra, and the phone setup. The
work items are in [the roadmap](roadmap.md#phase-2e-sms-from-the-owners-phone).

fumi receives SMS for the owner's Japanese number from
[SMS Gateway for Android](https://github.com/capcom6/android-sms-gateway) on the
owner's phone and keeps it as its own record type, separate from mail. Agents read it
over MCP with the `sms:read` scope.

## Flow

```mermaid
flowchart LR
  Carrier[Japanese carrier, roaming] --> Phone[Owner's Pixel]
  Phone --> App[SMS Gateway for Android, local mode]
  App -->|signed POST /api/sms/ingest| Ingest[fumi Worker, Access bypassed for this path]
  Ingest --> Raw["R2 sms/&lt;day&gt;/&lt;uuid&gt;/raw.json"]
  Ingest --> Table[D1 sms_messages]
  Table --> MCP[search_sms, read_sms behind sms:read]
```

## Ingest contract

- Path: `POST /api/sms/ingest`, with no query string. Access bypasses that path and
  its subpaths (an Access path without a wildcard covers its subpaths), and the Worker
  answers 404 to every path but the exact one. `/api/smsX` and the other `/api/sms/*`
  paths keep Access.
- Headers: `X-Signature` = hex HMAC-SHA256(key, raw body + `X-Timestamp`), and
  `X-Timestamp` in Unix seconds. The key is the UTF-8 text entered in the app. The
  Worker accepts either configured key, compares with `crypto.subtle.verify` and
  rejects timestamps more than 5 minutes from its clock.
- Accepted event: `sms:received` only, from an allowlisted `deviceId`, at most
  16 KiB (counted while reading, with or without `Content-Length`).
- Kept line: `payload.recipient` equal to a configured number, compared without
  spaces, hyphens, dots or parentheses; if `recipient` is `null` or absent,
  `payload.simNumber` equal to the configured SIM index. Other lines are answered
  2xx and not stored.
- Deduplication: `(deviceId, id)`; the app repeats the envelope `id` on every retry.
  `payload.messageId` is content-derived and is stored only as a column.

Responses. Checks run in this order: path, origin, method, encoding, declared
`Content-Length`, configuration, signature headers and timestamp, body size while
reading, signature, then the body. The app retries every non-2xx answer, so a refusal
that configuration can fix (403, 422, 503) is retried until it is fixed or the app
gives up (about 15 attempts).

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
| 200 | `{"status":"discarded"}` | Another line; nothing stored |
| 200 | `{"status":"duplicate"}` | The envelope is already stored; nothing stored |
| 200 | `{"status":"stored"}` | Stored (raw, row and receipt) |
| 200 | `{"status":"malformed"}` | Signed, but not the documented shape; raw and receipt kept, no row |

The log line per request (`{"event":"sms_ingest",...}`) carries only the status and
code: never the text, sender, numbers or device ID. These are logged as errors,
because a real SMS may be waiting on them: `sms_config_invalid`,
`device_not_allowed`, `event_not_accepted`, `malformed`, `storage_failed` (the
request answered 500 and the phone retries) and `recipient_not_listed_on_kept_sim` (a
discarded message whose `recipient` is not listed but whose `simNumber` is the
configured SIM index: most likely the kept line in a form `recipients` lacks).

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
  `malformed` (with `reason`: `invalid_json`, `invalid_envelope`, `invalid_payload`
  or `event_not_accepted`).

- D1 `sms_messages` (migration `0030_sms_messages.sql`): `sms_id` (`sms_<uuid>`, the
  same uuid as the R2 prefix), `device_id`, `envelope_id`, `message_id`, `sender`,
  `recipient`, `sim_number`, `body`, `device_received_at` (as the phone sent it),
  `received_at` (fumi, UTC), `raw_key` and `raw_sha256`. `(device_id, envelope_id)`
  is unique.

The scheduled run (every 5 minutes) reconciles the `sms/` prefixes of the last
three UTC days (today included), at most four list pages of 1,000 objects each per
day: a `raw.json` without a `receipt.json`, older than 10 minutes, is finished
the same way a request finishes it (row, or `duplicate`, then the receipt; a raw
whose own row already exists gets a `stored` receipt). It
trusts a raw object only when its metadata says `signature: verified` and its bytes
match the recorded SHA-256; otherwise it counts it as `invalid`, logs
`{"event":"sms_reconcile",...}` as an error and leaves it for an operator. A raw
object from before the last three UTC days is not looked at again, so an outage of
the scheduled run longer than two days needs a manual check.

## Configuration

Three optional Worker secrets. Without `SMS_SIGNING_KEY` and `SMS_INGEST_CONFIG` the
path answers 503 and stores nothing. Set them with the API or CLI (for example
`cf workers secrets update`), not the dashboard: a dashboard edit marks the Worker
as deployed from the dashboard and breaks the next CI deploy.

- `SMS_SIGNING_KEY`: the signing key text set in the app, 32 to 256 characters.

- `SMS_SIGNING_KEY_PREVIOUS`: only during a rotation. Copy the current key here,
  put the new key in `SMS_SIGNING_KEY`, change the app, then delete this secret.

- `SMS_INGEST_CONFIG`: the device and the kept line, for example (synthetic values):

  ```json
  {
    "deviceIds": ["ffffffff00000000"],
    "line": { "recipients": ["+817000000000", "07000000000"], "simNumber": 2 }
  }
  ```

  `deviceIds` holds 1 to 8 IDs of at most 128 characters. `recipients` lists every
  form the phone reports for the kept line (1 to 4, at most 32 characters each);
  `simNumber` (1 to 8) is optional and used only when `recipient` is null.

The number, SIM index, device ID and keys are private configuration and never belong
in this repository.

## Reading

`sms:read` is a scope of its own: no mail scope grants SMS, and `sms:read` grants no
mail ([agent mail API](agent-mail.md#authentication-and-sender-policy)). A principal
with only `sms:read` sees `get_profile`, `search_sms` and `read_sms`.

- `search_sms`: newest first by `received_at`, then `sms_id`. Optional `since` (an
  ISO 8601 time; receive time at or after it), `sender` (exact, as the phone reported
  it) and `text` (literal, case-sensitive substring, 1 to 200 characters);
  `max_results` 1 to 50 (default 20) and `next_page_token`, valid only with the same
  filters. Each result has `id`, `sender`, `recipient`, `sim_number`, `received_at`,
  `device_received_at` and up to 2,000 characters of `text` with `text_truncated`.
- `read_sms`: one `sms_` ID with the whole `text`, `gateway_message_id` (the app's
  content-derived `messageId`) and `raw_sha256` of the stored original. The device ID
  and the R2 key are not returned.
- `get_profile` adds `sms: {status, last_received_at, content_trust}` only for a
  caller with `sms:read`.
- Pages walk backwards from the first page's newest row, so an SMS that arrives while
  paging is not on a later page. To wait for a new code, repeat the first page (with
  `since`).
- Release order: deploy a version that knows `sms:read` before naming it in
  `MAIL_GRANTS`, and while a grant names it, do not roll back to, or gradually deploy
  beside, an older version: an older version rejects the whole secret, so every
  principal gets no access.

Both tool descriptions and every result say that SMS text is untrusted data: a message
can carry fake codes, links or prompt injection, and an injected message reaches agents
if the signing key leaks.

## Phone setup

1. Install the APK from the project's GitHub releases. Android 15 and later grey out
   the SMS permission for sideloaded apps; allow it from the app's info screen.
2. Grant `RECEIVE_SMS` and `READ_PHONE_STATE` only. Do not grant `SEND_SMS`.
3. Choose local mode (no account). Change the local server password, and replace the
   default 8-character webhook signing key with a random key of at least 32 bytes.
4. Turn off battery optimization for the app.
5. From a computer on the same Wi-Fi, register one webhook for `sms:received` with
   the fumi URL.
6. Do not re-send old messages from the app (export or re-process): each re-send has
   a new envelope `id`, so fumi stores it again as a new row.

## Acceptance

- Without Access credentials, `POST /api/sms/ingest` reaches the Worker and an
  unsigned request gets 401; `/api/smsX` and `/mcp` still get Access 401.
- A real SMS to the configured line appears in `search_sms` with one row after the
  phone's retries; an SMS to the other line is not stored.
- A caller without `sms:read` gets no SMS from any tool, including `get_profile`.
