# Documentation

Fumi is one Cloudflare Email Worker that captures, archives, retrieves, routes
and sends mail. This page is the index of its documentation and the rules for
where each kind of fact lives. Agent rules live in [AGENTS.md](../AGENTS.md)
only.

## Ownership

| Document                                            | Owns                                                        | Update rule                                                    |
| --------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------- |
| [Roadmap](roadmap.md)                               | Future work, phase order and done-when criteria             | The only work tracker; check an item only with linked evidence |
| [Architecture](architecture.md)                     | Product scope, runtime boundaries and contracts             | Update with changes; mark unimplemented behavior as proposed   |
| Feature pages (below)                               | Current behavior, limits, rollout and recovery for one area | Update in the PR that changes the behavior                     |
| [ADRs](adr/)                                        | Larger decisions, their alternatives and rationale          | Amend explicitly or supersede; preserve accepted text          |
| [Repository conventions](repository-conventions.md) | Tooling, CI, deployment and differences from sibling repos  | Update with the workflow or tool change                        |
| Research snapshots                                  | Dated observations and primary sources                      | Append or supersede; never imply current verification          |

Keep one authoritative location for each fact. Link to it rather than copying
it. Do not keep a chat transcript, a chronological decision log or a second
status list. Verification belongs in the PR; keep a dated record only when it
supports a lasting compatibility or operational claim. Private evidence (route
inventories, real-mail acceptance, private rule sets) stays outside this
repository.

## Decision records

Record a larger owner decision as an ADR in [`adr/`](adr/), and a smaller one in
the owning page with the date and UTC time, for example
`(owner, 2026-11-12 22:09 UTC)`. Land the record with the implementation PR or
as its own docs PR.

A new ADR is named `NNNN-short-title.md`, numbered after the highest existing
one; check open PRs for the same number first. It starts with `Status:` and
`Date:` lines. `Status:` says who accepted it and when (UTC), quotes the owner's
words where they decided it, says whether it is implemented, and names the ADRs
it amends or replaces. The body has Context, Decision, Consequences and
Alternatives sections. Mark anything an agent added beyond the owner's answer as
not confirmed by the owner.

After acceptance, change an ADR only through a dated amendment section, keep the
accepted text, and note the amendment in its `Status:`. An ADR that amends
another also updates the other's `Status:`. Add each new ADR to the list below
in the same PR. An accepted ADR can still be wrong; propose an amendment when
the code or evidence shows a better option.

