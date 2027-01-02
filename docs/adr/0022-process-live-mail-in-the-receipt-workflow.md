# ADR 0022: Process live mail in the receipt workflow, not the five-minute pass

Status: accepted by the owner on 2026-12-12 (amended 2026-12-31 and
2027-01-01; see [Amendment (2026-12-31)](#amendment-2026-12-31) and
[Amendment (2027-01-01)](#amendment-2027-01-01)). At 04:27 UTC the owner asked
why link downloads were proposed as a scheduled job ("why scheduled job?").
Shown that four kinds of main work run only in the five-minute scheduled pass,
the owner decided at 04:34 UTC "stop using a scheduled job for attachment
conversion too" and at 04:39 UTC to move items A-1 to A-4 below, starting on
2026-12-18 16:00 JST ("do A-1 to A-4, if they are still left by then"), adding
"conversion covers all live mail". Item A-5, the routing shadow replay, was
removed separately before this record. Step names, placement, retries and which
scheduled passes stay as repairs were chosen by agents and are not confirmed by
the owner. Not implemented yet. Since 2026-12-24
([ADR 0029](0029-start-live-mail-near-the-catalog.md)) a Durable Object runs a
new mail's first steps before the Workflow starts. The Workflow still does all
of a mail's work and repeats what was not finished.

Date: 2026-12-18

## Context

- The Worker's `scheduled` handler (`src/index.ts`, every five minutes) runs
  about twenty passes in a row. Most are repairs: the receipt workflow
  `MailProcessing` (or the queue or the send path) already does the work at
  receipt, and the pass only picks up what failed and backfills older mail.
  Others are timers that must run on a clock: expired sign-in links, expired
  uploads, the owner manifest re-pin (ADR 0015), the import workflows' watchdogs
  and MCP event delivery.
- Four passes do their main work only there, so a new mail waits up to five
  minutes (and behind every other pass) for it:
  - A-1 attachment conversion (`repairAttachmentConversions`,
    docs/attachment-conversion.md): text of DOCX, XLSX, CSV, HTML, PDF and
    images, ZIP members and decrypted PDFs, for search. It is opt-in through
    `ATTACHMENT_CONVERSION_CONFIG` with a source allowlist; after the controlled
    checks of 2026-11-12 it was turned off, and production holds 4 completed
    conversions.
  - A-2 mail identity (`repairMailIdentity`, ADR 0004): header identity and copy
    group, 200 originals per pass.
  - A-3 managed mail corpus (`repairManagedMailCorpus`): uploads for semantic
    search. It is opt-in through `MANAGED_MAIL_SEARCH_CONFIG`; production rows
    stopped on 2026-11-12.
  - A-4 sent body search (`indexSentBodies`, docs/sent-body-search.md): the
    lexical index of bodies sent through fumi.
- Link downloads ([ADR 0023](0023-download-linked-files-at-receipt.md)) were
  first proposed as another such pass.

## Decision

1. **Main work runs when the mail arrives or is sent.** A-1 to A-3 become steps
   of the receipt workflow for live mail (`email_routing`); A-4 runs on the send
   path once the provider accepts the send. Each keeps its ledger, fences and
   idempotency, so a retried step does not repeat a paid call or write a second
   derivative.
2. **Conversion covers all live mail.** A-1 no longer needs a source allowlist
   for live mail; every attachment of a new live mail, and every file that ADR
   0023 downloads, is converted, OCR included. Imported mail is not converted by
   this decision.
3. **The five-minute pass keeps repairs and timers only.** (agent; since
   2027-01-02 they run [every hour](../mail-tasks.md#the-hourly-sweep), and the
   five-minute one only repairs the alarm of a scheduled send) The passes for
   A-1 to A-4 stay as repairs that retry failed or missed items in bounded
   batches, like the preview, reply-link and content-search repairs today. New
   main work goes into the receipt workflow, not into this pass.
4. (agent) Step order: identity beside routing after MIME extraction, for live
   mail only (imports keep the repair's ordered batches); conversion after
   content search, which is indexed again once the conversions settle (OCR items
   are collected in later steps); the managed corpus after conversion. Each new
   step has its own retry settings and catches its failure, so one failing step
   does not stop the rest of the run.

## Consequences

- A new attachment's text is searchable seconds after receipt instead of
  minutes.
- Conversion of all live mail spends Workers AI and AI Search calls on every
  attachment; their limits and counts are recorded in
  docs/attachment-conversion.md and revisited if cost grows.
- The managed corpus (A-3) is moved but stays under its opt-in, which is off;
  turning it on is a separate owner decision.
- The scheduled handler still runs every five minutes for repairs and timers
  (see decision 3 for the change of 2027-01-02).

## Amendment (2026-12-31)

On 2026-12-31 at 21:08 UTC, the owner approved retiring item A-3 (the unused
Managed AI Search corpus step `index-managed-corpus-v1`, scheduled
`repairManagedMailCorpus`, and `search_mail_semantic`) while the semantic
retrieval backend (AI Search vs Vectorize vs DecisionRAG) remains undecided
([#800](https://github.com/risu729/fumi/issues/800),
[managed retrieval](../managed-mail-search.md)). Items A-1 (including
`ATTACHMENT_OCR`) and A-2 remain in the receipt workflow, and A-4 remains on the
send path.

## Amendment (2027-01-01)

Accepted by the owner at 2027-01-01 17:53 UTC
([#773](https://github.com/risu729/fumi/issues/773)): notifications and routing
finish first, and OCR and image fetches become a separate process after them.
The stages' order, the instance per attempt and the limits were chosen by
agents.

- **Two Workflows at receipt.** What decision 1 put in "the receipt workflow"
  now runs in one of two. `MailProcessing` keeps what a mail needs to be read,
  found, decided on and notified, A-2 included. The new `MailEnrichment` takes
  remote images (ADR 0019), linked files (ADR 0023), the BIMI check (ADR 0018),
  the S/MIME check (ADR 0024) and A-1, conversion with OCR. Decision 3 stays:
  new main work goes into one of these two, never into the five-minute pass.
- **The boundary.** Fetches from external networks, AI or OCR other than
  routing's classifier, and optional enrichments never run inside
  `MailProcessing`. A test keeps their code out of it.
- **Order.** `MailProcessing` starts the enrichment after routing and the
  lexical index. Images and links need routing's decision, and the conversion
  indexes the mail again. So nothing of an enrichment starts earlier than
  before. What changes is that a running fetch, model call or conversion takes
  no slot of `MailProcessing`, which has 25 (an instance that only sleeps never
  took one), and that its failure cannot be one of the processing.
- **When the start fails** after its retries, the scheduled passes check BIMI
  and S/MIME and convert the attachments as before. Images are then fetched when
  the mail is opened, and linked files are not downloaded.

## Amendment (2027-01-02)

Accepted by the owner at 2027-01-01 16:42 UTC
([#776](https://github.com/risu729/fumi/issues/776)). Agents chose the
intervals.

- **Repairs are tasks.** A stage that failed, an OCR item that the provider
  still works on and a check that could not reach a host are tried again by a
  delayed message of the Queue `fumi-mail-tasks`
  ([mail tasks](../mail-tasks.md#a-stage-of-a-mail)), no longer by the
  five-minute pass of decision 3. The Workflow queues it in its last step and no
  longer waits for OCR itself.
- **An hourly pass** does the same stages for what no message was sent for.
- **Imported mail's identity** is indexed by the import after each chunk, in the
  ordered batches of the repair.
