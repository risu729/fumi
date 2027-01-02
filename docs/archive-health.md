# Bounded archive health observations

`getMailHealth(env, principal)` is a read-only aggregate for an authenticated
`mail:read` principal. The application exposes it as `get_mail_health`; it does
not configure an alert receiver, send notifications, purge data or contact a
mail provider. No additional resource, permission or private configuration is
required.

The helper reads only D1. Original `stored`, `missing` and `unknown` counts
describe the catalog's observations of R2 originals: stored means
`raw_state=present`, missing means `missing`, and invalid evidence is unknown.
It does not list R2, read original mail or verify that a previously observed
object still exists or matches its saved hash. A later
[audit](archive-catalog.md#audits) can change these observations. The report
never claims a live bucket inventory or a complete archive.

Retained validated ingress snapshots report known archive-capture and Gmail
forwarding failures separately. V1 and v3 receipts both count as forwarding
failures; v3 adds a [failure reason](ingress.md#forward-failure-reasons). V2
standalone receipts were retired on 2026-12-31
([#804](https://github.com/risu729/fumi/issues/804)). V4
[Gmail relay](gmail-relay.md#health) receipts count intentional forwarding
omission as `receipt_forward_skipped` (neither successful forwarding nor a
forwarding failure) and also as `receipt_gmail_relay`; `gmail_relay` counts
relayed deliveries, including dropped copies, over its own 1,000-row window. V5
[receipts written before the forward settles](ingress.md#receipts-written-before-the-forward-settles-v5)
count as `receipt_forward_not_recorded`, not as skipped: the mail was forwarded
and the outcome is only in the log. Their forward failures are not counted, and
a v5 row never marks an older failure as recovered. A failure remains known when
a later scan finds the receipt object missing. Missing, malformed or absent
snapshots are unknown; they do not prove successful capture or forwarding. Gmail
imports have no SMTP forwarding receipt and are not counted as failed ingress
snapshots. Recipient addresses, object keys, Message-ID headers, cursors, policy
text and provider error text are never returned. The only message identifiers
returned are the opaque `mail_` IDs of
[failed forwards](#failed-forwards-and-retry-recovery).

MIME coverage distinguishes current complete extractions, blocked records,
present originals awaiting an extraction, and stale/unverifiable results.
Processing counts describe pipeline jobs, so they are not counts of distinct
mail or proof of delivery. Copy grouping (`copy_grouping`) counts, over the same
mail window, originals indexed, blocked or pending for
[copy grouping](copy-grouping.md#reads), the rest as unknown, Message-ID
conflicts, and originals in a group with more than one copy. A counted identity
row is one collapsed reads use: the current version, written for the catalog's
SHA-256, on a present original.

Of the sections over the catalog, only `catalog` counts an SMS, in its totals
and as `sms_sources`. The MIME, copy grouping and forwarding sections look at
mail alone
([one catalog](archive-catalog.md#one-catalog-for-every-channel)).

Each catalog and processing section examines at most the latest
1,000 inserted rows. One additional row
determines whether a window is truncated. These are insertion-order windows, not
a list of all outstanding failures or the newest state changes. An older failed
source may be outside the window. Missing optional tables or failed queries make
the affected section explicitly unknown. A missing scan checkpoint is also
unknown. `completed_listing_passes` counts the
[full audits](archive-catalog.md#audits) of R2 that ended, with the sweeps
before them, and not upstream email acceptance. `listing_in_progress` is 1 while
a full audit runs.

`mail_state` counts [mail state](mail-state.md): `start_set` (1 once the state
start time is set), `new` (live mail and SMS received since then that nobody has
decided), `new_over_1_day` (those received more than a day ago), `kept`, and
`kept_over_7_days` (kept rows last changed more than seven days ago). It reads
up to 1,000 undecided items and 1,000 kept rows, not an insertion-order window
(`selection: "state_rows"`); past either limit it is truncated, and the counts
cover the oldest of them, so the over-a-day and over-seven-days counts are still
lower bounds.

`mail_list` describes the [list table](archive-catalog.md#the-list-table):
`items` (live mail and SMS with a row), `marked` (rows waiting to be computed
again, normally none or a few just changed), `missing` (live mail or SMS without
a row) and `different` (among the newest up-to-date rows, at most 50, counted in
`window.records`: rows whose values are not what a fresh computation gives).
`missing` and `different` are defects whenever they are not zero. The first
three cover the whole table.

There are at most 12 fixed read queries and a shared five-second deadline.
An expired query cannot start further queries; a database operation already in
flight may finish later. Sections are not a single transactional snapshot.
Counts and truncation apply only to their stated window, even when every
reported count is zero. `archive_completeness` is always `unknown`: uncataloged
objects and events that left no surviving catalog or receipt evidence are
invisible here. The number of unseen ingress events and total mailbox size
remain `null`.

Synthetic workerd tests cover empty/unknown coverage, capture and forwarding
failures, forwarding failure codes, the failed forward list cap and closed
output shape, recovery through the same Message-ID, malformed receipt evidence,
MIME/job states, archived import source counts, window limits, missing schema,
scope enforcement and stalled queries. They do not establish production receipt,
a live R2 inventory or end-to-end mail capture completeness.

## Failed forwards and retry recovery

Status (2026-11-22 07:52 UTC): implemented for
[#138](https://github.com/risu729/fumi/issues/138). Before this, health only
counted forwarding failures, and finding the failed messages needed direct D1
access.

Until 2026-11-23 a forward failure usually threw, Email Routing reported a
temporary failure, and the sender retried. Since then the handler throws only
when the original or its receipt was not stored as well
([delivery and storage boundaries](ingress.md#delivery-and-storage-boundaries)),
so the sender no longer retries a failed forward of a stored original: it is in
fumi, not in Gmail, and usually stays `unrecovered`. For older rows and retries
after a storage failure, each attempt is its own ingress row, so the failure
count overstates mail that never reached the destination.
`sections.forward_failures` reads the same 1,000-row window as the catalog
section and returns:

```json
{
  "counts": {
    "receipt_forward_failures": 3,
    "receipt_forward_failures_recovered": 1,
    "receipt_forward_failures_unrecovered": 1,
    "receipt_forward_failures_recovery_unknown": 1
  },
  "failed_forwards": [
    {"id": "mail_<uuid>", "received_at": "2026-11-21T01:00:00.000Z", "code": "rejected_permanent", "smtp_status": "5.7.1", "recovery": "unrecovered", "recovered_by": null},
    {"id": "mail_<uuid>", "received_at": "2026-11-21T00:30:00.000Z", "code": "timeout", "smtp_status": null, "recovery": "unknown", "recovered_by": null},
    {"id": "mail_<uuid>", "received_at": "2026-11-21T00:00:00.000Z", "code": "forward_failed", "smtp_status": null, "recovery": "recovered", "recovered_by": "mail_<uuid>"}
  ],
  "failed_forwards_truncated": false
}
```

The section also carries the usual `status` and `window`. The list holds at most
the 20 newest failures by `received_at`; the counts cover every failure in the
window, and `failed_forwards_truncated` says when the list is shorter. `code`
and `smtp_status` come from the retained receipt snapshot
([forward failure reasons](ingress.md#forward-failure-reasons)); failures
recorded before reasons existed show `forward_failed` and `null`. Pass an `id`
to `read_messages` for the message itself.

`recovery` is `recovered` when a later ingress row in the window was forwarded
(a v5 row never is, so new failures are rarely marked recovered), its current
MIME extraction has the same `Message-ID` header and its receipt has the same
envelope sender (`envelope.from`); `recovered_by` names the earliest such row.
It is `unrecovered` when the failed row has a usable Message-ID and no such row
exists, and `unknown` when its extraction is missing, pending, blocked or stale
or has no usable Message-ID. A usable Message-ID has a non-empty part on each
side of `@` once angle brackets are trimmed, so `<>` (what the parser returns
for an empty header), `<@host>` or `<id@>` give `unknown` rather than matching
every other mail with the same degenerate value (review fix, 2026-11-22 14:00
UTC). The match reads `mail_extractions.metadata_json` and the receipt snapshot,
so it needs no new index or migration; the 1,000-row window bounds its cost.
Matching is deliberately narrow:

- `recovered_by` is a later forwarded copy of the same message, not necessarily
  a retry. One message delivered to two aliases arrives as two ingress rows with
  the same Message-ID and envelope sender, so a failure to one alias reads as
  `recovered` by the sibling copy to the other alias even if the failed delivery
  was never retried. Check which alias `recovered_by` was addressed to.
- A sender's resend under a new Message-ID counts as `unrecovered`. Subject was
  not used: two distinct mails can share it. Envelope sender alone is not a key
  either, but a different envelope sender rules a match out, so a sender reusing
  another sender's Message-ID does not count.
- A forwarded copy received before the failure, or at the same instant, is not a
  recovery.
- The parsed header values are compared exactly, angle brackets and letter case
  included; a genuine retry carries the same bytes.
- Message-ID is an untrusted header. A recovery is a hint that the destination
  accepted an attempt of the same message, not proof of Gmail inbox placement.
  Any sender who knows a failed message's Message-ID and can send from the same
  envelope sender, including the original sender reusing a constant Message-ID,
  can make that failure read as `recovered` by getting a later message with the
  same header forwarded. Check the `recovered_by` message before relying on a
  recovery.
- A retry outside the window, not yet cataloged, or without a current extraction
  is not seen, so the failure stays `unrecovered` until that retry is extracted.

Treat `receipt_forward_failures_unrecovered` and `recovery_unknown` as the
messages to check in Gmail. Since 2026-12-11 a stored original gets a v5 receipt
that does not hold the forward's outcome, so this list holds only forwards whose
original was not stored, `invalid_target`, and older mail; other failures are in
the `ingest` log line
([v5 receipts](ingress.md#receipts-written-before-the-forward-settles-v5)).