- [0001: Agent rules in AGENTS.md and decisions in the repository](adr/0001-rules-and-decision-records.md)
- [0002: Deploy every main commit and apply its migrations](adr/0002-continuous-deployment.md)
- [0003: Signed notification webhooks with identifiers only](adr/0003-signed-notification-webhooks.md)
- [0004: Gmail backfill from Google Takeout, and grouping copies of one message](adr/0004-gmail-takeout-import-and-copy-grouping.md)
- [0005: Capture mail delivered directly to Gmail through Gmail forwarding](adr/0005-capture-mail-delivered-directly-to-gmail.md)
- [0006: Import Outlook PST exports and group them with existing copies](adr/0006-outlook-pst-import.md)
- [0007: Notify live mail whose MIME processing failed](adr/0007-notify-failed-mime-processing.md)
- [0008: fumi's own web client for the owner, and Gmail as a backup only](adr/0008-owner-web-client-and-gmail-as-backup.md)
- [0009: Upload attachment bytes to a single-use PUT target](adr/0009-attachment-upload-target.md)
- [0010: Receive SMS from the owner's phone as its own record type](adr/0010-sms-from-the-owners-phone.md)
- [0011: Verification codes and previews for the web client](adr/0011-verification-codes-in-the-web-client.md)
- [0012: Offer exclusive owners from the email handler](adr/0012-offer-exclusive-owners-at-ingress.md)
- [0013: Web client rendered on the Worker with TanStack Start, and its libraries](adr/0013-web-client-server-rendering-and-libraries.md)
- [0014: Offer sign-in codes and links to Pateat, a second exclusive owner](adr/0014-offer-sign-in-codes-and-links-to-pateat.md)
- [0015: Name each owner once and trust its manifest](adr/0015-name-owners-once-and-trust-their-manifests.md)
- [0016: Remote images in mail load through fumi, tracking images do not load](adr/0016-remote-mail-images-through-fumi.md)
- [0017: Track what is still owed on each mail, and four routing outcomes](adr/0017-track-what-is-still-owed-on-each-mail.md)
- [0018: Show BIMI logos that fumi verified itself, with or without a mark certificate](adr/0018-show-bimi-logos-verified-by-fumi.md)
- [0019: Fetch mail images at receipt, clean once per opening, hold spam images](adr/0019-prefetch-remote-mail-images-at-receipt.md)
- [0020: Routing rules and the classifier prompt in D1, edited live over MCP](adr/0020-live-routing-configuration-in-d1.md)
- [0021: Flag spam, close it, and give rules and the classifier the signals](adr/0021-flag-and-close-spam.md)
- [0022: Process live mail in the receipt workflow, not the five-minute pass](adr/0022-process-live-mail-in-the-receipt-workflow.md)
- [0023: Download linked files at receipt and treat them like attachments](adr/0023-download-linked-files-at-receipt.md)
- [0024: Verify S/MIME signatures and show who signed the body](adr/0024-verify-smime-signatures.md)
- [0025: Schedule an approved email or draft revision](adr/0025-schedule-outbound-mail.md)
- [0026: Tell open lists about changes over a WebSocket](adr/0026-notify-open-lists-over-a-websocket.md)
- [0027: Call Claude without a stored key](adr/0027-call-claude-without-a-stored-key.md)
- [0028: Hand out attachment bytes through a single-use GET target](adr/0028-attachment-download-target.md)
- [0029: Start live mail near the catalog, before its Workflow](adr/0029-start-live-mail-near-the-catalog.md)
- [0030: Redesign the web client around what is still to do](adr/0030-redesign-the-web-client.md)
- [0031: Give observers a copy of new mail](adr/0031-give-observers-a-copy-of-mail.md)
- [0032: Give side effects one plugin registry](adr/0032-give-side-effects-one-plugin-registry.md)

Decisions made before ADRs were introduced stay in their owning pages, for
example the library selections in [libraries](libraries.md). They move to an ADR
only when they change.

## Pages

Every area:

- [Limits: where they stand and what they rest on](limits.md)

Capture and archive:

- [Initial email capture and ingress runbook](ingress.md)
- [Standalone email ingress](standalone-ingress.md) (retired)
- [Mail delivered directly to Gmail](gmail-relay.md)
- [Mail API activation](mail-activation.md)
- [Archive catalog and reconciliation](archive-catalog.md)
- [Archive health](archive-health.md)
- [Operator archive repair](archive-repair.md)
- [Processing with Cloudflare Workflows](processing-workflows.md)
- [Mail tasks: later work and retries on a Queue](mail-tasks.md)
- [MIME extraction](mime-extraction.md)
- [Optional processing activation](optional-processing.md)
- [SMS from the owner's phone](sms.md)

Historical import:

- [Bulk imports: how they run, and the operator's steps](bulk-imports.md)
- [Historical Gmail import](gmail-import.md)
- [Outlook PST import](outlook-pst-import.md)
- [Import from a connected Gmail account](gmail-connector-import.md) (retired)
- [Native staging for connected Gmail originals](gmail-connector-stage.md)
  (retired)
- [Copies of one message](copy-grouping.md)

Attachments and retrieval:

- [Attachment conversion and local ZIP extraction](attachment-conversion.md)
- [Attachment retrieval representations](attachment-retrieval.md)
- [Link downloads](link-downloads.md)
- [Content search](content-search.md)
- [Managed semantic retrieval](managed-mail-search.md) (retired)

Agent API and outbound mail:

- [Agent mail API](agent-mail.md)
- [Outbound email through MCP](outbound-mcp.md)
- [Sent mail in the content search](sent-body-search.md)
- [Mail state](mail-state.md)

Web client:

- [Web client](web-client.md)
- [Verification codes](verification-codes.md)
- [BIMI logos](bimi.md)
- [S/MIME signatures](smime.md)
- [Reservations](reservations.md)

Routing:

- [Routing rules and the CEL router](routing-shadow.md)
- [Routing policy and notification context](routing-policy.md)
- [Routing dispatch](routing-dispatch.md)
- [Sender authentication](dkim.md) (formerly DKIM verification)
- [Owner-maintained plugins](plugins.md)
- [Sign-in links](sign-in-links.md)

Evaluations and research snapshots:

- [Library and service evaluation](libraries.md)
- [Schema boundaries](schema-boundaries.md)
- [Cloudflare feature evaluation](cloudflare-features.md)
- [Existing Cloudflare mail projects](existing-projects.md)
- [Web client options](web-client-options.md)
- [Remote image timings](remote-image-timings.md)
- [Live inbox updates](live-inbox.md)
- [File transfer in MCP](mcp-file-transfer.md)
- [Gmail connector tool reference](reference/gmail-tools.md)

This layout follows
[Pateat's documentation index](https://github.com/risu729/pateat/blob/main/docs/README.md)
and
[Kogane ADR 0041](https://github.com/risu729/kogane/blob/main/docs/adr/0041-documentation-scope.md),
scaled down to one Worker.
