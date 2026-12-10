# SMS from the owner's phone

Status: accepted design, not implemented
([ADR 0010](adr/0010-sms-from-the-owners-phone.md), owner, 2026-12-10 11:31 UTC).
Nothing on this page is deployed yet. The work items are in
[the roadmap](roadmap.md#phase-2e-sms-from-the-owners-phone).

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

- Path: `POST /api/sms/ingest`. Every other `/api/sms*` path keeps Access.
- Headers: `X-Signature` = hex HMAC-SHA256(key, raw body + `X-Timestamp`), and
  `X-Timestamp` in Unix seconds. The Worker accepts either of two configured keys,
  compares with `crypto.subtle.verify` and rejects timestamps more than 5 minutes
  from its clock.
- Accepted event: `sms:received` only, from an allowlisted `deviceId`, at most
  16 KiB.
- Kept line: `payload.recipient` equal to the configured number; if `recipient` is
  `null`, `payload.simNumber` equal to the configured SIM index. Other lines are
  answered 2xx and not stored.
- Deduplication: `(deviceId, id)`; the app repeats the envelope `id` on every retry.
  `payload.messageId` is content-derived and is stored only as a column.
- Responses: 2xx for stored, discarded or signed-but-malformed bodies (the original is
  kept), so the phone does not retry them; 401 for a bad signature or stale
  timestamp; 413 above the size limit. The app retries every non-2xx answer.

The number, SIM index, device ID and keys are private configuration and never belong
in this repository.

## Phone setup

1. Install the APK from the project's GitHub releases. Android 15 and later grey out
   the SMS permission for sideloaded apps; allow it from the app's info screen.
2. Grant `RECEIVE_SMS` and `READ_PHONE_STATE` only. Do not grant `SEND_SMS`.
3. Choose local mode (no account). Change the local server password, and replace the
   default 8-character webhook signing key with a random key of at least 32 bytes.
4. Turn off battery optimization for the app.
5. From a computer on the same Wi-Fi, register one webhook for `sms:received` with
   the fumi URL.

## Acceptance

- Without Access credentials, `POST /api/sms/ingest` reaches the Worker and an
  unsigned request gets 401; `/api/smsX` and `/mcp` still get Access 401.
- A real SMS to the configured line appears in `search_sms` with one row after the
  phone's retries; an SMS to the other line is not stored.
- A caller without `sms:read` gets no SMS from any tool, including `get_profile`.
