# Architecture proposal

Status: initial R2 capture and Gmail forwarding implemented, 2026-11-07; the
remaining flow is partly an implementation proposal. Ingress uses R2 originals
and private receipt sidecars. A D1 catalog and separate audits of R2 are
implemented. Cloudflare Workflows adds a catalog stage and durable job
ledger, with production activation verified on 2026-11-10. Queues, outbox and
downstream consumers remain future work. See
[processing Workflows](processing-workflows.md),
[catalog recovery](archive-catalog.md) and the
[ingress runbook](ingress.md).
Cloudflare Email Sending, Valibot and CEL are selected for later stages; revisit
the CEL evaluator and limits before implementing routing.

## Data flow

```mermaid
flowchart TD
  Mail[Inbound email] --> Ingress[Small Email Worker]
  Ingress --> Gmail[Temporary Gmail forwarding: retire after migration]
  Ingress --> Raw[Private R2 originals]
  Raw --> Repair[Scheduled evidence reconciliation]
  Repair --> Catalog[D1 archive catalog]
  Ingress -->|background start| Jobs[D1 job ledger]
  Jobs --> Workflow[Workflows catalog stage]
  Workflow --> Catalog
  Repair -->|missing-start repair| Jobs
  Workflow -.->|future| Receipt[Downstream state and outbox]
  History[Historical Gmail mailbox] --> Import[Bounded read-only backfill]
  Import --> Raw
  Import --> Receipt
  Receipt --> Queue[Queue: object references only]
  Queue --> Normalize[MIME and attachment derivatives]
  Normalize --> Search[Keyword and hybrid index]
  Search --> MCP[Authenticated read-only MCP]
  Search --> Web[Later web client]
  Queue --> Rules[Global policy and adopted plugin matchers]
  Rules --> Owner[Owner Worker: atomic offer and claim]
  Owner -->|not_applicable| Classify[Normal rules and bounded Claude/GPT classifier]
  Owner -->|handled| Receipt
  Classify --> Dispatch[Notification to tayori]
  SendMCP[Authenticated send MCP] --> SendOutbox[Durable outbound outbox]
  SendOutbox --> Provider[Cloudflare Email Sending]
  Provider --> Sent[Sent inputs and delivery receipts]
```

Import events may be normalized and indexed but never produce historical action
notifications. The two phase-2 tracks share stable IDs and provenance, not a
single long synchronous workflow.

## What a cold start evaluates

