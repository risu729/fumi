# Mail processing with Cloudflare Workflows

Status: catalog-stage production activation verified on 2026-11-10, including
synthetic Gmail forwarding, R2 byte comparison, D1 completion and scheduled
repair. Private rollout evidence is retained outside this public repository. The
`mime-v1` pipeline adds bounded body and attachment extraction; production
migration and byte-level acceptance were verified on 2026-11-11. Bounded lexical
[search](content-search.md) also has bounded scheduled repair. Successful MIME
processing attempts separate owner dispatch and lexical indexing steps, and
start the [enrichment](#enrichment) of the mail last. See
[MIME extraction](mime-extraction.md) for limits and rollout, and
[agent mail](agent-mail.md) for outbound sending and delivery evidence. Beside
routing, `copy-observers-v1-<n>` gives a live mail to the adopted
[observers](routing-dispatch.md#observers); no other step waits for it. The last
step of a live mail, `queue-look-v1`, queues
[a look at it](mail-tasks.md#a-look-at-one-message) when its routing or a plugin
has to be tried again.

Two Workflows run on a mail (owner, 2027-01-01 17:53 UTC,
[#773](https://github.com/risu729/fumi/issues/773)):

| Workflow | Class | What it does |
| --- | --- | --- |
| `fumi-mail-processing` | `MailProcessing` | What the mail needs to be read, found, decided on and notified: catalog, MIME, routing with its classifier, preview, code, sign-in link, push, observers, identity, reply links, correspondents and the lexical index. |
| `fumi-mail-enrichment` | `MailEnrichment` | What can take minutes or fail with another host: remote images, linked files, the BIMI and S/MIME checks, attachment conversion and OCR. |

Fetches from external networks, AI or OCR other than routing's classifier, and
optional enrichments never run inside `MailProcessing`, which calls other hosts
only to deliver its own notifications and pushes. A new one of those
becomes a stage of `MailEnrichment`. `test/module-layout.test.ts` checks that
`MailProcessing` and the head start do not load that code.

## Ownership and identity

R2 owns original bytes and receipt evidence. D1 owns the long-lived processing
ledger. Workflows owns step execution, retries and checkpoints. No mail body,
address, receipt content, attachment or secret enters Workflow parameters or
results: only the validated raw object key, pipeline version, attempt number and
small outcome counters/states. Service errors become fixed diagnostics.

The ledger key is `(raw_key, pipeline_version)`. `mime-v1` means catalog
observation followed by bounded MIME decoding and derivative storage; it does
not mean searchable mail. Historical `catalog-v1` completion rows (retired
2026-11-11) remain in `processing_jobs`, while all new requests, discovery,
workflow execution, and repair handle `mime-v1` only
([#794](https://github.com/risu729/fumi/issues/794)). Each attempt has a
deterministic instance ID containing the version, ingress date, UUID and
attempt. Message-ID and content hashes are not deduplication keys. Separate
ingress invocations remain separate sources.

## Execution and repair

Once the original and receipt writes settle, the Email handler schedules a
background start using `waitUntil`; in forwarding mode it does not wait for the
Gmail forward first
([v5 receipts](ingress.md#receipts-written-before-the-forward-settles-v5)). For
most live mail that start is the [head start](#head-start) below, which also
requests the Workflow. Neither D1 nor Workflows changes the forwarding result.
This best-effort start is not the durable recovery mechanism. R2 tells of each
stored receipt, and the
[consumer of these events](archive-catalog.md#archive-events) starts what was
not started a minute later. The hourly [audit](archive-catalog.md#audits) brings
in raw-only and receipt-only sources if invocation time runs out. The hourly
sweep also discovers up to 100 catalog sources without jobs (among sources added
since the last clean pass, and across the whole catalog at the
[scan cadence](#scheduled-scan-cadence)) and checks up to 100 due jobs, for at
most two minutes (`processing_repair`). A failed scan does not suppress repair
of known jobs. More generally, every stage of the scheduled handler is isolated:
a failed stage logs only its event name, a fixed status, how long it took and
the name and code of the error, later stages still run, and the run is reported
failed. Failed dispatches move behind other due jobs before remote calls, with a
five-minute check interval. These bounds are for the small live archive, not
bulk import: the [Takeout import](gmail-import.md#google-takeout-transport)
starts its own jobs in batches of up to 100 (`dispatchProcessingJobs`), and each
of its steps first starts up to 100 due jobs that were never started
(`dispatchDueProcessingJobs`), so leftovers do not wait for these 100 an hour.
That query reads only the partial index `processing_jobs_undispatched`
(migration 0025), not the started jobs that wait for a Workflow slot.

### Head start

Decision ([ADR 0029](adr/0029-start-live-mail-near-the-catalog.md), owner,
2026-12-24 11:32 UTC): a new live mail does not wait for its Workflow to start.
The email handler hands the stored original to one of four `ReceiptRunner`
Durable Objects (`src/ingress/receipt-runner.ts`, `locationHint: "apac-ne"`),
which runs at once what the Workflow's first steps do:

```text
email() - store - accept - ReceiptRunner - mark the job running - extract - preview, sign-in link - push
        - prepare - (reads the rules)    - catalog - request the Workflow
                                                   - offer the exclusive owner - (the push waits for it)
```

- **Which mail.** Live mail and Gmail relays whose original and receipt are both
  stored, up to 256 KiB. Anything else, and any mail that no object is known to
  have taken within 3 seconds, only has its Workflow requested.
- **The Workflow stays in charge.** It is created for every mail, repeats each
  step, and finds the finished ones done. Each stage looks at its own table
  first and answers `changed: false` when nothing was left to do: on a first
  attempt `index-mime-v1` finds the source catalogued with both its objects and
  does not read R2 again, `extract-mime-v1` returns this attempt's complete
  extraction, the preview and sign-in link steps answer `current`, the identity
  step `absent`, and the push is claimed once per mail. Open lists are told only
  of a stage that changed something
  ([#773](https://github.com/risu729/fumi/issues/773)). A stage the object did
  not finish is done by its step as if there had been no head start.
  Only the Workflow completes or fails the job, records a blocked extraction,
  writes lifecycle events, routes, asks the classifier and notifies.
- **The job row.** The object inserts it as `running` with an empty
  `dispatched_at` (`startProcessingAtReceipt`), and requests the Workflow once
  its catalog commit has ended or was given up after 5 seconds. The handler's
  RPC is answered once this row is written; when it cannot be, the handler
  requests the Workflow itself. A job left `running` without a dispatch, as when
  the object is reset in between, is dispatched by the scheduled repair and
  expires after 24 hours, like a pending one.
- **Prepared early.** `prepare` brings the bytes of mail that is not a Gmail
  relay while the handler still stores it. The object only loads the rules and
  reads the text for the owner's offer then, in memory; nothing is written,
  offered or sent before `accept`, which follows the stored original and
  receipt. `accept` does the same work itself when `prepare` did not arrive or
  could not read the rules.
- **The original** is parsed once, for the owner's offer and the extraction
  (`parseOnce` in `src/extraction/mime-extraction.ts`), from the bytes in
  memory. They must have the receipt's SHA-256, and the stored object's checksum
  must match it before the extraction is recorded.
- **The push** is sent only when the preview and the sign-in link were both read
  without an error, and after the exclusive owner's offer has ended. The rules'
  inputs and the devices are read while the offer runs; the owner lanes are
  read, and the push claimed, after it. Rules that changed meanwhile are read
  again, and a code or link that expired meanwhile is not pushed. An owner that
  has not answered leaves it to the Workflow's push rounds.
- **Failures** of a step cost only the head start. The object stores nothing and
  retries only the catalog commit.
- **Logs.** One `receipt_runner` line for each mail: `status` is the push's
  result (`pushed`, `none`, `owner_handled`, `owner_pending`, ...),
  `not_extracted`, `not_catalogued`, `not_started` (another pass
  has the job, or it could not be recorded) or
  `deferred` (a step failed); `acceptedMs`, `cataloguedMs`, `extractedMs`,
  `readMs` and `pushedMs` are milliseconds since receipt. The email handler logs
  `not_accepted` when it fell back to the Workflow. Failure logs include
  sanitized diagnostic metadata (`errorName`, `errorCode`, `httpStatus`, and
  sanitized `stack` frames from
  [`src/shared/error-summary.ts`](../src/shared/error-summary.ts);
  [#816](https://github.com/risu729/fumi/issues/816)) and never mail content or
  exception message text.

Measured in production, as medians in seconds after receipt. Before: eight mails
with a code or link from 2026-12-22 to 2026-12-24
([ADR 0029](adr/0029-start-live-mail-near-the-catalog.md#context)). With the
head start and the early preparation: the 28 mails whose code or link was pushed
from 2026-12-24 15:43 UTC, when both were live, to 2026-12-26 13:00 UTC.

| Stage                  | Before (8 mails) | Now (28 mails) |
| ---------------------- | ---------------- | -------------- |
| Processing recorded    | 2.1              | 1.1            |
| Text extracted         | 7.9              | 1.9            |
| Code or link read      | 8.2              | 2.1            |
| Last owner answered    | -                | 2.7            |
| Push sent and recorded | about 9          | 3.3            |

- The 28 pushes were sent 1.8 to 7.5 seconds after receipt.
- The wait for the owners' answers was 0.7 seconds at the median, but 2.0 to 4.2
  seconds for nine of the mails. Those nine were pushed at a median of 5.2
  seconds, the other 19 at 3.0.
- All 282 processing jobs created in that time completed, and no mail was pushed
  twice.

### Enrichment

`start-enrichment-v1`, the last processing step of a completed processing
attempt that starts anything, creates one `MailEnrichment` instance and does not
wait for it. It follows routing, whose decision the images and links need, and
the lexical index, which a converted attachment writes again. The code is
[`mail-enrichment.ts`](../src/processing/mail-enrichment.ts), which the
Workflow's class in
[`enrichment-workflow.ts`](../src/processing/enrichment-workflow.ts) loads when
an instance runs ([cold starts](architecture.md#what-a-cold-start-evaluates)).
Its stages run one after another, and each catches its own failure:

| Stage | Steps | When it did not run |
| --- | --- | --- |
| [Remote images](web-client.md#mail-html) | `plan-remote-images-v1`, `fetch-remote-images-v1-<n>` per 8 images | The mail's images are fetched when it is opened. |
| [Linked files](link-downloads.md#implemented-part-c-selection-and-download-at-receipt) | `select-links-v1`, `download-link-v1-<index>` per link | No linked file is stored. Nothing repairs this. |
| [BIMI](bimi.md) | `check-bimi-v1` | A [task](mail-tasks.md#a-stage-of-a-mail) checks the mail. |
| [S/MIME](smime.md) | `check-smime-v1` | A task checks the mail. |
| [Attachment conversion](attachment-conversion.md#private-activation) | `convert-attachments-v1`, `index-content-search-v1-converted-0` | A task converts the attachments, and collects OCR items that take longer. |

- `queue-stages-v1`, the last step, queues the task of each of the last three
  that failed or is to be tried again.
- Images and links are fetched only for a mail received in the last 30 minutes
  that routing decided and neither marked as spam (ADR 0021 decision 6) nor
  ignored ([#783](https://github.com/risu729/fumi/issues/783)). 16 slow
  links can delay the later stages by up to about 16 minutes.
- The instance ID is `enrich-v1-<day>-<uuid>-<attempt>`, so a start that is
  tried again makes no second instance. Its parameters are the raw key, the
  processing attempt and whether the mail was imported.
- When it cannot be started after the step's retries (about five minutes), the
  processing attempt still completes, the log says `mail_enrichment` with
  `deferred`, and the table's last column applies to every stage: the processing
  attempt's own `queue-stages-v1` queues the tasks. There is no
  ledger of enrichments: each stage keeps its own rows.
- An imported mail's `mail_smime` row is written as `check_failed` before the
  start, because the hourly sweep finds imported mail only by that row.
- An [imported mail](#imported-mail) is enriched only when it has an S/MIME
  signature part, and only by `check-smime-v1`. A
  [re-extraction](#operator-re-extraction) is not enriched.
- It has its own limit of 25 running instances, so a mail that waits for a slow
  link or a conversion takes no slot from a mail that is to be notified.
  Retention is three days, as for `MailProcessing`.

### Scheduled scan cadence

The scheduled repairs look for catalog rows that lack a derived row: sources
without a processing job, present originals without a current `mail_identity`
row, extracted messages without a current search projection, live sources
without a current routing dispatch job, live sources without a current
`mail_previews` row, extracted sources whose reply links were not parsed from
their current extraction, and extracted sources whose From and To addresses were
not read from it (`mail_correspondents`). When such a query finds nothing,
SQLite reads its whole driving table, so at 6,210 sources the first four queries
read about 3.4 million D1 rows every five hours while the archive was idle (D1
query insights, 2026-11-23 08:00 to 13:00 UTC), and the Gmail Takeout backfill
multiplies the table size.

`src/shared/scan-schedule.ts` therefore keeps one `catalog_scans` row per scan
(migration `0022`). A scheduled run makes a full pass only when one is due: no
row yet, the scan's fingerprint changed (the pipeline version, the identity
version or the routing configuration revision), the last full pass is 55 minutes
old (`SCAN_LIMITS.fullIntervalMs`, less than the hour between two sweeps), or
the highest `archive_sources` rowid is below the recorded mark (a rebuilt
table). Routing dispatch also makes its next pass full whenever the Workflow
hook or Cron finds its configuration disabled, or dispatch paused or stale, and
when dispatch is activated, because sources that arrive meanwhile get no job
row. A full pass that started before such a request does not cancel it. A
missing or invalid configuration object touches no D1, so sources that arrive
then wait for the hourly pass. Between full passes a run reads only the cheap
part:

| Scan | Between full passes |
| --- | --- |
| `repairProcessing` | sources with `rowid` above `scanned_rowid` |
| `repairMailIdentity` | sources with `rowid` above `scanned_rowid` |
| `repairContentSearch` | messages in `mail_search_pending` and `mail_search_documents` retries that are due, through the `mail_search_documents_retry` index |
| `repairRoutingDispatch` | `routing_dispatch_jobs` rows in `waiting` or `held` that are due, through `routing_dispatch_jobs_due` |
| `repairMailPreviews` | sources with `rowid` above `scanned_rowid` ([verification codes](verification-codes.md#storage)) |
| `repairMailReplyLinks` | sources with `rowid` above `scanned_rowid` ([web client: conversation](web-client.md#conversation)) |
| `repairPluginDeliveries` | rows of `plugin_deliveries` that are due, through `plugin_deliveries_due` ([plugin deliveries](plugins.md#deliveries)) |

The same table holds `content_search_coverage`, the daily check of the stored
[coverage counts](content-search.md#coverage-counts).

A full content-search or routing pass looks only for rows without a current
derived row (no projection, another manifest or an older
[index version](content-search.md#coverage-and-resource-bounds); no job or a
stale one) and fills its remaining budget from the cheap query, so retries that
stay due cannot keep every pass full.

An attachment conversion or extraction change removes a message's search
projection through the existing triggers; the `mail_search_document_removed`
trigger then adds the message to `mail_search_pending`, so the hourly sweep
indexes it again if the step or task that changed it did not. Each scheduled
content-search pass drops pending rows whose message has a current projection, a
recorded retry or no current extraction.

A pass records itself only when it comes back below its limit and left nothing
unrecorded behind: a full pass sets the next full pass an hour later and
`scanned_rowid` to the highest source rowid it covered, and a cheap processing,
identity or preview pass only moves `scanned_rowid` forward. Cheap
content-search and routing passes record nothing. A pass that hit its limit, or
an identity read or preview build that was deferred, records nothing, so the
next run repeats the same window. Since 2027-01-02 the derived rows (all scans
above but the processing ledger, routing and plugin deliveries) are filled by
the hourly sweep, which goes on with a backlog
[in tasks](mail-tasks.md#a-stage-of-a-mail) every 15 seconds.

The live paths do not wait for these passes: ingress, the Gmail imports and the
Takeout import create the processing job, and the MIME Workflow indexes content
for each message, and dispatches routing for each live one, itself. What only a
full pass finds waits up to an hour (five minutes before 2027-01-02), or two
when the last full pass ended late: a source whose job creation failed at
ingress after it was catalogued below the mark, an older catalog row that
changed after its pass, a message the MIME Workflow never indexed without
recording a retry, a live source whose Workflow dispatch never ran, and a live
message whose preview step was deferred after a cheap pass had already moved
past it while its extraction was still running. The operator repair route
(`POST /api/admin/archive/repair`) always runs the full processing and
content-search queries, and the Workflow hooks read only their own source.

Production evidence (D1 analytics for `fumi-catalog`, rows read per hour,
2026-11-23): 675,372 to 739,780 per hour from 08:00 to 13:00 UTC, before this
cadence was deployed at 15:12 UTC
([#184](https://github.com/risu729/fumi/pull/184)); 134,551 at 16:00 and 128,403
at 17:00 UTC after it. The 14:00 and 18:00 UTC hours read about 3.1 million rows
each, nearly all of it from the routing dispatch hook query, which read every
extraction for each MIME completion (382 calls at 18:00) until it read its
source by key
([routing dispatch](routing-dispatch.md#runtime-and-ownership)).

The catalog Workflow has three checkpointed stages: begin, observe/catalog (up
to three tries at once within the stage, for a commit that another one
overtook), complete. MIME jobs insert a separate extraction stage before
completion. Only small outcome counters leave that stage; message content stays
in R2/D1. A durable blocked extraction fails the job with its coverage reason
retained in `mail_extractions`. Each stage has five retries with exponential
delay starting at ten seconds and a one-minute timeout. A stage that finds its
attempt no longer active fails at once without those retries: before observation
(another attempt owns the ledger row or the job is no longer `running`), after
extraction (`attempt_inactive`) and at completion (the ledger row belongs to
another attempt or has already failed). Retrying the same attempt cannot change
that answer; an operator retry gets a new instance identity. The failure stage
that follows only updates a ledger row that still has this attempt's instance
and is pending or running, so a newer attempt's row and a terminal state stay as
they are. D1 and R2 request failures inside a stage, including the ledger read
itself, keep the five retries. Catalog writes and checkpoint changes use one D1
batch guarded by both observation revision and the currently running instance.
Observations advance the revision, never the place of a full audit; superseded
attempts cannot write stale observations. Retries are idempotent, including
completion writes repeated after a lost response.

The repository declares a per-Workflow concurrency limit of 25, for each of the
two Workflows. That of `MailProcessing` was increased from
the initial five so an authorized archive backlog can use more bounded
processing slots. This caps running instances; it does not create additional
jobs, increase per-instance MIME/memory/retry bounds, change paid-provider call
budgets, or enable optional providers. The importer separately overlaps at most
three durable-source dispatches and retains serial original reads. Its dispatch
acknowledgment does not mean the Workflow has started or the message is
searchable.

Live ingress and historical import share `MAIL_PROCESSING`, and the declared
limit of 25 and catalog compare-and-swap improvements do not reserve live
capacity or prioritize live mail. Exclusive owners therefore do not wait for
this Workflow: since [ADR 0012](adr/0012-offer-exclusive-owners-at-ingress.md)
a message that an adopted owner rule matches is offered from the original bytes
at receipt, now by the [head start](#head-start), without waiting for the
Workflow
([owner offers at ingress](routing-dispatch.md#owner-offers-at-ingress)). The
Workflow still runs for that message and returns or retries the same frozen
offer. A message that could not be offered there (no text within 16 KiB, a
missing catalog row, an original over 256 KiB) is offered by the Workflow after
extraction as before, and a historical backlog can still delay that past
Kogane's sixty-second challenge window.

### Imported mail

An imported mail (`source_kind` other than `email_routing`) shares the ledger
and the Workflow with live mail, but takes its own path after `complete-mime-v1`
(owner, 2026-12-31, [#793](https://github.com/risu729/fumi/issues/793)):

```text
link-replies-v1 - list-correspondents-v1 - index-content-search-v1 - start-enrichment-v1
```

- `read-attempt-v2` reads which path the attempt takes, before the extraction.
- `start-enrichment-v1` starts an [enrichment](#enrichment) only for a mail with
  an S/MIME signature part, to check it.
- The steps before it are in
  [`src/processing/archive-indexing.ts`](../src/processing/archive-indexing.ts).
  Live mail runs the same ones among its own. That file must not reach the
  routing dispatch, observer, push, preview, sign-in link, image, link download
  or BIMI code, which `test/module-layout.test.ts` checks. Those stages also
  refuse imported mail themselves.
- A failed imported mail is not sent to routing. One that fails before
  `read-attempt-v2` still runs `dispatch-routing-failure-v1`, which reads the
  attempt itself and answers `kept`.
- Its header identity and copy group are left to the import, which indexes them
  in ordered batches after each chunk (`index-identity-<chunk>`), and its
  attachments are converted only with an operator's exact allowlist, by the
  hourly sweep
  ([ADR 0022](adr/0022-process-live-mail-in-the-receipt-workflow.md)).

### SMS

A newly stored [SMS](sms.md) has a `MailProcessing` instance too
([#788](https://github.com/risu729/fumi/issues/788)), with
these steps:

```text
POST /api/sms/ingest - answer - offer the exclusive owners - dispatch-routing-v1 - copy-observers-v1 - queue-look-v1
```

- `dispatch-routing-v1` is the step a live mail has: rules, the classifier and
  the notification. An SMS has no MIME, attachment, copy, sender logo or
  signature, so nothing else of this page applies to it
  ([`src/processing/sms-processing.ts`](../src/processing/sms-processing.ts)).
- `copy-observers-v1` gives it to the [observers](routing-dispatch.md#observers)
  of SMS, once, so after a classifier that was asked. A look gives it while an
  owner has not answered.
- A look at the SMS is queued for a minute after its receipt, which routes it
  when the request ends too early to start the instance.
- The instance starts when the request's offer to the exclusive owners ends
  ([routing dispatch](routing-dispatch.md#sms)), because routing waits for them.
  While an owner has given no final answer, routing leaves the SMS waiting, and
  [a look at it](mail-tasks.md#a-look-at-one-message), which `queue-look-v1`
  queues, finishes it.
  Its ID is `sms-v1-<day>-<uuid>`, so a second start does nothing. An SMS that
  an [audit](archive-catalog.md#audits) stored starts one as well.
- An SMS has no row in `processing_jobs`: it is complete when it is stored. When
  its instance could not be created (`sms_processing_dispatch` in the log), the
  [look at the SMS](mail-tasks.md#a-look-at-one-message) a minute later takes
  it.

### Where instances run

Since the owner's request (2026-12-11 16:33 UTC), every processing instance is
created with `locationHint: "apac"` (`PROCESSING_LOCATION_HINT` in
`src/processing/processing-jobs.ts`), by the dispatch at receipt, the scheduled
repair and the bulk importers' `dispatchProcessingJobs` alike. The catalog's D1
primary (served by HKG) and the `fumi-mail` bucket are in APAC, and one instance
makes about sixty sequential D1 and R2 calls. Without the hint, 36 of the 61
live mails received on 2026-12-11 from 04:42 to 15:54 UTC ran slowly: sampled
trace spans of an instance in EWR show D1 calls at a median of 249 ms and R2
reads at 389 ms, against 66 ms and 52 ms for an instance in NRT. Those mails
reached their preview and verification code at a median of 24.3 s after receipt,
the other 25 at 15.4 s, and the routing step alone took 9.2 s against 4.0 s.

The hint is best effort, as for the [Takeout run](gmail-import.md#import-speed).
A `createBatch` call that throws, and any instance it refuses for another reason
than an existing ID (code 10405), is created once more without the hint and runs
wherever Workflows places it; the log says
`{"event":"processing_create","status":"retry_without_hint"}` with the error's
kind only. A retry of an instance the first call did create answers 10405, which
counts as acknowledged, so the retry never makes a second instance. When both
calls fail, the job stays pending (or `running` after a head start) with
`dispatch_unavailable` for the repair loop, as before.

The platform queues instances above available capacity on a best-effort basis.
Account and Workflow capacity both apply; 25 reserves no slots and cannot raise
the account limit. This is not a live/backfill priority mechanism or measured
throughput claim. Verify queue age, completion rate and catalog failures after
an authorized rollout. Local development does not enforce concurrency limits:
the artifact check asserts that the native build emits the exact Workflow
identity, limit and retention, not that local scheduling reproduces production
capacity. The CI deployment applies the Workflow resource configuration (limit
and retention) through trigger synchronization since 2026-11-23 (ADR 0002). The
Workflow GET API does not return the limit, so a successful synchronizing
deployment is the evidence that 25 was sent.

States are `pending`, `running`, `complete`, and `failed`. A catalog operation
may complete while recording missing or invalid R2 evidence: inspect catalog
issues and source states separately. This stage does not recreate missing
originals. An [audit](archive-catalog.md#audits) picks up late receipts without
rerunning terminal jobs.

`createBatch` retries use the same instance ID; already-existing responses count
as acknowledgment. Workflow execution can acknowledge itself before the start
response arrives. Late responses never regress a completed job. Unknown status,
network failures and permission errors remain unresolved, never inferred as
absence or success. Platform completion without the D1 completion record is a
failure requiring investigation.

Workflow history retention is configured to three days for success and failure.
The D1 terminal ledger has no automatic expiry and prevents recreation after
that history disappears. Unacknowledged creation retries stop after 24 hours,
before history retention can permit accidental recreation. Already acknowledged
jobs are never recreated because `get` fails; they retain `status_unavailable`
for investigation. No automatic alert delivery is implemented yet.

## Operator retry

An authenticated operator with `mail:import` can request a retry of one existing
canonical source through `POST /api/admin/archive/retry/mail_<uuid>`. Send an
explicit `Origin` equal to the configured API origin,
`Content-Type: application/json`, and the strict body `{"expectedAttempt":0}`
using the verified current failed attempt. No query parameters, extra
properties, raw object keys, bulk selection or pipeline override are accepted.
The JSON is limited to 128 bytes with a one-second read deadline; authorization
precedes body reads.

The route calls `retryFailedProcessing`, which requires a failed `mime-v1`
ledger row, the expected attempt, and a confirmed `errored` or `terminated`
Workflow. A conditional update advances the attempt once and gives it a new
instance ID. Concurrent requests and replays of the old expected attempt cannot
create another retry. Pending, running, complete, stale-attempt and
unresolved-status cases remain held. Historical source provenance and
notification suppression are unchanged.

A `202` response with `{"status":"accepted","attempt":1}` acknowledges the
durable new attempt, not Workflow execution, MIME completion or search
availability. An unavailable start remains pending for bounded scheduled repair.
A `409 retry_conflict` means the requested transition was not accepted;
`503 processing_retry_unavailable` leaves the request outcome unresolved. A lost
or unavailable response can follow a committed transition: inspect the
authenticated message extraction view and authorized processing evidence before
choosing a new expected attempt; never increment it blindly. Unknown or expired
Workflow status fails closed and requires investigation.

Resolve the failure cause before requesting a retry. Direct dashboard restart is
unsupported because it bypasses the attempt ledger. Do not reset terminal ledger
rows or restore an old ledger backup against live instances without
reconciliation.

## Operator re-extraction

An operator with `mail:import` can extract a complete mail again through
`POST /api/admin/archive/reextract/mail_<uuid>`, with the same headers, body
(`{"expectedAttempt":N}`, the current complete attempt) and answers as the retry
above. It is for mail extracted before an extraction fix, such as the
[ISO-2022-JP escape pairs](mime-extraction.md#iso-2022-jp-escape-pairs) (owner,
2026-12-12 09:52 UTC: re-extract only the affected mail, the original
unchanged). The original in R2 is never written.

`reextractProcessing` accepts a `mime-v1` job that is `complete` at the expected
attempt, whose extraction is complete for the catalog's current original, and
whose routing has decided and is at rest: the mail has no routing job, or one
that is `complete`, `ignored` or `dead` and holds no lease, and no outbox row of
the mail is `ready`, `sending`, `retry` or `uncertain`. An undecided job
(`waiting`, `held`) is refused: its next attempt routes the mail again with the
extraction it then finds, so the classifier would read the new extraction. One
conditional update checks all of this, advances the attempt with a new instance
ID and marks it `keep_routing = 1` (migration 0051); anything else is
`409 retry_conflict` and changes nothing.

A new mime-v1 extraction changes `mail_extractions.updated_at`, and routing
takes a job whose `extraction_updated_at` differs for one to route again:
exclusive owners would be offered the mail again and the classifier would judge
it again. A `keep_routing` attempt therefore:

- writes the new extraction and, in the same D1 transaction, moves the routing
  job's `extraction_updated_at` onto it while that job is still decided,
  unleased, and was decided for the extraction being replaced and the same
  original, so no dispatch finds the mail stale. The job's state, outcome and
  `updated_at` stay as they were. A mail without a job keeps none; a job already
  stale stays stale and is routed as it would have been anyway;
- leaves the complete extraction in place when it cannot finish (a blocked
  extraction is not recorded over it), and its failure step reads the mark
  itself and dispatches no routing, even when the attempt failed before the
  Workflow read the mark: the mail stays readable and its failure notifies
  nothing;
- runs, after completion, the preview and code, reply-link, correspondent and
  lexical index steps, each tried again by a
  [task](mail-tasks.md#a-stage-of-a-mail) like a new mail's. It runs no
  routing, owner offer, push, sign-in link, remote image or BIMI step: the mail
  is not new.

Attachment conversions follow the new `manifest_key` in a
[task](mail-tasks.md#a-stage-of-a-mail) that the last step queues: each
attachment is converted again (a provider call per attachment). The
retry route keeps an attempt's mark, so a failed re-extraction retried there
still keeps the routing. Do not roll the Worker back past this change while a
re-extraction is pending: an earlier Worker processes it as a new mail and
routes it.

## Production rollout

The initial catalog rollout is complete. MIME rollout additionally requires
`0003_mail_extractions.sql` before activating the new Worker. The bounded
discovery loop will also create MIME jobs for previously cataloged originals;
review that processing scope before production activation. For a new environment
or configuration rollout:

1. Verify the target Worker, R2 bucket and existing D1 database. Apply the
   additive `0002_processing_jobs.sql` migration with separately authorized
   access and verify its table and indexes. Preserve all existing archive data.
2. Provision/verify `fumi-mail-processing`, exported class `MailProcessing`, the
   `MAIL_PROCESSING` binding, and three-day success/error retention, and the
   same for `fumi-mail-enrichment`, `MailEnrichment` and `MAIL_ENRICHMENT`.
   Since 2026-11-23 the CI deployment registers every declared Workflow with its
   limit and retention after the version is live (ADR 0002). It cannot create
   one:
   [do that before the merge](adr/0002-continuous-deployment.md#amendment-2027-01-02-a-new-workflow-is-created-by-hand).
   Before 2026-11-23,
   routine deployment never created Workflows, so `fumi-gmail-takeout` was
   missing until it was created by hand. Only the local `deploy:bootstrap` task
   explicitly uses `--no-provision`.
3. Verify the active Worker version, binding and unchanged email routes. Run an
   approved synthetic acceptance message; independently verify forwarding, R2
   bytes, immediate catalog registration and the completed D1 job/Workflow.
4. Verify scheduled repair and bounded job counts. Keep deployment evidence and
   account identifiers private. Never infer mail delivery from CI or deployment.

The additive schema supports rollback to the previous Worker without deleting
originals or ledger rows. Inspect and resolve active instances before changing
or removing their exported class; do not blindly roll back while jobs are
executing. Existing catalog repair alone cannot recover failed live archival.

## Validation and references

Local tests use synthetic mail and the actual Workers Workflow engine. They
cover step retries, exhausted failure, controlled retry, stale-attempt fencing
without step retries, lost start responses, completion persistence, retention
boundaries and scan failure. The built-artifact test runs native Email/Cron
events, recovers a pre-migration message, then verifies immediate processing of
a second message without a scan. No real mail is sent and no provisioned
resource is accessed by these tests.

- [Workflows Workers API](https://developers.cloudflare.com/workflows/build/workers-api/)
- [Workflow execution rules](https://developers.cloudflare.com/workflows/build/rules-of-workflows/)
- [Workflow concurrency limits](https://developers.cloudflare.com/workflows/build/concurrency-limits/)
- [Workers test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)
- [Native Cloudflare configuration](https://developers.cloudflare.com/cf/projects/cloudflare-config/)
