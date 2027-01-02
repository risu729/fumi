# Archive catalog and reconciliation

This implementation adds a D1 catalog and a bounded scheduled reconciler for the
existing R2 archive, including v1 forwarding, v3 classified
forwarding-failure receipts
([forward failure reasons](ingress.md#forward-failure-reasons)), v4
[Gmail relay](gmail-relay.md#archived-relays) and v5
[receipts written before the forward settles](ingress.md#receipts-written-before-the-forward-settles-v5)
(v2 standalone receipts were retired on 2026-12-31 in
[#804](https://github.com/risu729/fumi/issues/804)). It preserves
`ingest/YYYY-MM-DD/<UUID>/raw.eml` and `receipt.json` without rewriting or
moving them. Production D1 provisioning, migration and schedule activation are
separate rollout steps; local synthetic tests do not establish production
recovery.

## Identity and evidence

An ingress UUID identifies an Email Worker invocation, not a logical email.
Source identity is namespaced by source kind, namespace and external ID.
Identical bytes from separate deliveries remain separate sources. SHA-256 is
content evidence, never a unique message identifier. The separate
[historical Gmail importer](gmail-import.md) retains
account/message/thread/label provenance with deterministic UUID-shaped Fumi
identities. Its `gmail` source kind has no SMTP forwarding outcome and never
emits historical mail notifications. The reconciler restores its provider
provenance from the private Gmail receipt; incomplete pairs remain coverage
issues. Outgoing submissions retain their own independent identities. The
`mailbox_export` source kind (migration `0026_mailbox_export_source.sql`,
[ADR 0006](adr/0006-outlook-pst-import.md)) holds originals converted from a
mailbox export such as an [Outlook PST file](outlook-pst-import.md). Like
`gmail`, the catalog refuses SMTP forwarding evidence and notifications for it.
The reconciler restores each original's `pst_messages` row from its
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
null for an SMS stored before the Worker that writes it. The reconciler below
does not observe SMS: [their own](sms.md#storage) finishes an interrupted one.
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
  next read. With none marked that is one indexed lookup. The scheduled pass
  does the same for up to 1,000 (`mail_list_items` in the log). A failed write
  is logged and never fails the read.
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
- **A change of the computation** raises `LIST_PROJECTION_VERSION`, and the
  scheduled pass computes every item again. So does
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

## Bounded reconciliation

The Email handler schedules background D1/Workflow job creation once the
original and receipt writes settle, without waiting for the Gmail forward
([v5 receipts](ingress.md#receipts-written-before-the-forward-settles-v5)). A D1
outage or schema failure cannot fail Gmail forwarding. See
[processing Workflows](processing-workflows.md) for immediate indexing and
missing-start repair. The scheduled handler also performs one R2 list page of at
most 20 objects, inspecting candidates discovered from either sibling filename.
It reads raw metadata only and bounds receipt reads to 16 KiB. It validates the
schema, ingest ID, date and sibling key before indexing. It never follows an
arbitrary object reference from a receipt.

Each page's catalog writes and scan-checkpoint advancement share one D1 batch.
Every mutation is guarded by the checkpoint revision, including the final
compare-and-swap. A losing concurrent invocation cannot commit stale
observations or rewind the cursor. Transient R2 or D1 errors prevent checkpoint
advancement. Invalid evidence receives a durable closed issue code so one bad
object does not permanently block the scan.

Immediate single-source observations use the source's last observation revision
instead of requiring an unchanged global revision across R2 reads. Unrelated
imports, Workflows or scan pages therefore do not starve a source's catalog
step. A newer observation of the same raw key still rejects every stale
mutation, including issues, Gmail provenance, events and the revision increment.
Workflow attempt ownership remains required when supplied.

All source mutations and their global revision increment share one atomic D1
batch. A committed source's `observed_revision` is strictly below the current
global revision: the batch stamps the current revision, then increments it. Its
own stamp remains eligible for later statements inside that batch. This orders
source/page races without weakening a scan page's strict compare-and-swap.
Source commits never write the scan cursor or pass, including when another page
advanced them during observation. No migration or automatic retry of failed jobs
is implied.

`observed_revision` identifies a source's last committed scan observation.
Logged `pass` identifies the traversal just processed; a terminal page persists
the next pass number. `issues` counts issue rows inserted or refreshed in that
page, including conflicts. Issue history is retained, so this count is not the
number of currently unresolved problems across the archive.

Pagination uses R2's opaque cursor and `truncated`, not the returned object
count. At traversal end, the cursor resets and the pass increments. Repeated
sweeps find late writes behind an earlier cursor. A completed pass is one
traversal, not proof that every mail was captured or all siblings existed at the
same instant.

The configured cadence is one page every five minutes. This is an initial repair
mechanism for the small live archive, not low-latency indexing for a large
historical import. Each pass costs at least one listing per 20 objects plus
sibling reads and D1 writes. Workflows provides immediate indexing with stable
source keys; mail whose background start fails may wait an entire scan pass.
Before bulk backfill, tune incremental processing and sweep throughput using
measured volume and cost.

The reconciler does not forward mail, recreate R2 receipts, restore MIME from
Gmail, extract attachments, run models or emit notifications. If both R2 objects
are absent, it cannot discover the lost invocation. Ingestion-outcome monitoring
and alert delivery remain future work. Gmail-based recovery is out of scope:
forwarding is temporary, and the eventual capture/recovery path must work
without Gmail. Historical Gmail backfill remains a separate migration task.
Retention/deletion must include catalog tombstones before automatic object
deletion is introduced.

## Verification and rollout

`mise run test` exercises the migration and reconciler against local workerd
R2/D1 with synthetic fixtures. `mise run test:artifact` executes native Email
and Cron events against the production bundle. It delivers synthetic mail before
the D1 schema exists, then applies migrations locally and verifies scheduled
recovery and Workflow completion. A second message is cataloged without another
scan. These checks do not access production mail.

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
6. Verify scheduled runs, checkpoint progress, catalog rows against R2 evidence,
   and unchanged Gmail delivery. Production acceptance remains pending until
   then.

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