One Worker answers mail, requests, queues, cron and Workflows, so a cold start
for any of them evaluates everything that [`src/index.ts`](../src/index.ts)
imports statically. What is heavy and not needed by all of them is loaded with a
dynamic `import()` where it is used
([#768](https://github.com/risu729/fumi/issues/768)):

| Loaded for | Modules |
| --- | --- |
| a page or a server function | the [web client](web-client.md#requests), with React |
| a request to `/mcp` | `src/mcp/mcp.ts`, with the MCP SDK and the tools' schemas |
| a `MailEnrichment` instance | `src/processing/mail-enrichment.ts`, with the BIMI and S/MIME checks (`pkijs`, `asn1js`, the root certificates, the logo renderer's WebAssembly) and attachment conversion (`zip.js`, the PDF parser) |
| a [task](mail-tasks.md#a-stage-of-a-mail) or hourly run of these stages | the same checks and conversions |
| the hourly cron | the importers |
| the archive repair route | attachment conversion |
| a `TakeoutImport` or `PstImport` instance | its importer |
| compiling a rule or an owner's match | `src/routing/rule-predicate.ts`, with `@bufbuild/cel` |

A class that the entry point exports, such as a Workflow's, is always evaluated.
Keep it in a small file that imports its work when it runs, as
[`enrichment-workflow.ts`](../src/processing/enrichment-workflow.ts) does.

Two checks keep this:
[`test/module-layout.test.ts`](../test/module-layout.test.ts) follows the static
imports of the sources, and `mise run test:startup`
([`test/startup-modules.mjs`](../test/startup-modules.mjs)) those of the build,
where packages and shared chunks count too. The second also prints how much a
start evaluates.

A dynamic import saves evaluation alone. workerd still parses every chunk of the
bundle and compiles its WebAssembly when it starts, used or not (checked with
workerd 1.20261217.1: an invalid module that only an `import()` names stops the
Worker from starting). Only a second Worker would save that. The owner
decided against one on 2027-01-02 05:52 UTC (stage 2 of
[#768](https://github.com/risu729/fumi/issues/768)): it would save about 48 ms
more per cold start in the measurement below, and cost a second deploy, its own
bindings and a contract between the two.

Measured on 2027-01-02, before and after the modules above became dynamic, on
one cloud machine with that workerd, from the start of its process to its first
answer (median of 21 runs, taking turns):

| | Before | After | After, without the chunks of enrichment and the importers |
| --- | --- | --- | --- |
| JavaScript evaluated at a start | 5,118 kB | 1,176 kB | 1,176 kB |
| First answer | 232 ms | 184 ms | 136 ms |

The process with an almost empty Worker takes 34 ms of each. In production, the
`Worker Startup Time` that a deploy prints was 69 to 116 ms in the four deploys
before the first of these changes, 28 ms after it, and 13 ms with all of the
above
([run](https://github.com/risu729/fumi/actions/runs/53256198347)).

Memory has not been a reason to split either. The Workers analytics, which are
partly sampled, have no invocation that exceeded the 128 MB of an isolate since
their first data, on 2026-11-07. The most used was 93.5 MB, in the week from
2026-11-21, when bulk imports ran, and 68 MB in the two weeks before 2027-01-02.

## Capture and recovery

Keep the email handler small: archive bytes, record receipt, preserve
forwarding. The email handler records receipts in R2. The separate D1 catalog
indexes that evidence through Workflows and bounded scheduled scans. Background
job creation runs once the original and receipt writes settle (in forwarding
mode without waiting for the Gmail forward since 2026-12-11); it cannot change
the delivery outcomes. The D1 outbox design below is for later processing
stages. Do not run model inference, extraction or decryption on the SMTP path.
Forwarding and R2/D1/Queue writes are separate operations, not one transaction.
The initial policy prioritizes existing Gmail delivery when archival fails.
Gmail forwarding is transitional; the target system receives, stores and
processes mail without it. Archive-failure alerts use fumi outcomes and R2/D1
evidence. Automatic recovery from Gmail is out of scope. Before retiring
forwarding, define and verify durable capture and retry/recovery behavior that
does not depend on a Gmail copy. Logs and catalog metadata alone cannot recreate
original bytes that were never stored. Verify forwarding and archival outcomes
independently during the transition; do not assume an uncaught exception
guarantees SMTP redelivery.

Store original MIME without rewriting it, including encrypted attachments. R2
stream uploads require known length; test `rawSize` with `FixedLengthStream` or
bounded buffering. Workers memory limits apply to parser object graphs, base64
decoding and decompression together. Queue messages carry object IDs, not mail
bodies. See the
[email handler](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/),
[R2 binding](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/),
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and
[Queue limits](https://developers.cloudflare.com/queues/platform/limits/).

Use an ingress receipt ID or Gmail account/message ID as source identity, raw
hashes for byte identity, and a separate logical-message link. Message-ID alone
is not trustworthy or unique. Gmail copies may differ from ingress bytes because
forwarding adds headers. Preserve both provenance and the relationship rather
than assuming equal hashes; [copies of one message](copy-grouping.md) links them
by header identity. Derivatives retain parent IDs, hashes, extraction version,
page/part locations and success/unsupported/error states.

D1 holds structured metadata and processing status; an outbox remains planned.
Workflows owns durable step retries and checkpoints. Queues remain optional for
future backpressure. An hourly audit repairs R2 objects lacking metadata and
jobs not yet started. Future outbox consumers
must be idempotent. Define object-key conventions that support recovery without
putting subject lines or addresses in keys. Add a Durable Object only for a
demonstrated coordination need, such as active-account fencing or a serialized
claim that cannot be handled transactionally by its existing owner, or for a
place near the catalog that a Worker event cannot choose
([ADR 0029](adr/0029-start-live-mail-near-the-catalog.md)), or for an alarm at a
set time
([ADR 0025](adr/0025-schedule-outbound-mail.md#amendment-2027-01-01-send-at-the-time-by-an-alarm)).
No DO per message by
default. Workflows is the selected orchestration layer; D1 terminal
state persists beyond the managed execution-history retention.

## How long things are kept

Decided by the owner on 2026-12-31
([#783](https://github.com/risu729/fumi/issues/783)). Every object in the
private bucket is either kept for good or has an end that is written here. A new
prefix gets a row in the same change, and one that ends gets its lifecycle rule
in `risu729/infra`:

| In R2 | Kept |
| --- | --- |
| `ingest/`, `sms/`, `imports/`: originals and receipts | For good |
| `outbound/`: sent mail and its attachments | For good; the object of an upload that expired is [deleted](agent-mail.md) by fumi |
| `mail-downloads/`: [files that mail links to](link-downloads.md) | For good: the link expires, so this is the only copy |
| `derived/mime-v1/`, `derived/attachment-v1/`: bodies, attachments, conversions and OCR | As long as the original, so for good |
| `derived/bimi-v1/logo/`: [drawn logos](bimi.md#what-is-stored) | For good, see below |
| `mail-images/`: [images fetched at receipt](web-client.md#mail-html) | 180 days, by a lifecycle rule on exactly this prefix |

What ends in D1, fumi deletes itself: tokens of uploads and downloads minutes
after they expire, a sign-in link 12 hours after, and the CRLs of S/MIME, which
[stay in D1](adr/0024-verify-smime-signatures.md#amendment-2027-01-02-crls-stay-in-d1),
a week after their `nextUpdate`.

The decision also named up to 30 days for BIMI logos. That was for a cache, and
they are not one: a mail is checked once, its row names the logo for good, and
nothing would fetch or draw it again, so a deleted logo would be gone from every
mail that shows it. All 85 took 516 kB on 2027-01-02. They have no rule.

A lifecycle rule goes by the age of the object and knows nothing of D1. Before a
prefix gets one, its reader has to handle a row whose object is gone.

## Gmail import and search

Historical Gmail backfill moved to Google Takeout exports
([ADR 0004](adr/0004-gmail-takeout-import-and-copy-grouping.md),
[historical Gmail import](gmail-import.md)); the earlier `gmail.readonly` API
and connector transports were retired on 2026-12-31
([#792](https://github.com/risu729/fumi/issues/792)). Backfill includes
historical SENT messages as well as received mail, preserves labels, thread IDs
and internalDate (keeping one source message per Gmail message), and commits
checkpoints only after durable storage. It does not repair live archival gaps or
maintain an ongoing Gmail mirror. Ongoing capture of Gmail SENT mail was once
planned as the one exception and was dropped (owner, 2026-11-29 15:35 UTC,
[ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md)).
[Gmail messages](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages).

Index normalized bodies and supported attachments/derivatives, never assume
`.eml` or encrypted bytes are searchable. A managed index can convert supported
original attachments; fumi need not pre-create a `.txt` for each one. Preserve
originals, structure and visual evidence. See
[attachment representations](attachment-retrieval.md) for OCR and optional
multimodal retrieval. Start with metadata filters plus keyword and vector/hybrid
retrieval. Evaluate managed AI Search before writing a full custom indexer; keep
D1 metadata authoritative and evaluate D1 FTS5 plus Vectorize if filtering,
freshness or ranking needs exceed the managed path. Japanese keyword search
needs explicit tokenizer evaluation: AI Search's trigram has a short-term
limitation below three characters.
[R2 data source](https://developers.cloudflare.com/ai-search/configuration/data-source/r2/),
[keyword indexing](https://developers.cloudflare.com/ai-search/configuration/indexing/keyword-search/).

Expose read-only MCP search, message/thread access and attachment access with
authentication and per-object authorization. Return citations to actual MIME
parts/pages and extraction quality; retrieval failure or pending decryption must
be visible. A custom authenticated Worker can call the private search binding;
do not expose a managed public search endpoint for private mail by default.
Apply access filters before evidence reaches the model.

The requested paper,
[Retriever-Free Retrieval: Navigating Documents with Decision Models](https://arxiv.org/html/2610.35868),
introduces DecisionRAG: joint candidate decisions traverse a
topic/document/passage hierarchy. It still needs hierarchy construction and has
pruning-recall risks. Reported results use non-generative decision models,
including Jev; replacing them with Claude/GPT calls does not establish the same
latency or cost. Treat it as an experiment alongside a hybrid baseline on
bilingual mail, exact identifiers, attachments and cross-message questions, not
as a settled production dependency.

## Rules, plugins and classification

Use [owner-maintained plugins](plugins.md). Global policy controls access and
delivery, adopted CEL predicates choose candidates, and owner Workers decide
whether they can actually handle them. Owner rules stay upstream. Only explicit
`not_applicable` falls through; ambiguous outcomes are reconciled.

Ordinary rules decide known cases first. The classifier receives bounded
excerpts only when needed and returns a schema-validated category, evidence and
proposed action. Author schemas in Valibot; reusable integration contracts use
Standard Schema, with explicit JSON Schema conversion for MCP/model tooling as
described in [schema boundaries](schema-boundaries.md). Claude/GPT are provider
choices; the model cannot choose a URL or grant capabilities.
Low-confidence/error outcomes remain explicit. The one receiver of notifications
is part of the code, with idempotency and retries outside the model. Dispatch
under a lease, rechecking ownership at dispatch time.

Treat envelope/header identity as distinct from authenticated sender identity.
Only trust authentication results at the verified inbound boundary; an address
allowlist or sender-authored header alone is insufficient. Email text and
retrieved attachments are untrusted data, including when asking a model for
classification. Record closed outcome codes and IDs in logs, not bodies, codes,
passwords or tokens.

## Outbound MCP

MCP also gains a separate [outbound send capability](outbound-mcp.md), with
optional drafts/previews, explicit sender authorization and a durable outbox.
The selected transport is the native Cloudflare Email Sending binding on Workers
Paid. Sent records for sends made through fumi stay in fumi. Historical SENT
messages remain part of backfill, and ongoing capture of mail the owner sends
from Gmail is planned in the [roadmap](roadmap.md) (owner, 2026-11-17 17:37
UTC). It is independent of incoming classification and specialist plugin
ownership. Submission inputs and delivery receipts join the archive with their
own provenance; receiving mail never implicitly authorizes sending a reply.

## Password-protected attachments

Keep encrypted originals, then save verified decrypted files as distinct private
derivatives. Start with related-message search and deterministic candidate
extraction; a bounded LLM can suggest candidates with source references. Test
those candidates locally and accept only successful decryption and integrity
validation. A later password message can requeue pending attachments.

Use narrow authorized search windows, bounded attempts and strict file-count,
expanded-size, path, nesting, CPU and memory limits. No brute-force keyspace
search. Candidate secrets do not enter logs or general search indexes. The
decrypted derivative may reveal more than the original; apply explicit access
and retention rules. Supported ZIP/PDF cases must pass actual Workers tests;
unsupported formats stay archived and pending rather than silently introducing
a container dependency.
