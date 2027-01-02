# Roadmap

Status: capture, agent mail, historical import, attachment conversion/decryption
and configurable routing are implemented. Lexical retrieval is verified in
production (the optional managed AI Search adapter was retired on 2026-12-31 at
21:08 UTC in [#800](https://github.com/risu729/fumi/issues/800)); historical
backfill stopped on 2026-11-12 after 4,810 messages and moves to Google Takeout
([ADR 0004](adr/0004-gmail-takeout-import-and-copy-grouping.md)). Checked items
describe completed implementation or preparation; production acceptance is
separate. Unchecked items remain future work.

Target state: fumi is the owner's mailbox. The owner reads, checks and sends
mail in fumi's own web client (phase 4) and through agents over MCP, and does
not use Gmail day to day. Gmail stays as a passive backup: fumi forwards a copy
to Gmail, and Gmail forwards mail delivered to the Gmail address to fumi
([ADR 0005](adr/0005-capture-mail-delivered-directly-to-gmail.md), owner,
2026-11-22 21:29 UTC;
[ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md), owner, 2026-11-29
15:49 UTC). Historical Gmail backfill remains in scope. Ongoing capture of Gmail
SENT mail, other ongoing Gmail synchronization, automatic recovery of live
archive gaps from Gmail, and Gmail inbox management are out of scope.

## Phase 0: development foundation

- [x] Public repository with a single TypeScript package and locked
      dependencies.
- [x] mise tasks, hk hooks, lint/format/type checks, workflow checks and secret
      scan.
- [x] GitHub Actions CI and shared Renovate configuration.
- [x] Architecture and library proposals with explicit evaluation gates.

## Phase 1: preserve delivery and capture new mail

- [x] Inventory existing Email Routing routes, verified Gmail destinations,
      loops, and specialist Workers; design a staged cutover and rollback.
- [x] Add the cf configuration and generated runtime types; locally test the
      email handler before enabling any route. No placeholder production
      resources.
- [x] Implement Gmail forwarding and original MIME capture in private R2.
- [x] Record envelope metadata, content hash, original size, ingress provenance,
      durable ingest status and forwarding outcome independently.
- [x] Specify duplicate handling and partial R2/receipt/forwarding failure
      recovery. Processing start failures now have a D1 ledger and bounded
      repair path.
- [x] Expose bounded read-only archive health using ingestion outcomes and
      retained R2/D1 catalog evidence, including known missing originals and
      explicit unknown coverage. This does not recover missing originals or
      prove that all ingress was observed. See
      [archive health](archive-health.md).
- [x] Make forward failures identifiable: a bounded reason code in the receipt
      and log, and a failed-forward list with retry recovery in health
      ([#138](https://github.com/risu729/fumi/issues/138)). See
      [forward failure reasons](ingress.md#forward-failure-reasons).
- [x] Implement a separate D1 archive catalog and bounded R2 evidence
      reconciler. This repairs the catalog, not missing original MIME. See
      [catalog recovery](archive-catalog.md).
- [x] Add Cloudflare Workflows for immediate catalog registration, durable job
      state, retry and missing-start repair. Production activation was verified
      on 2026-11-10; see [processing Workflows](processing-workflows.md).
- [x] Bound memory and MIME sizes; test actual length, capture timeouts,
      oversized mail, malformed MIME, duplicate deliveries, and forwarding
      loops.
- [x] Establish payload-free application logs, observability and manual
      recovery.
- [x] Configure Workers Issues beta and a per-Workflow concurrency limit. See
      [Cloudflare features](cloudflare-features.md) for scope and verification.
- [ ] Configure alert delivery and an explicit retention/deletion policy beyond
      the initial keep-all behavior.
- [x] Complete and record staged production acceptance for selected routes.
- [ ] [Verify direct capture](ingress.md#checking-email-routing-coverage)
      against the private inventory before extending coverage. Check specialist
      compatibility for each proposed change. See the
      [dated adoption record](plugins.md#kogane-implementation-and-adoption-status).
- [x] Capture mail delivered directly to Gmail: Gmail forwards every incoming
      message to fumi, which never forwards it back and drops the copies it
      already holds ([#161](https://github.com/risu729/fumi/issues/161),
      [ADR 0005](adr/0005-capture-mail-delivered-directly-to-gmail.md)). See
      [mail delivered directly to Gmail](gmail-relay.md). Accepted in production
      (below).
- [x] Turn on Gmail forwarding to fumi and record its acceptance. Accepted in
      production on 2026-11-23 02:15 UTC; see
      [mail delivered directly to Gmail](gmail-relay.md).

See the [ingress implementation and runbook](ingress.md). Private route
inventory, rollback snapshots and real-message acceptance evidence stay outside
this public repo.

Done when: controlled messages arrive in Gmail and have byte-verified R2
originals; failure tests demonstrate an observable recovery path. Local tests
alone do not establish production delivery.

## Phase 2A: historical import and attachment-aware retrieval

- [x] Implement read-only resumable historical Gmail import, preserving SENT,
      labels, account/thread/date provenance and exact MIME. Trusted admin
      routes, transport account verification and synthetic checks are complete.
      See [historical Gmail import](gmail-import.md).
- [ ] Complete and independently verify the historical scope from Google
      Takeout per
  account, and group copies of one message across accounts and live capture
  ([ADR 0004](adr/0004-gmail-takeout-import-and-copy-grouping.md)). Grouping is
  implemented ([copies of one message](copy-grouping.md)); its production check
  passed on 2026-11-23, with all 276 live/Gmail pairs collapsed. The connector
  transport committed 4,810 messages (internal dates 2026-08-24..2026-11-11)
  before it stopped on 2026-11-12. No Gmail writes are supported. Per account
  ([production runs](gmail-import.md#production-takeout-runs)): momonga is done
  and verified (379 of 379 imported, 2022-07-11..2026-11-08, 2026-11-23);
  risu.minecraft is done and verified (1,137 of 1,137 imported,
  2022-06-14..2026-11-22, 2026-11-23); larva06online is done and verified (5,407
  of 5,407 imported, 2023-01-09..2026-11-22, 2026-11-24); the main account is
  done and verified (40,602 entries: 35,792 imported, 4,693 verified against the
  connector's copies, 117 conflicts kept as stored, 2020-06-10..2026-11-22,
  2026-11-27), which supersedes the stopped connector run; takuanimalsub4 is
  done and verified (120 of 120 imported, 2022-07-16..2026-11-28, 2026-11-28);
  the devsoc Workspace account is done and verified (712 of 712 imported,
  2025-03-26..2026-11-28, 2026-11-28; its Google Group archive is not imported,
  as all 49 of its messages are in the mailbox, owner); takuk.me is done and
  verified (91 of 91 imported, 2026-01-21..2026-11-29, 2026-11-29; 74 were
  already in fumi and are kept as copies, owner); risu.0729 is done and verified
  (115 of 115 imported, 2023-09-15..2026-11-30, 2026-12-02; 31 were already in
  fumi and are kept as copies). Left: the owner's other Google accounts, once
  they are exported (owner, 2026-11-28); then delete the Takeout exports from R2
  and the upload token (owner approves the destroy).
  - [x] Speed up the import before larva06online and the main account
        ([import speed](gmail-import.md#import-speed), owner 2026-11-24 04:59
        UTC): run the Workflow in APAC, cut the sequential calls per entry,
        measure on larva06online, then decide whether entries of one read run
        concurrently. Done: about 1.06 s per entry over the whole larva06online
        run instead of 5.5 s; no concurrency (owner, 2026-11-24 05:44 UTC,
        decided on the first 730 entries at about 0.6 s; kept at about 12 h for
        the main account, owner 2026-11-25 02:07 UTC).
- [x] Import the owner's two Outlook PST exports (a university Microsoft 365
      mailbox and a personal Microsoft account) as their own originals and group
      them with the copies fumi already has
      ([ADR 0006](adr/0006-outlook-pst-import.md), owner 2026-11-28 08:59 UTC).
      Done 2026-11-28 (owner go 09:39 UTC): 2,755 items imported, 2,636 of the
      2,642 already in fumi grouped with their copy, 113 new
      ([Outlook PST import](outlook-pst-import.md#production-runs-of-2026-11-28)).
- [x] Stop idle scheduled repairs from reading the whole catalog every five
      minutes, which grows with the Takeout import (owner request, 2026-11-23).
      Full repair passes run hourly and runs in between read only new sources
      and due retries. See
      [scheduled scan cadence](processing-workflows.md#scheduled-scan-cadence).
- [x] Move the main work that runs only in the five-minute scheduled pass into
      the receipt workflow or the send path: attachment conversion (for all live
      mail), mail identity, the managed mail corpus and sent body search; the
      pass keeps repairs and timers
      ([ADR 0022](adr/0022-process-live-mail-in-the-receipt-workflow.md), owner
      2026-12-12). Since 2027-01-02 what failed is tried again by
      [tasks of a Queue](mail-tasks.md), and an hourly sweep finds what they
      lost. The five-minute cron only repairs the alarm of a scheduled send
      ([#778](https://github.com/risu729/fumi/issues/778)).
- [x] Dropped: keep importing Gmail SENT mail after the historical cutoff. It
      was on hold since 2026-11-17; the owner no longer needs it, because
      hand-written mail moves to fumi's web client (phase 4) and stays in fumi's
      sent archive (owner, 2026-11-29 15:35 UTC,
      [ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md)). Until that
      client can send, mail the owner sends from Gmail stays outside fumi.
- [x] Bound request rate/concurrency and advance checkpoints only after durable
      commits. Count unique per-run provider IDs and preserve distinct
      live/backfill sources even when MIME hashes match. Controlled hosted
      native small-original staging verified exact bytes/hash; a throughput
      improvement has not been established. See
      [native staging](gmail-connector-stage.md). Complete-scope import
      acceptance remains separate.
- [x] Extract bounded MIME parts into versioned derivatives; preserve original
      bytes. Production migration, extraction and attachment-byte acceptance
      were verified on 2026-11-11. Imported sources now start the same durable
      processing path; completed MIME immediately attempts separately
      checkpointed routing and lexical indexing, with bounded repair after
      failures. Historical notifications remain suppressed. See
      [MIME extraction](mime-extraction.md).
- [x] Implement bounded managed conversion/OCR, durable coverage and
      original/derived citations, without requiring a custom `.txt` before
      managed ingestion. Controlled production checks verified local ZIP
      extraction, isolated child PDF decryption, managed DOCX conversion and
      PDF/PNG OCR on 2026-11-12. Eleven authenticated resource downloads passed
      full hash and provenance checks, and all four lexical marker queries
      verified exact original/derived citation hashes, authenticated URIs and
      supported excerpts. Broader real-document acceptance remains separate. See
      [attachment conversion](attachment-conversion.md).
- [ ] Compare optional visual retrieval against text/OCR projections.
- [x] Add authenticated MCP metadata search, message/thread reads and attachment
      resources. See [agent mail](agent-mail.md) for explicit coverage and
      limits.
- [x] Build a bounded lexical retrieval baseline over plain-text bodies and
      supported UTF-8 attachments with citations. Authenticated source downloads
      and citation hashes were verified in production on 2026-11-12. See
      [content search](content-search.md).
- [x] Verify opted-in OCR on controlled PDF/PNG production fixtures.
- [x] Verify converted-attachment lexical citations against authenticated
      downloads.
- [x] Verify a bounded production semantic/hybrid sample against lexical
      retrieval: all three returned the same historical source, with supported
      excerpts, authenticated text/raw hashes and matching raw provenance. Two
      managed queries were used with rewriting and answer generation disabled.
      This is source/citation acceptance, not exhaustive retrieval-quality
      evaluation or complete corpus coverage. See
      [managed retrieval](managed-mail-search.md).
- [x] Verify controlled ZIP, decrypted PDF OCR, DOCX and PNG OCR retrieval in
      both semantic and hybrid modes. Eight format/mode checks matched derived,
      original attachment and raw MIME hashes, authenticated URIs and supported
      excerpts. This uses an administrator-targeted fixture corpus and does not
      establish whole-archive coverage or general retrieval quality.
- [ ] Compare AI Search with explicit D1/Vectorize indexing on Japanese mail,
      exact numbers, sender/date constraints and attachment-heavy questions. The
      unused Managed AI Search adapter was removed on 2026-12-31 at 21:08 UTC
      ([#800](https://github.com/risu729/fumi/issues/800);
      [managed retrieval](managed-mail-search.md)) until this comparison decides
      the semantic retrieval backend.
- [ ] Evaluate DecisionRAG separately against that baseline; measure recall,
      citation accuracy, incremental update cost, latency and total model cost.
- [ ] Handle deletions/retention consistently across originals, derivatives and
      indexes; distinguish import completion from indexing completion. The
      retired API import status route was removed on 2026-12-31
      ([#792](https://github.com/risu729/fumi/issues/792);
      [historical Gmail import](gmail-import.md)); `get_mail_health` reports
      MIME and processing coverage separately from archive catalog counts.
      Deletion and retention still need an owner policy decision.

## Phase 2B: routing and selective model use (parallel with 2A)

- [x] Pin a Workers-compatible CEL evaluator and test a structurally bounded
      subset. See [routing shadow](routing-shadow.md) for the deliberately
      narrow language, input grants and synthetic runtime evidence.
- [x] Prepare a private deterministic policy candidate with 27 bounded rules and
      51 synthetic fixtures, retaining dated exception precedence and holding
      unresolved cases. The candidate is reviewed but inactive; its contents and
      provenance stay outside this repository.
- [ ] Activate the reviewed private policy and verify notification behavior with
      an explicitly configured receiver. Case and acknowledgement context was
      removed on 2026-12-12 02:33 UTC (risu); migration 0040 drops the empty
      `routing_context` table. Urgent-candidate rules, the tayori receiver and
      the Claude classifier (`claude-haiku-5-5`) for the rest are live since
      2026-12-10. See
      [production notification policy](routing-dispatch.md#production-notification-policy).
- [x] Define a plugin manifest and adoption contract. Integration owners publish
      their own rules and handlers; fumi pins and adopts them rather than
      maintaining copies of their business rules. See [plugins](plugins.md).
- [x] Add strict specialist-owner HTTP/service/RPC adapters and durable
      receipts. The Kogane owner adapter is deployed. Private owner-only RPC
      adoption and the first durable decline of a controlled no-code message are
      verified. Repeat-receipt verification and real end-to-end OTP acceptance
      remain unverified. See
      [owner status](plugins.md#kogane-implementation-and-adoption-status).
- [x] Route V Point code mail through fumi instead of Kogane's direct route
      (owner, 2026-12-11 03:33 UTC): owner offers at ingress
      ([ADR 0012](adr/0012-offer-exclusive-owners-at-ingress.md)), the Email
      Routing cutover (owner OK 2026-12-11 04:46 UTC) and handled offers,
      measured in
      [owner status](plugins.md#kogane-implementation-and-adoption-status). The
      backlog latency check is still open.
- [x] Offer sign-in codes and links to Pateat as a second exclusive owner
      ([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md), owner
      2026-12-11 04:38 UTC), in this order: named RPC owner bindings; `channel`,
      SMS offers and immediate SMS owner lanes with two-owner tests; owner
      failures always notified; the sign-in link rule, DKIM
      `authenticatedDomain`, `signIn` and the 15-minute payload scrub; then the
      SMS latency record and Pateat's adoption once Pateat publishes its
      manifest. Pateat (`pluginId` `pateat`, `ref` `pateat`, after Kogane) is
      adopted in production revision 8, active 2026-12-11 15:21 UTC (owner,
      15:13 UTC). Pateat takes codes since its `FUMI_OWNER_ID` was set at 15:34
      UTC (owner, 15:33 UTC). SMS latency, recorded 2026-12-18 in
      [owner status](plugins.md#kogane-implementation-and-adoption-status):
      receipt to the owner's answer in 2.1 s median (12 SMS, at most 2.5 s).
      Since the ADR's amendment of 2026-12-30 (owner, 06:21 UTC), mail whose
      subject names a code that fumi does not find is offered too.
- [x] Name each owner once and trust its manifest
      ([ADR 0015](adr/0015-name-owners-once-and-trust-their-manifests.md), owner
      2026-12-11 12:29 UTC), in this order: the artifact and shadow candidate
      read the new owner shape (`{ref, pluginId, priority, enabled}` plus the
      pinned manifest) as well as the old one; the production artifacts move to
      it and the old shape is removed; then a scheduled pass applies manifest
      updates by itself, with its guards. Pateat's adoption uses the new shape.
      Done: the new shape is the only one, production moved to it, and the
      scheduled pass pins manifest updates.
- [x] Simplify the contract with Workers of the same account
      ([#814](https://github.com/risu729/fumi/issues/814), owner 2027-01-01
      17:53 UTC). Done: a new manifest is pinned on the first read, and an offer
      has no request digest, manifest digest, expiry or OIDC token, and a
      notification goes to tayori as an unsigned call over its Service Binding.
- [x] Give adopted observers a copy of new mail
      ([ADR 0031](adr/0031-give-observers-a-copy-of-mail.md), owner 2026-12-25),
      first for Kogane's card payment notices. In production since 2026-12-25,
      and confirmed on the first real notices on 2026-12-28
      ([plugins](plugins.md#koganes-card-use-notices)).
- [x] Let Pateat close sites' notices of its own sign-ins
      ([plugins](plugins.md#pateats-sign-in-notices), owner 2026-12-28 17:57
      UTC). In production since 2026-12-28, and confirmed on real notices on
      2026-12-29.
- [ ] Give side effects one plugin registry
      ([ADR 0032](adr/0032-give-side-effects-one-plugin-registry.md),
      [#806](https://github.com/risu729/fumi/issues/806)). Done: the registry,
      `plugin_deliveries`, Web Push, the external observers, and the
      notification webhook as the built-in `tayori-webhook`, without a
      destination in the rule set. Next: dropping the columns and tables that
      only an older Worker reads
      ([#902](https://github.com/risu729/fumi/issues/902)).
- [x] Deterministic rules first, optional bounded Claude structured
      classification for unresolved cases, then one administrator-configured
      generic webhook. Actual classifier credentials and webhook receiver are
      deferred. A webhook proxy selects the active Grok Bot A/B account; fumi
      sends to that one URL and does not select accounts (owner, 2026-11-12
      22:50 UTC). The proxy is built by this project's agents (owner, 2026-11-20
      17:13 UTC).
- [x] Sign the generic webhook with Standard Webhooks, retry it with a stable
      `webhook-id`, and send identifiers and classification only
      ([ADR 0003](adr/0003-signed-notification-webhooks.md)).
- [x] Design the receiver as a generic webhook relay: signature check,
      `webhook-id` deduplication and an active target set through MCP. The relay
      design was accepted 2026-11-22 14:23 UTC, and a Grok run was verified to
      read `messageId` from the webhook body. See
      [routing dispatch](routing-dispatch.md).
- [x] Build and deploy the relay in its own repository,
      [risu729/tayori](https://github.com/risu729/tayori). fumi delivers to it
      since 2026-12-10.
- [x] Never notify mail received before a configured cutoff, so pointing the
      destination at the relay does not notify the mail held while there was
      none (owner, 2026-11-28 16:54 UTC). See
      [notification cutoff](routing-dispatch.md#notification-cutoff).
- [x] Notify live mail at its MIME outcome, and always notify a failure
      ([ADR 0007](adr/0007-notify-failed-mime-processing.md)). See
      [failed MIME processing](routing-dispatch.md#failed-mime-processing).
- [x] Fence the active generic destination by generation, drain old uncertainty
      before activation, and preserve stable operation identity across
      revisions. Without a configurable destination the generation fence went
      ([#806](https://github.com/risu729/fumi/issues/806)).
- [x] Implement authenticated dispatch, stable idempotency keys, an outbox,
      bounded retries, a dead-letter path and status reconciliation for
      ambiguity.
- [x] Persist deterministic rule/plugin shadow decisions with versioned private
      configuration, provenance fences and bounded repair. Historical mail is
      suppressed and no dispatch is permitted. Private policy activation and
      model shadow evaluation remain separate.
- [x] Read routing rules, per-rule usage and one message's routing explanation
      over MCP behind `mail:routing`, part of
      [#145](https://github.com/risu729/fumi/issues/145). Per-rule times come
      from the revision records of the rule change tools below. See
      [routing shadow](routing-shadow.md#reading-rules-and-their-usage-over-mcp).
- [x] Change rules over MCP: propose, update or retire a candidate rule as a new
      configuration revision, validated before anything is written, behind
      `mail:routing` plus `mail:routing:write` (retired since,
      [#789](https://github.com/risu729/fumi/issues/789)), with an expected
      SHA-256 and an R2 conditional write, and immutable revision records so
      rule history becomes available
      ([#145](https://github.com/risu729/fumi/issues/145) item 2). Activation
      stays a separate administrator action. See
      [routing shadow](routing-shadow.md#changing-candidate-rules-over-mcp).
- [x] Change the live rules over MCP from D1 rule sets: propose, update, retire,
      roll back and change settings as a new rule set with
      `expected_rule_set_id`, taken up by dispatch at once
      ([ADR 0020](adr/0020-live-routing-configuration-in-d1.md); replaces the
      candidate-only tools). See
      [changing rules over MCP](routing-dispatch.md#changing-rules-over-mcp).
- [x] Read and change the classifier policy over MCP (`get_routing_policy`,
      `update_routing_policy`, `rollback_routing_policy`) as new D1 policies
      with `expected_policy_id`. See
      [changing the policy over MCP](routing-policy.md#changing-the-policy-over-mcp).
- [x] Import the R2 objects into D1 in production (2026-12-12 07:47 UTC: rule
      set 10, policy 1) and remove the R2 fallback and the import tool (ADR 0020
      step 2 and the first part of step 3). See
      [rule sets in D1](routing-dispatch.md#rule-sets-in-d1).
- [x] Delete the two R2 objects (2026-12-12 09:00 UTC) and remove the candidate
      (shadow) configuration and its code; `routing_rule_usage` evaluates any D1
      rule set on recent live mail and `explain_routing` reads dispatch evidence
      only (ADR 0020 step 3). See
      [reading rules over MCP](routing-shadow.md#reading-rules-and-their-usage-over-mcp).
- [x] Drop the empty `routing_shadow_decisions` and `routing_shadow_scan`
      tables, one release after the shadow code is gone (ADR 0020 step 3,
      migration `0070_retire_routing_shadow_and_dkim_pending.sql`,
      [#794](https://github.com/risu729/fumi/issues/794)).

## Phase 2C: outbound email through MCP

- [x] Select native Cloudflare Email Sending on the Workers Paid deployment
      baseline.
- [x] Verify sender domains, account quotas and production binding configuration
      before activating sending; controlled sending was verified on 2026-11-11.
- [x] Add separately scoped draft, preview, send, reply and send-status MCP
      tools. A permitted explicit send invocation may send directly; an
      interactive confirmation screen is not a universal requirement.
- [x] Authorize sender identities, recipients, attachments and reply targets
      from trusted caller grants. Mail/search content cannot grant send
      permission.
- [x] Persist a stable logical send ID, validated input and outbox state before
      provider submission. Reject key reuse with different content.
- [x] Reconcile retained submission receipts and known-provider delivery events;
      preserve uncertainty and do not blindly retry a send after a timeout.
      Track accepted, delivered, bounced and failed as distinct states.
- [x] Archive the submitted content and provider receipts, linking replies to
      source messages. Do not claim these are the provider's final wire bytes.
- [x] Test thread headers, attachment limits, duplicate calls, timeout after
      acceptance, authorization failures and provider delivery events.
- [x] Implement signed MCP Events with durable lifecycle events, scoped
      subscriptions, replay and bounded retries.
- [x] Activate and verify authenticated production MCP reads, sender domains,
      sends/replies, attachment hashes, idempotency and provider delivery
      events.
- [x] Search sent mail's metadata over MCP: `search_messages` (then
      `search_emails` and `search_email_ids`) returns fumi-sent records (until
      [#786](https://github.com/risu729/fumi/issues/786) only the caller's own)
      beside archived mail, with `in:sent` and `in:inbox` (owner request,
      2026-11-23). Migration `0021` adds the subject and attachment count to D1.
      Synthetic tests only. See
      [searching sent mail](agent-mail.md#searching-sent-mail).
- [x] Search sent mail bodies in `search_mail_content` through its own index
      (approved by the owner on 2026-11-24 in
      [sent mail body search](sent-body-search.md), which keeps
      `search_mail_semantic` archive-only). Migration `0024` adds the index; a
      scheduled stage fills it. Verified in production on 2026-11-24. Since
      migration `0093` (2027-01-02,
      [#802](https://github.com/risu729/fumi/issues/802)) sent mail is in the
      one index of all messages.
- [x] Find Takeout-imported Gmail SENT mail with `in:sent`: the whole Takeout
      label `Sent`, and PST items of a top-level `Sent Items` folder (owner,
      2026-12-11 15:32 UTC,
      [searching sent mail](agent-mail.md#searching-sent-mail)).
- [ ] Blocked: re-introduce MCP Events once finalized as a standard and
      supported by `mcp-portal`
      ([#789](https://github.com/risu729/fumi/issues/789)). The unused draft
      implementation, scheduled delivery pass, and `mail_events` writes were
      removed on 2026-12-31
      ([#790](https://github.com/risu729/fumi/issues/790)); Grok Bot stays the
      primary notification target through the routing webhook.

See [outbound MCP](outbound-mcp.md) and the [agent API](agent-mail.md).
Implementation and synthetic tests do not establish production delivery. Sends
made through fumi stay in fumi's own sent archive. Mail the owner sends by hand
will go through fumi's web client (phase 4) and stay there too; Gmail SENT is
not captured after the historical cutoff
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md)).

## Phase 2D: Gmail as a backup

Gmail forwarding stays on as a backup and is not retired
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md), owner, 2026-11-29
15:49 UTC). The unactivated `archive-only` runtime mode was removed on
2026-12-31 ([#804](https://github.com/risu729/fumi/issues/804);
[standalone ingress](standalone-ingress.md)).

- [ ] Verify historical import completeness and fumi's independent
      receive/store, retrieval/MCP, routing/notification and send/reply paths.
- [ ] Once the web client can send (phase 4), the owner removes the Gmail "Send
      mail as" identities and revokes their SMTP token, so every hand-written
      mail goes through fumi. Agent proposal, not yet confirmed by the owner.
- [ ] Only if the owner later decides to drop the Gmail backup copy (blocked on
      prerequisites rather than keeping unactivated build-time ingress modes):
      confirm the failure policy, decouple relay recognition from `FORWARD_TO`
      ([limits](gmail-relay.md#limits)), and cut over cleanly.

Current forwarding remains enabled as a passive backup
([Gmail forwarding failure invariant](ingress.md#gmail-forwarding-failure-invariant)).

## Phase 2E: SMS from the owner's phone

Receive SMS on every line of the owner's phone and keep it apart
from mail ([ADR 0010](adr/0010-sms-from-the-owners-phone.md), owner, 2026-12-10
11:31 UTC). See [SMS](sms.md).

- [x] Add `sms_messages`, the signed `POST /api/sms/ingest` path, raw R2 storage
      under `sms/` and a reconcile or health check for it, with synthetic tests
      (`src/sms/sms-ingest.ts`, `test/sms-ingest.test.ts`).
- [x] Add the `sms:read` scope (retired since,
      [#787](https://github.com/risu729/fumi/issues/787)) and the MCP tools for
      SMS (now `search_messages` and `read_messages`); ship the release before
      adding the scope to any grant (`src/sms/sms-read.ts`; granted to the owner
      2026-12-10 12:47 UTC, see [SMS](sms.md#reading)).
- [x] Bypass Access for `/api/sms/ingest` only, with a WAF rate limit, in
      risu729/infra, and configure the keys and device privately (every line is
      kept, owner, 2026-12-10 13:20 UTC). Live through the Cloudflare API since
      2026-12-10 12:41 UTC; risu729/infra#247 adopts it once HCP Terraform is
      back (see [SMS](sms.md#production)).
- [x] Set up the app on the owner's phone and verify a real SMS end to end
      before the owner relies on it abroad (2026-12-10 13:43 UTC).
- [x] Record the owner's number of each SIM in `line_number`, from a private map
      in `SMS_INGEST_CONFIG` (owner, 2026-12-10 13:54 UTC;
      [SMS](sms.md#configuration)).
- [x] Set `lines` in production and give the SMS stored before it their number
      (2026-12-10 14:34 UTC, [SMS](sms.md#production)).
- [ ] Verify delivery while roaming abroad, and after a phone restart.
- [x] Notify new SMS through the same rules, classifier and webhook as mail
      (owner, 2026-12-10 13:55 UTC;
      [routing dispatch](routing-dispatch.md#sms)).
- [ ] The inbox bots read an `sms_` notification with `read_messages` (techo
      rules),
      and one real SMS is notified end to end.
- [x] Offer SMS to owners whose manifest reads `channel`, right after ingest
      ([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md),
      [routing dispatch](routing-dispatch.md#sms)).
- [ ] Later: notify new SMS through MCP Events once re-introduced
      ([#789](https://github.com/risu729/fumi/issues/789)).

## Phase 3: encrypted attachments

- [x] Detect password-protected ZIP/PDF and preserve encrypted originals
      independently from verified derivatives. Isolated PDF processing requires
      explicit opt-in.
- [x] Search bounded related archive messages for ephemeral password-shaped
      hints under namespace/participant/thread-or-subject-or-filename
      constraints. Actual cryptographic decryption proves success; model
      extraction is optional future work and is not required for the implemented
      path. Retained originals, the activation binding snapshot and rechecked
      hosted ZIP/PDF outputs corroborate related-mail lookup without
      per-candidate telemetry; see
      [attachment acceptance](attachment-conversion.md).
- [x] Verify decryption locally with bounded attempts, size/time/expansion
      limits; save a distinct decrypted derivative only on verified success.
- [x] Keep resolved candidate values out of logs, MCP results and new derivative
      text indexes. Original mail containing passwords is not retroactively
      redacted. Apply separate access controls and retention to the newly
      readable derivative.
- [x] Test zip.js without Web Workers/WASM and LibPDF in an isolated Dynamic
      Worker on actual local workerd. Unsupported or oversized formats retain
      explicit coverage. Controlled production PDF decryption is verified;
      hostile-input CPU/memory limit enforcement remains a separate acceptance.
- [x] Download files from links in mail and process them like attachments
  ([#146](https://github.com/risu729/fumi/issues/146), owner, 2026-11-21 19:44
  UTC). See [link downloads](link-downloads.md) for the design; the owner
  decided parts C and D on 2026-12-12
  ([ADR 0023](adr/0023-download-linked-files-at-receipt.md)). Parts, each its
  own PR:
  - [x] A: deterministic URL extraction, hard-limit URL policy and safe fetcher,
        as library code that production does not call.
  - [x] B: model selection of candidates by index, as library code that
        production does not call. It reuses the routing classifier's model, key
        and daily budget behind its own opt-in until the owner picks the model
        and key.
  - [x] C: receipt-workflow steps for live mail, D1 ledger, R2 storage,
        conversion and decryption, after a Haiku/Sonnet/Opus comparison picks
        the model.
  - [x] D: downloaded files through the attachment MCP tools, and a pending
        download listing.

## Phase 4: owner web client

fumi's own mailbox-only web client is the owner's mail client, replacing
day-to-day Gmail use: served by the fumi Worker behind the same Cloudflare
Access protection, installable on a phone, calling fumi's own code
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md)). The owner asked
to start it on 2026-12-11 02:15 UTC. The pages are rendered on the Worker with
TanStack Start, mail HTML is cleaned on the Worker and shown in a sandboxed
frame, and the libraries are chosen
([ADR 0013](adr/0013-web-client-server-rendering-and-libraries.md)). One PR per
item.

What the screens show (owner, 2026-12-09 16:39 and 16:44 UTC): fumi keeps no
read or unread state and no "seen up to here" mark
("isn't a 'seen up to here' mark unnecessary?"); the list is live mail, newest
first, with each row's dispatch outcome and the rule that decided it, filtered
by outcome ("not notified"), date range and To address; the dispatch outcome is
readable under `mail:read`; spam gets no special handling; the phone is Android
and verification codes arrive by Web Push.

- [ ] Use the [maintained project evidence](web-client-options.md) as research
      input for components (editor, list and reader layout), not as a gate.
      Calendar, booking and drive features are out of scope.
- [x] Hono: route `src/http/http.ts` through a Hono 5 app with the same paths,
      checks, status codes and error bodies. No client code. One difference: a
      HEAD answer no longer carries the JSON error as a body object (HTTP never
      sent it).
- [x] First client PR: TanStack Start in the build, loaded by a dynamic import;
      pages and files behind the Access JWT check; one server-rendered page with
      the nonce Content Security Policy; the build, Vitest and
      `test/artifact.mjs` changes ADR 0013 lists; lint; the screenshot task; the
      manifest and the service worker ([web client](web-client.md)).
- [x] Open the deployed page with a real Access sign-in on the laptop
      (2026-12-11 06:23 UTC, the owner's Chrome): the page renders and takes
      over, the Refresh button's server function call answers 200, the service
      worker registers, the manifest and icons load with the Access cookie, and
      the headers were the ones [web client](web-client.md) listed then
      (`Cache-Control: no-store` on the page). Found there: Cloudflare's edge
      added its Web Analytics script to the page.
- [x] Turn off the Web Analytics script that Cloudflare's edge adds, for the
      owner's personal-use sites, in the Cloudflare configuration
      (risu729/infra) and not in the Worker (owner, 2026-12-11 06:35 UTC: "do
      not stop the measurement script that way; the personal-use sites should be
      configured to stop it", after a proposal to send
      `Cache-Control: no-transform` on pages). Done 2026-12-11 06:38 UTC by a
      configuration rule on the zone
      ([infra#270](https://github.com/risu729/infra/issues/270),
      [infra#271](https://github.com/risu729/infra/pull/271)); the deployed page
      then had no `cloudflareinsights` script.
- [x] Test push to the phone, before A (owner, 2026-12-11 06:35 UTC, on the
      proposal to leave it to D: "no, do it now. Update the roadmap"): VAPID
      keys as secrets, a D1 table of subscriptions with endpoints only on
      `fcm.googleapis.com`, a control on the page that asks for notification
      permission and stores the subscription, and a control that sends one test
      push to the owner's devices. ADR 0013 placed this test in the first client
      PR. Implemented as
      [web client: notifications](web-client.md#notifications); a subscription
      the push service reports as gone is dropped there too.
- [x] Set the VAPID key pair as the production secret `WEB_PUSH_VAPID` and check
      on the deployed page that the notification controls appear. Done
      2026-12-11 07:39 UTC: the pair was generated inside the Cloudflare API
      call that stored it, so the private key exists only in the secret. Checked
      07:39 UTC in the owner's Chrome: the page shows "0 devices registered."
      and both buttons, the test button disabled.
- [x] Open the page on the phone, install it, allow notifications and receive
      the test push (the owner). Done by the owner on 2026-12-11: the three
      steps (open the page in Chrome on Android, "Allow notifications on this
      device", "Send a test notification") at 07:57 UTC ("1-3 done"), and the
      app installed at 07:58 UTC ("installed"). The catalog then held one
      subscription, stored at 07:57 UTC, on `fcm.googleapis.com`. This is the
      first delivery through Chrome's push service.
- [x] A, read: the live mail list, search, the mail page `/m/<id>`, mail HTML
      cleaned on the Worker and shown in a script-free sandboxed frame with
      remote content blocked, the inline image route, the hostile-corpus test,
      legacy charset decoding, attachment download, attachment previews shown
      when the mail opens (images, and PDFs drawn in the page by PDF.js, owner,
      2026-12-11 15:16 UTC), hit targets of at least 44 px, and the mail frame's
      background following the app's light or dark scheme (owner, 2026-12-11
      15:10 UTC). Server functions require the headers ADR 0013 lists. One PR
      per part, all done: the live mail list with the verification code and its
      copy button on each row
      ([web client: mail list](web-client.md#mail-list)), and the mail page with
      the body as text and the attachments' names
      ([web client: mail page](web-client.md#mail-page)), and mail HTML cleaned
      on the Worker in a script-free sandboxed frame, with the hostile-corpus
      test ([web client: mail HTML](web-client.md#mail-html)), and its remote
      images loaded through fumi with tracking images removed (owner, 2026-12-11
      11:44 UTC, [ADR 0016](adr/0016-remote-mail-images-through-fumi.md)), and
      the inline image route for the mail's own `cid:` images, and attachment
      download, and search of live and imported mail by words in bodies and text
      attachments or by header operators
      ([web client: search](web-client.md#search)), and image attachments shown
      as tiles on the mail page with hit targets of at least 44 px, PDF
      attachments drawn there by PDF.js, and legacy charsets, which the MIME
      extraction already decodes to UTF-8
      ([web client: mail page](web-client.md#mail-page), checked for
      ISO-2022-JP, Shift_JIS and EUC-JP), with ISO-2022-JP escape pairs that the
      Encoding Standard reads as U+FFFD read as mail clients do
      ([MIME extraction](mime-extraction.md#iso-2022-jp-escape-pairs)).
- [x] B, outcome: each row's dispatch outcome and deciding rule, and the "not
      notified", date range and To address filters, read under `mail:read`
      without giving the browser `mail:routing`. The outcomes mean something
      only after the private policy is active and the tayori relay is live
      (phase 2B), which they are since 2026-12-10. The row's outcome comes
      before the rest of A (owner, 2026-12-11 08:49 UTC, on seeing the list
      without it: "wait, I can't tell how it was handled"), then the "not
      notified" filter. Done so far: the outcome and deciding rule on each row
      ([web client: outcome](web-client.md#outcome)), the rule's ID being kept
      from then on, and the "not notified" filter
      ([web client: not notified](web-client.md#not-notified)), and the mail
      page's detailed handling under `mail:routing`: rule with its expression,
      classifier policy, notification and owner lanes (owner, 2026-12-11 15:03
      UTC; [web client: handling](web-client.md#handling)). Then the
      authentication results on the mail page and in `read_messages`, as
      Cloudflare's own `Authentication-Results` at receipt (owner, 2026-12-11
      15:19 UTC; [web client: authentication](web-client.md#authentication)).
      Then these details behind a tap on the sender (with the envelope sender
      and the sending server) and on the outcome, with no policy IDs (owner,
      2026-12-11 16:05 UTC; [web client: details](web-client.md#details)). Then
      the date range and To address filters, as chips and a sheet shared with
      the search (owner, 2026-12-11 16:25 UTC;
      [web client: conditions](web-client.md#conditions)).
- [x] Sent mail and conversations (owner, 2026-12-11 15:11 UTC): a "Sent" list
      and a page for fumi-sent mail, read-only, ahead of C; and on the mail page
      the earlier mail of its thread and its replies, linked by Message-IDs in
      In-Reply-To and References, fumi-sent mail included, without subject
      matching (owner, 15:27 UTC,
      [web client: conversation](web-client.md#conversation)). Done in parts:
      the reply links in D1, imported sent mail in `in:sent`, the Sent list and
      the page of a send ([web client: sent](web-client.md#sent)), the
      conversation on both pages, and the conversation in MCP `read_messages`
      (owner, 15:33 UTC;
      [agent mail: conversation](agent-mail.md#conversation)).
- [x] The redesign ([ADR 0030](adr/0030-redesign-the-web-client.md), owner
      2026-12-24 11:49 UTC), the phone and the laptop together in each part:
  - [x] the look, two-line rows, To do as the home screen, the list beside the
        mail on a wide window;
  - [x] one chip for each filter field with a list of single choices, in place
        of the filter sheet;
  - [x] in place of those chips, every condition opened from the search box,
        with suggestions while typing (owner, 14:58 UTC);
  - [x] the mail page: what to do with it in a bar, the next mail after Done,
        the rest behind More;
  - [x] the file viewer opened from the list;
  - [x] the screens shown while something loads;
  - [x] keyboard shortcuts and choosing several mails;
  - [x] a push when a sent mail could not be delivered;
  - [x] writing, the drafts, and taking a send back;
  - [x] sending at a set time, following up on a sent mail and sending again one
        that did not arrive;
  - [x] the settings screen with the control of D below.
- [x] C, send: compose in plain text, reply, forward, drafts, address
      suggestions, the sent list and delivery status through the existing
      outbound path. The browser principal needs `mail:read`, `mail:draft` and
      `mail:send` grants.
- [x] D, phone: what the test push above leaves of Web Push: a control to remove
      a device, and the pushes other items send.
- [ ] Verification codes
      ([ADR 0011](adr/0011-verification-codes-in-the-web-client.md),
      [status](verification-codes.md#status)): store each live mail's code and
      preview in D1 from a Workflow step beside routing, fill and backfill since
      2026-11-11, show `code` with a copy button on To do, the mail page and the
      SMS page, and push code mail once D exists. Done so far: the storage, the
      fill and the backfill, the code with its copy button on To do and the mail
      page, and the push of code and sign-in-link mail
      ([push](verification-codes.md#push)).
- [x] Push a code 3 to 5 seconds after receipt instead of about 9
      ([ADR 0029](adr/0029-start-live-mail-near-the-catalog.md), owner
      2026-12-24 11:32 UTC): live mail starts in a Durable Object near the
      catalog. Live since 2026-12-24 12:18 UTC; the first code mail's push was
      sent 4.7 seconds after receipt
      ([times](processing-workflows.md#head-start)).
- [ ] Mail state and routing outcomes
      ([ADR 0017](adr/0017-track-what-is-still-owed-on-each-mail.md), owner
      2026-12-12 03:38 UTC): (a) `new` / `kept` / `done` per live mail and SMS
      with `set_mail_state`, `is:` and `rfc822msgid:` operators, state in
      `read_messages`, health counts and the web client's "To do",
      Done, Keep and Reopen; (b) after the routing configuration moves to D1,
      the outcomes `notify`, `leave`, `ignore` and `unknown`, `authDomain`,
      per-sender classifier notes and push from rules and for code and
      sign-in-link mail; (c) the new rules and prompt live and the state start
      time set; (d) mark the Gmail INBOX threads `kept`. Done so far: the state
      tables, `set_mail_state` and `mail_state` in `read_messages`
      ([status](mail-state.md#status)), and the push of code and sign-in-link
      mail and from rules with `push` ([push](verification-codes.md#push)).
- [x] BIMI logos ([ADR 0018](adr/0018-show-bimi-logos-verified-by-fumi.md),
      owner 2026-12-12 04:11 and 04:29 UTC): check each new live mail's BIMI
      record, mark certificate (VMC or CMC) and logo on arrival, logos without a
      certificate too, a 20 px logo before the sender in the list, search, mail
      page and sender sheet, the verification details under "How it arrived",
      and `bimi` in `read_messages`. Live mail received before the change is
      checked too (owner, 04:42 UTC).
- [x] S/MIME signatures ([ADR 0024](adr/0024-verify-smime-signatures.md), owner
      2026-12-12 04:57 UTC and 2026-12-18 16:56 UTC): (a) check
      `multipart/signed` mail on arrival and live and imported mail already
      archived (signature, path to Mozilla's Email-trusted roots, validity at
      receipt, From address, CRLs), with the monthly roots refresh; (b) the
      S/MIME row under "How it arrived", `smime` in `read_messages`, and the
      signature part hidden from the attachments
      ([S/MIME signatures](smime.md)).
- [x] Reservations ([reservations](reservations.md), owner 2026-12-24 12:01
      UTC): the flights and events a mail states as schema.org data, JSON-LD or
      Microdata, above the mail's body.
- [ ] Faster remote images
      ([ADR 0019](adr/0019-prefetch-remote-mail-images-at-receipt.md), owner
      2026-12-12 04:51 and 04:52 UTC): (a) one clean per opening for the image
      route; (b) the "may load remote images" predicate and the mail page's
      "Show images" button for spam, wired to the spam boolean once routing
      stores it; (c) images of new live mail fetched at receipt into R2 and
      served from there; (d) measure openings again in Workers Logs and Browser
      2. Done so far: (a)
      ([fumi#428](https://github.com/risu729/fumi/pull/428)), the button and
      predicate of (b), (c), and the predicate wired to the spam flag
      ([ADR 0021](adr/0021-flag-and-close-spam.md) decision 6), and (d) with
      synthetic mail ([timings](remote-image-timings.md)).
- [ ] Set `SameSite=Lax` on the Access application's cookie (risu729/infra).
- [ ] Explain routing decisions, adoption versions, retry states and pending
      items.

## Decisions still open

Broader CEL language support, DecisionRAG quality comparison, additional
attachment formats, actual classifier model/key, plugin distribution and the
production webhook receiver remain open. For the web client
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md)), the owner has
not yet chosen whether to remove the Gmail "Send mail as" identities once the
client can send. Bounded CEL adoption, durable owner offers, generic dispatch,
optional Claude classification, local ZIP/PDF decryption and managed OCR/hybrid
retrieval are implemented with private opt-in configuration. Code/tests alone do
not establish a complete corpus, real model quality or downstream delivery. The
API target `fumi.takuk.me`, lexical retrieval and outbound send/reply paths have
separate recorded production acceptance. Gmail backfill remains in progress;
deletion is not implied by implementation completion.
