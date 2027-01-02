# Archive catalog and reconciliation

The D1 catalog records what the R2 archive holds, and an hourly audit of the
last days brings in what a stopped request left out. It reads the receipts of
the archive, including v1 forwarding, v3 classified forwarding-failure receipts
([forward failure reasons](ingress.md#forward-failure-reasons)), v4
[Gmail relay](gmail-relay.md#archived-relays) and v5
[receipts written before the forward settles](ingress.md#receipts-written-before-the-forward-settles-v5)
(v2 standalone receipts were retired on 2026-12-31 in
[#804](https://github.com/risu729/fumi/issues/804)). It preserves
`ingest/YYYY-MM-DD/<UUID>/raw.eml` and `receipt.json` without rewriting or
moving them.

## Identity and evidence

An ingress UUID identifies an Email Worker invocation, not a logical email.
Source identity is namespaced by source kind, namespace and external ID.
Identical bytes from separate deliveries remain separate sources. SHA-256 is
content evidence, never a unique message identifier. The separate
[historical Gmail importer](gmail-import.md) retains
account/message/thread/label provenance with deterministic UUID-shaped Fumi
identities. Its `gmail` source kind has no SMTP forwarding outcome and never
emits historical mail notifications. Recording it restores its provider
provenance from the private Gmail receipt; incomplete pairs remain coverage
issues. Outgoing submissions retain their own independent identities. The
`mailbox_export` source kind (migration `0026_mailbox_export_source.sql`,
[ADR 0006](adr/0006-outlook-pst-import.md)) holds originals converted from a
mailbox export such as an [Outlook PST file](outlook-pst-import.md). Like
`gmail`, the catalog refuses SMTP forwarding evidence and notifications for it.
Recording restores each original's `pst_messages` row from its
`outlook-pst-v1` receipt, as it does Gmail provenance; a raw object marked
`mailbox_export` without a valid receipt is a coverage issue. The migration
rebuilds `archive_sources` with every rowid and index kept and restores both
routing tables around the rebuild, as `0014` did.

### One catalog for every channel

`archive_sources` holds the original of every message, whatever channel it
arrived on. What only one channel has lives in a side table keyed by `raw_key`:
`gmail_messages`, `pst_messages` and `sms_messages`. Everything else about a
message (routing jobs, offers and classifications, mail state) is keyed by the
same `raw_key` and shared. Never copy such a table for one channel: the copy's
only reason was a foreign key, and every reader then needs a branch
([#787](https://github.com/risu729/fumi/issues/787)). `test/sms-source.test.ts`
fails when a table has the columns of another one or is named after it. The one
such copy, `sms_routing_classifications`, was merged into
`routing_classifications` by `0078_sms_sources.sql` and dropped by
`0080_drop_sms_routing_classifications.sql`.

Migration `0076_sms_source.sql` admits the `sms` source kind
([ADR 0010](adr/0010-sms-from-the-owners-phone.md)), rebuilding the table as
`0026` did, and `0078_sms_sources.sql` adds the row of every SMS stored before
it. Its source ID is the kind `sms`, the namespace `sms-v1` and the uuid of its
R2 prefix, and [ingest](sms.md#storage) writes it with the `sms_messages` row in
one batch. `receipt_snapshot` and `forward_status` stay null, and `raw_size` is
null for an SMS stored before the Worker that writes it. An
[audit](#audits) finishes an interrupted one.
An SMS has no MIME original, no SMTP forwarding outcome and no `mail_` ID, so
every query that reads the catalog as mail filters with `MAIL_SOURCE_SQL`
(`src/shared/mail-record.ts`), unless it names one source kind or joins a table
only mail has, such as `mail_extractions`. That covers the mail reads, search,
the processing and identity repairs and the operator retries. In
`get_mail_health`, `sections.catalog` counts SMS as `sms_sources`; the MIME,
copy and forwarding sections sample mail only.

### What D1 holds

D1 holds rows that are looked up, joined or sorted. Bytes that are only read
whole go in the private bucket: an original under its ingest key, and what fumi
makes or takes out of one (an attachment, an image, a drawn logo) under a key
with its own SHA-256, written before the row that names it
([#774](https://github.com/risu729/fumi/issues/774)).
[`test/migration-blobs.test.ts`](../test/migration-blobs.test.ts) fails for a
migration that adds a `BLOB` column.

### The list table

`mail_list_items` (migration `0083_mail_list_items.sql`,
[#769](https://github.com/risu729/fumi/issues/769), approved by the owner
2027-01-01 17:53 UTC) holds one row per live mail and SMS with what the inbox
list shows of it: subject, sender, first recipient, preview, code, number of
files, routing outcome, stored state, note and logo. An SMS has no subject: its
sender is in `from_address` and the owner's line in `to_address`; its full text
stays in `sms_messages`. Imported mail is in no inbox list and has no row.

It is derived data and never a source of truth:

- **One computation.** `src/mail/mail-list-items.ts` computes the values in
  TypeScript from the tables that own them, with the functions every other
  reader uses, such as `listedValues` and `mailOutcome`. Never repeat such a
  rule as an SQL `CASE`.
- **Triggers mark, TypeScript computes.** A trigger on each of those tables sets
  an item's `projection_version` to 0 and raises its `revision` when a column
  the list depends on changes, whoever wrote. No writer has to remember the
  list. Computed values are written only while the revision is still the one
  they were read with.
- **Who computes.** Every reader calls `freshMailListItems` once before it reads
  the table: up to 200 marked items, the newest first, so a change shows at the
  next read. With none marked that is one indexed lookup. The hourly sweep does
  the same for up to 10,000 (`mail_list_items` in the log). A failed write is
  logged and never fails the read.
- **Who reads.** The inbox list (`listItems`, one statement for mail and SMS),
  its count of mail being read, `state` of `search_sms`, and the `is:`,
  `outcome:` and `is:spam` operators everywhere (`src/search/query-parser.ts`
  defines each once, over an item). Search results, the Sent list and
  conversations show imported mail too, so they read the other tables, with the
  same functions (`listedValues`).
- **Plans.** `test/mail-list-read.test.ts` fails when a filter of the list
  leaves its index or reads a table beside the items, other than the sign-in
  links and, for `is:done`, the copies of each mail. The indexes hold the order
  of the list (time, mail before SMS, ID) for all items, for one stored state
  and for one outcome (migration `0091_one_list_order.sql`), so no filter sorts
  but `is:todo`, which sorts the few kept and new items it finds. The index that
  starts with the kind serves SMS alone and the count of mail being read.
- **A change of the computation** raises `LIST_PROJECTION_VERSION`, and the next
  hourly sweep computes every item again. So does
  `UPDATE mail_list_items SET projection_version=0`.
- **A new column that the computation reads** joins the `UPDATE OF` list and the
  `WHEN` condition of its table's trigger, in a migration that drops and creates
  the trigger. `test/mail-list-items.test.ts` changes every column of every one
  of those tables and fails when an item that changed was not marked.
- **A migration that rebuilds one of those tables** drops its triggers with it
  and must create them again. The same test fails otherwise. There is no foreign
  key to `archive_sources`, because dropping the old table would then empty this
  one.
- **Not stored:** the URL of a sign-in link, which works once and is cleared
  when it expires, and the state `new`, which follows from the
  [state start time](mail-state.md). Readers take both from their own tables.

`sections.mail_list` of [`get_mail_health`](archive-health.md) counts the items,
those marked and those missing, and compares the newest 50 with their values
computed again.

The first validated receipt is retained as immutable historical evidence in D1.
Current R2 observations are separate from that snapshot. Later missing or
invalid receipts cannot erase known forwarding outcomes. A different valid
receipt at the same key records a conflict rather than replacing the evidence.

- Raw only: an object exists, but the forwarding outcome is unknown.
- Receipt claims stored, raw missing: historical success claim plus a current
  archive gap. Neither is silently converted into the other.
- Receipt claims failure, raw present: retain the discrepancy for investigation.
- A successful forward records Cloudflare acceptance, not Gmail inbox placement.
- HEAD checksum/size comparison uses stored upload checksums. It is not a fresh
  download and byte audit of the original.

The catalog is reconstructible from retained R2 evidence. Losing D1 also loses
its historical observations of objects subsequently deleted or changed;
reconstruction cannot recreate evidence absent from R2.

## Recording what R2 holds

The request that receives a mail or SMS writes its original and receipt to R2
and then its row in D1. For mail, a background start does the latter without
waiting for the Gmail forward
([v5 receipts](ingress.md#receipts-written-before-the-forward-settles-v5)), and
the [processing Workflow](processing-workflows.md) records the source again. A
D1 outage or schema failure cannot fail Gmail forwarding.

To record a mail, fumi reads the metadata of its original and at most 16 KiB of
its receipt (`indexArchiveSource`, `src/catalog/reconcile.ts`). It validates the
schema, ingest ID, date and sibling key. It never downloads the MIME bytes and
never follows an object reference from a receipt. Invalid evidence gets a
durable issue with a closed code; a transient R2 or D1 error commits nothing.

All writes of one source and the increment of the global `revision` in
`archive_scan` share one D1 batch (`commitSource`, `src/catalog/catalog.ts`). A
source's `observed_revision` is the revision of its last commit. An observation
is refused as a whole, with its issues, provenance and increment, when another
one of the same raw key was committed since it read the revision, or when the
Workflow attempt that made it is no longer the running one. Other sources commit
meanwhile without disturbing it.

## Archive events

R2 sends a message to the Queue `fumi-archive-events` for every receipt that is
stored under `ingest/` or `sms/`. The receipt is the last object that a request
writes, so the message says that a mail or SMS is complete in R2. Its consumer
(`src/processing/archive-events.ts`) brings in what the request could not
finish, such as a mail whose background work was lost or met a D1 outage.

- One query reads the catalog for a whole batch. A message is finished when both
  of its objects are in `archive_sources` as present and valid, and its
  processing was handed over: a live mail has a job that was dispatched or has
  ended, an SMS has a routing job. An importer starts its own mail. Nearly every
  event ends here, without an R2 call.
- Otherwise the event comes again after a minute, because the request may still
  be at it. What is then still missing is brought in as an [audit](#audits)
  would, and logged as `archive_event` with `recovered`, `deferred` or
  `settled`. A stored SMS is only started: storing it again would write its
  receipt, which is a new event. A message whose
  receipt was deleted since is left out.
- While D1, R2 or Workflows fails, the event is tried again for about 15
  minutes. Then it is in the dead letter queue `fumi-archive-events-dlq`, and
  the audit and the repair of the processing jobs take over.

An object without a receipt sends no event, because its request may still come
to it. The hourly audit finds those.

[risu729/infra](https://github.com/risu729/infra) has both queues and the
notification rules of the bucket. The consumer is in `cloudflare.config.ts`: a
batch waits up to 20 seconds, so that most requests are done by then, and one
batch runs at a time.

## Audits

Events can be lost, and an original without a receipt has none. An audit
compares the keys in R2 with the catalog and brings in what the catalog lacks
(`src/catalog/archive-audit.ts` finds it, `src/processing/archive-recovery.ts`
brings it in, [#778](https://github.com/risu729/fumi/issues/778)). It covers
`ingest/` and `sms/`. One R2 listing and one D1 query cover up to 1,000 objects,
about 500 messages. fumi reads nothing more of a message that the catalog has as
R2 holds it. A message is looked at again when

- it has no row in `archive_sources`;
- its original or receipt is there and the row says otherwise, or the reverse;
- the size of its original is not the one in the row;
- the row calls one of its objects invalid, which may have been replaced since.

A mail is then recorded as [above](#recording-what-r2-holds) and its processing
requested. An SMS is finished as [its request](sms.md#storage) would have
finished it. A message whose newest object is under 10 minutes old is left to
its own request and counted as `waiting`.

| Audit  | Covers                                 | Runs                                                                 |
| ------ | -------------------------------------- | -------------------------------------------------------------------- |
| Recent | The last 3 UTC days, today included    | Every hour, at minute 41, as the first stage                         |
| Full   | The whole archive, from the beginning | Only when an operator asks: `POST /api/admin/archive/audit` |

The recent audit brings in at most 100 messages a run and leaves the others to
the next one. Its log line `archive_audit` has `listed` (objects), `recovered`,
`failed`, `settled`, `waiting`, `gaps` and `left`. `gaps` counts the messages
that lack an object, as the catalog already says. `settled` counts those that
differ and that no audit can bring in: an SMS that is `duplicate` or `malformed`
and so has no row, a mail that the catalog has under another key, and one with
an object that cannot be read. They come up in every audit that covers them. A
message that could not be brought in is logged as `archive_recovery`, holds no
other, and fails the run.

The full audit is for a new or restored catalog, and for an outage longer than
the days of the recent one. The route needs the `mail:import` grant, takes no
parameters and answers 202 once its [task](mail-tasks.md) `audit_archive` is
queued. It reads 200 objects at a time. Each run of the task starts no further
page after a minute or 50 recovered messages, logs `archive_full_audit` and
queues the next. Its place is the last key it passed, in `archive_scan.cursor`,
and null when none runs. (Until the first full audit it can also hold an R2
cursor of the sweep that read the whole archive until 2027-01-02.) `pass` counts
the audits, and before them the sweeps, that ended. Asking again starts from the
beginning, and of two runs at one place the later one stops (`overtaken`).

Nothing starts a full audit again whose task ended in the dead letter queue,
after about 15 minutes of failures. `listing_in_progress` of
[`get_mail_health`](archive-health.md) then stays 1: ask for the audit again.

An audit is one traversal, not proof that every mail was captured or that all
siblings existed at the same instant. When both R2 objects are absent, it cannot
discover the lost invocation. It does not forward mail, write a mail's receipt,
restore MIME from Gmail or delete anything. Retention or deletion of objects
must include catalog tombstones before it is introduced.

## Verification and rollout

`mise run test` exercises the migration and the audits against local workerd
R2/D1 with synthetic fixtures. `mise run test:artifact` executes native Email
and Cron events against the production bundle. It delivers synthetic mail before
the D1 schema exists, then applies migrations locally and verifies recovery by
the hourly audit and Workflow completion. A second message is cataloged without
another audit. These checks do not access production mail.

The deploy job in CI applies pending migrations to the database that
`FUMI_CATALOG_DATABASE_ID` names, after checking that it is `fumi-catalog`
([ADR 0002](adr/0002-continuous-deployment.md)). It does not provision a
database. Provisioning uses separately authorized credentials.

1. Record the current Worker version and Email Routing configuration. Provision
   or identify the intended private `fumi-catalog` database and verify its UUID.
   Keep resource/account identifiers outside the public repository.
2. Apply `migrations/0001_archive_catalog.sql` before activating the schedule.
   With the pinned CLI, `cf d1 migrations apply <database-uuid>` reads
   `./migrations` and targets the remote database by default. It is a write even
   in noninteractive execution; do not rely on a confirmation prompt. After
   provisioning, the deploy job applies later migrations.
3. Read back the schema, migration record and initial scan checkpoint. CLI dry
   runs do not execute or validate SQL. Even `migrations list` may create its
   bookkeeping table; use explicit read-only queries for inspection.
4. Deploy the reviewed code and binding to the provisioned database. Existing
   deployment requires the production environment variable
   `FUMI_CATALOG_DATABASE_ID` in GitHub Actions. Set it to the verified UUID so
   the Worker-scoped token does not need a D1 API lookup to resolve a name.
   Local tests and CI dry runs can omit it and use a local database. The CI
   deployment is a full `cf deploy` (ADR 0002, amended 2026-12-23), so it also
   applies the configured Cron schedule. Verify resource resolution and
   deployment credentials separately.
5. The Cron schedule is active (Cloudflare reports it created on 2026-11-08 at
   03:03 UTC). A change to `triggers` in `cloudflare.config.ts` reaches
   production with the next deployment, so review it like any other production
   change. Trigger synchronization does not alter Email Routing.
6. Verify scheduled runs, catalog rows against R2 evidence and unchanged Gmail
   delivery. For an archive that is older than the catalog, run a full
   [audit](#audits).

Rollback restores the prior Worker version. CI synchronizes triggers on every
deploy, so to keep the Cron schedule off, remove it from `triggers` in the same
change. Cloudflare refuses a rollback past the version that created a Durable
Object class; deploy a revert that keeps the class instead
([ADR 0029](adr/0029-start-live-mail-near-the-catalog.md#consequences)). Keep R2
originals and additive D1 data. No destructive rollback migration is needed.

## References

- [R2 listing, metadata and checksums](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
- [D1 batches and sessions](https://developers.cloudflare.com/d1/worker-api/d1-database/)
- [Native cf migration differences](https://developers.cloudflare.com/cf/wrangler/migrate/)
