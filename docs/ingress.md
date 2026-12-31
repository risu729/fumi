# Email capture

The default receive mode preserves Gmail forwarding and stores private original
MIME in R2. Downstream processing handles parsing, extraction, indexing and
routing independently. The optional [standalone mode](standalone-ingress.md)
requires confirmed raw storage and skips forwarding; production activation is
separate. Encrypted attachments remain intact in their original MIME.

Gmail forwarding stays on as a backup that the owner does not use day to day
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md)); retiring it
through the archive-only cutover of the
[roadmap](roadmap.md#phase-2d-gmail-as-a-backup) is optional. Gmail-based
archive recovery is out of scope; historical backfill remains a migration task.
Mail delivered directly to Gmail comes back through Gmail's own forwarding and
is handled as described in
[mail delivered directly to Gmail](gmail-relay.md).

## Delivery and storage boundaries

Gmail forwarding and archival are independent operations. An archive failure
must not prevent the forwarding attempt. A successful forwarding API call
records Cloudflare acceptance, not Gmail inbox placement. An exception does not
establish that SMTP will retry. If either operation is interrupted, inspect both
outcomes before recovery; never blindly forward every archived message again.

A failed forward of a stored original does not fail the email event (owner
decision, 2026-11-23 17:53 UTC: Gmail forwarding is optional and the copy in
fumi is enough, "forwarding to Gmail is not required, so it is fine if fumi has
it"). The handler returns normally, so Email Routing accepts the message and the
sender does not retry; the log keeps the failure and its
[reason](#forward-failure-reasons). Until 2026-12-11 the receipt kept it too and
[health](archive-health.md#failed-forwards-and-retry-recovery) listed it; since
then a stored original's receipt does not wait for the forward
([v5](#receipts-written-before-the-forward-settles-v5)). This includes
`invalid_target`: a missing or unsafe `FORWARD_TO` no longer makes senders retry
while the configuration is fixed. The handler still throws "Forwarding did not
complete" when the forward failed and either the original or its receipt was not
stored, so the sender's retry is the recovery path and the failure is not left
without a record. Evidence: from 2026-11-22 13:24 UTC one message whose sender
passes DMARC only through SPF under `p=reject` failed every forward (Email
Routing rewrites the envelope sender, so it then fails DMARC at Gmail), and its
sender retried every three hours, adding an archived copy each time.

### Gmail forwarding failure invariant

Policy (owner, 2026-12-31 21:34 UTC): Gmail forwarding is strictly a passive
backup. If Gmail stops accepting mail, Cloudflare-to-Gmail forwarding fails, or
the forwarding destination becomes unreachable, only the Gmail backup copy may
be affected:

- **Never block live processing on forwarding**: once `raw.eml` and its receipt
  are stored in R2, `email()` starts downstream processing (`ReceiptRunner`,
  owner offers, Web Push and `MailProcessing`) without waiting for
  `message.forward()` to settle.
- **Never fail the email event after durable R2 storage**: when both `raw.eml`
  and `receipt.json` are stored, a forwarding failure logs its fixed error code
  and returns normally so Email Routing accepts the message and senders do not
  bounce or loop-retry.
- **Throw only when archival itself failed**: `email()` throws
  `"Forwarding did not complete"` only when forwarding failed and either the
  original or its receipt was not stored in R2, so the sender retries instead
  of silently losing the message.

Future ingress refactors (such as removing unused `archive-only` code in
[#804](https://github.com/risu729/fumi/issues/804)) must preserve this
invariant and keep regression test coverage for stored-original forwarding
failures.

### Forward failure reasons

Status (2026-11-22 07:46 UTC): implemented for
[#138](https://github.com/risu729/fumi/issues/138); live provider error text has
not been observed, so the patterns below are tested only against synthetic
errors.

A `message.forward()` rejection keeps only a fixed code and, when present, the
[RFC 3463](https://www.rfc-editor.org/rfc/rfc3463) enhanced status code. The
error text itself is never stored or logged: it can carry addresses, headers or
provider text. The Workers types promise only a rejected Promise, so
classification is deliberately strict, inspects at most the first 512
characters, and leaves anything else unclassified:

| Error text (synthetic example) | `code` | `smtpStatus` |
| --- | --- | --- |
| `550 5.7.1 ...` or `550-5.7.1 ...` anywhere | `rejected_permanent` | `5.7.1` |
| `421 4.7.0 ...` | `rejected_temporary` | `4.7.0` |
| A `TimeoutError`, or `timeout` / `timed out` with no paired SMTP reply | `timeout` | none |
| Anything else | `forward_failed` | none |

Only a 4xx or 5xx reply code directly followed (after a space or hyphen) by an
enhanced status of the same class classifies as a rejection. Neither part may
sit inside an address, path, hostname or longer number, so `user550@...` and
`GET /550 5.1.1/x` stay unclassified. The classifier ignores everything else
that merely looks like SMTP and records `forward_failed` (review fix, 2026-11-22
14:00 UTC):

- A reply code alone, such as `552 Requested mail action aborted`,
  `404 Not Found` or `500 Internal Server Error`: it is too often an HTTP
  status.
- An enhanced status alone, such as `runtime 4.1.3 failed`,
  `node 5.0.1 crashed`, `http://h/v1/5.0.0/x`, `5.1.1:25 refused` or
  `port 465 5.0.0`: it is too often a version number, path segment or address. A
  `2.x.x` status never counts either.
- A reply code and status of different classes, such as `550 4.1.1`.

So a bare enhanced status is not classified and the receipt stays an unchanged
v1 `forward_failed`. The timeout words count only as a word of their own: inside
an address, URL or hostname, such as `timeout@example.com` or
`timeout.example.com`, they do not, while `connection-timeout` and
`upstream timeout.` do. A paired reply wins over a timeout word:
`421 4.4.2 connection timed out` gives `rejected_temporary` with `4.4.2`. The
destination check keeps its own `invalid_target` code, which also covers the
forwarding-loop guard.

A receipt that holds the outcome (an unstored original, `invalid_target`, and
all mail before v5) keeps the oldest version that can hold it. Success,
`invalid_target` and an unclassified `forward_failed` stay unchanged v1
receipts. A classified failure is a v3 receipt, and a v3 receipt with
`forward_failed` and no `smtpStatus` is invalid because that outcome is always
v1:

```json
{"schemaVersion": 3, "forward": {"status": "failed", "code": "rejected_permanent", "smtpStatus": "5.7.1"}}
```

Its other fields are those of v1. The catalog snapshot copies the same fields. A
Worker version without v3 support reports such a receipt as
`unsupported_receipt`. The reader and the writer ship together (owner decision,
2026-11-22): a rollback to such a version only degrades the rows with v3
receipts, which lose the default reply sender and the routing envelope until a
v3-capable version is deployed again and the reconciler rescans them. Nothing is
lost. Receipts written before this change have no class: their `forward_failed`
and missing `smtpStatus` mean unknown, not a confirmed rejection. The `ingest`
log line adds `forwardCode` and, when present, `smtpStatus` for a failed
forward, plus `receiptForward` for a v5 receipt, and nothing else.

### Receipts written before the forward settles (v5)

Status (2026-12-11): readers accept v5 since
[fumi#391](https://github.com/risu729/fumi/pull/391), deployed before the
handler began writing it, so a rollback never meets a v5 receipt it cannot read.

The owner decided on 2026-12-11 that the Gmail copy is now only a backup and
that whether a forward completed matters little: its outcome may be logged
afterwards (16:33 UTC,
"maybe we need not care about the Gmail forward. Could success or failure be
logged afterwards?"; 16:35 UTC,
"forwarding to Gmail now basically serves only as an archive, to leave a copy of
the mail in Gmail too, so its importance can be lowered. Whether it completed is
not that important"). Waiting for the forward delayed every later step by about
4.5 s (median of 61 live mails, up to 11.9 s). In forwarding mode the handler
starts the forward, stores the original, and as soon as it is stored writes the
receipt and starts processing (the owner offer and the Workflow) without waiting
for Gmail. The email event still waits for the forward, then logs its outcome on
the `ingest` line, which adds `"receiptForward": "not_awaited"`. That receipt is
v5:

```json
{"schemaVersion": 5, "forward": {"status": "skipped", "reason": "not_awaited"}}
```

Its other fields are those of v1, and the catalog stores
`forward_status='skipped'`. `skipped` here does not mean the forward was left
out: the mail was forwarded and the outcome is only in the log.
[Health](archive-health.md) counts these receipts as
`receipt_forward_not_recorded`, apart from `receipt_forward_skipped`. Two cases
still wait for the forward and keep its outcome in a v1 or v3 receipt: an
original that was not stored (the receipt is then the only record, and the retry
rule above needs it) and `invalid_target`, which is decided before any forward
starts. This replaces, for v5 mail, the 2026-11-23 rule above that the receipt
keeps every forward failure; the sender-retry rule itself is unchanged.

The handler accepts at most the Email Routing limit of 25 MiB. It reads bytes
without MIME decoding or text re-encoding, enforces the actual byte count as
well as the declared size, and checks SHA-256 on the R2 write. It stores one
attempt per invocation rather than deduplicating by the untrusted Message-ID
header. Duplicate SMTP deliveries therefore remain distinct evidence. The one
exception is a [Gmail relay](gmail-relay.md#dropping-copies-fumi-already-holds)
of mail fumi already holds, which needs its own `X-Fumi-Ingest-ID` and
Message-ID to match. A later logical message index may link them using
provenance and content hashes.

Objects use `ingest/YYYY-MM-DD/<random-ingest-id>/raw.eml` and `receipt.json`.
The original's private object metadata also preserves the envelope, capture
time, ingest ID, schema version and hash for recovery if the receipt write
fails. The original and receipt are separate R2 writes. A stored original with a
missing receipt is an orphan to reconcile, not proof that forwarding failed. A
receipt with a missing original is an archive gap. R2 outage and invocation
termination can prevent both records. Payload-free logs can identify failed
attempts but cannot reconstruct missing MIME bytes. The standalone mode rejects
unconfirmed raw storage; its live failure behavior must be accepted before
forwarding is retired. The separate [catalog reconciler](archive-catalog.md) can
repair D1 metadata from remaining R2 evidence. The new
[Workflows stage](processing-workflows.md) also indexes immediately and repairs
missing starts; production activation was verified on 2026-11-10. Neither can
restore missing originals, and no alert destination is configured.

Use a private R2 bucket: no r2.dev public access, no public custom domain, and
no HTTP endpoint serving messages. Keep envelope addresses and forwarding
settings out of public source, logs and deployment summaries. Application logs
contain attempt IDs and closed outcome codes only. Platform observability may
include email-event envelope metadata; restrict access to the Cloudflare
account.

## Staged deployment

1. Inventory enabled explicit routes, catch-all rules and verified destinations.
   Save the complete original rules privately, including IDs, matchers,
   priorities, actions and enabled state. Keep specialist Worker routes in
   place.
2. Provision the private R2 bucket. Build and run runtime tests before deploying
   the Worker. Configure the verified Gmail destination as a
   [Worker secret](repository-conventions.md#worker-secrets).
   Do not enable a route before verifying the deployed binding and destination.
3. Create one dedicated test address pointing to fumi. Duplicate rules for an
   existing pattern are not a tee: only the first matching route is used.
4. Send controlled MIME with a unique marker and an attachment. Retrieve the
   stored bytes privately, compare the stored size and SHA-256, and verify
   decoded attachment bytes against the test payload. Inspect the forwarding
   receipt and the destination independently. Do not publish real messages as
   fixtures. Route activation can lag API readback: require the received
   message's fresh `X-Fumi-Ingest-ID` to match the stored receipt. Record the
   propagation window for capture coverage checks; an earlier message may use
   the old route.
5. Move one selected ordinary route only after acceptance. Re-read the route and
   test it again. Keep the other domain and specialist routes unchanged until
   they have their own acceptance evidence.

Sending from the same Gmail account that receives forwarded mail can cause Gmail
to suppress a duplicate. A SENT copy alone is not receipt evidence. Prefer a
different sender account for the final delivery test; otherwise record that
limitation and keep broad cutover pending.

## Rollback and recovery

- Restore the selected rule's original forwarding action from the private
  snapshot. Preserve its other fields, then read it back. Retain stored
  originals and receipts; route rollback does not require deleting evidence or
  the bucket.
- For an archival failure, identify the affected time window using outcome logs,
  receipts and R2 metadata. Record missing originals as unresolved; catalog
  repair cannot recreate them. There is no automatic Gmail recovery in the plan.
- For a forwarding error or unknown outcome, check Cloudflare delivery activity
  and Gmail first. Archive presence does not authorize or prove a second
  delivery.
- For missing receipts, list the original/receipt pairs and inspect stored
  object metadata. Reconstruct only facts supported by evidence; retain unknown
  outcomes.
- Keep all originals by default in this initial slice. Retention/deletion
  policy, lifecycle rules, archive-failure monitoring and alert delivery are
  follow-up work; no automatic expiry is configured.

## Access and repeatable deployments

The first Worker creation needs broader provisioning access. After it exists,
use an account-owned token with **Workers Editor scoped to fumi only** and
account-level **D1 Write** for routine deployment, which applies catalog
migrations ([ADR 0002](adr/0002-continuous-deployment.md)). Binding the existing
bucket does not need direct R2 API access on that token. Route changes and
direct object inspection remain separate operations with their own authorized
access. Store the deployment token in the repository's Actions secret, not
source or logs.

The production deployment in CI runs for every main commit whose checks and
CodeQL pass, applies pending catalog migrations, and skips a commit that is no
longer the main head ([ADR 0002](adr/0002-continuous-deployment.md)). The shared
deploy action, at a tag locked in `actions.lock`, validates that exact build,
runs `cf deploy --no-provision` with it, and verifies the active version at 100
percent traffic. That sets the secrets GitHub holds and keeps the others
([Worker secrets](repository-conventions.md#worker-secrets)), creates declared
Durable Object classes, and synchronizes the configured Cron, Workflows and
queue consumer (ADR 0002, amended 2026-11-23 and 2026-12-23). The hostname
`fumi.takuk.me` is managed in [risu729/infra](https://github.com/risu729/infra).
See [repository conventions](repository-conventions.md) for the comparison with
other repositories.

`mise run deploy:bootstrap` runs the same command by hand for explicit initial
setup or maintenance, without the workflow's checks and readback. The
configuration declares no Email Routing rules, so deployment never changes them.
Deploying code does not certify that Email Routing, Gmail delivery or archival
succeeded; record their acceptance separately.

## Checking Email Routing coverage

The staged test below describes 2026-11-07. A
[later specialist cutover](plugins.md#kogane-implementation-and-adoption-status)
has its own dated acceptance record. Neither record lists today's routes.

To check coverage without changing routing or sending mail, start with
the private Email Routing adoption record kept with the infrastructure
declarations. Its ownership section records the observed configuration.
Keep new snapshots, differences and rollback details private.

1. Enumerate the account's zones and read the Email Routing settings for each.
   Compare enabled and ready status with the declarations.
2. Read all pages of the account and zone rules. Read each enabled zone's
   catch-all separately and match by ID to avoid counting it twice.
3. Compare enabled state, priority, matcher and all actions with the private
   snapshot. Check destination verification separately. An explicit match
   takes precedence over the catch-all.
4. Determine whether the original goes directly to the intended handler. A later
   copy relayed by Gmail cannot answer that question. A configuration readback
   alone cannot prove Gmail delivery, R2 capture or gap-free activation.

### Before an authorized cutover

Refresh the private snapshot and verify the destination and deployed bindings
first. Where Email Routing already handles the domain, changing a forwarding
action requires no MX change. Read the action back, repeat the
[controlled attachment test](#staged-deployment) and record activation delay
and any coverage gap. Require both received Gmail provenance and matching R2
bytes before accepting the cutover.

For a specialist integration verify the [plugin contract](plugins.md) on both
sides. Check the adopted rule version, authenticated handoff, request
correlation and idempotent claim and result. Preserve archival and designate
one Gmail forwarder. Test pending requests, non-matches, retries and ambiguous
results against the [dispatch recovery rules](routing-dispatch.md) so a
timeout cannot silently lose or duplicate an action.

## Staged production acceptance: 2026-11-07

The initial runtime in [PR #7](https://github.com/risu729/fumi/pull/7) was
deployed, then
[deployed through GitHub Actions](https://github.com/risu729/fumi/actions/runs/42345219531)
using the account-owned token scoped to this Worker. The deployed version was
read back at 100 percent traffic. The R2 bucket's public access and the Worker's
`workers.dev` and preview URLs were confirmed disabled.

A dedicated test route and one domain's catch-all route were each verified with
controlled Gmail messages containing Japanese text and a binary attachment.
Separate received Inbox messages contained fresh ingestion IDs matching their
private R2 receipts. Downloaded originals matched the recorded size and SHA-256;
decoded binary attachment bytes matched the test input. Other-domain routes,
including specialist Workers, were read back unchanged. Private route snapshots,
rollback data, raw messages and detailed acceptance evidence are retained
outside the repository.

This test covered only the paths exercised on that date. It did not test
archive-gap reconciliation, alert delivery or concurrent maximum-size messages.
Use the [coverage check](#checking-email-routing-coverage) for a fresh
inventory.

## Primary references

- [Email handler API](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)
- [Routing limits](https://developers.cloudflare.com/email-service/platform/limits/)
- [Local routing tests](https://developers.cloudflare.com/email-service/observability/local-development/routing/)
- [R2 binding and checksum behavior](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
- [Routing patterns](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/)
- [Testing forwarded mail](https://developers.cloudflare.com/email-service/get-started/route-emails/)
- [Worker-scoped roles](https://developers.cloudflare.com/workers/authorization/workers/)
