# ADR 0012: Offer exclusive owners from the email handler

Status: accepted by the owner on 2026-12-11 at 03:33 UTC, when the owner asked
to route V Point one-time-code mail through fumi instead of directly to Kogane
and to fix the offer delay first ("first fix the offer delay, then do the
cutover"). The owner made the cutover decision itself on 2026-12-11 at 03:17 UTC
in the Kogane project. The fast path is implemented; the Email Routing cutover
is not done and needs the owner's separate OK. It changes when owners are
offered, as described in [plugins](../plugins.md#offer-and-claim-protocol) and
the [routing dispatch runtime](../routing-dispatch.md#runtime-and-ownership).
Amended on 2026-12-11 by
[ADR 0014](0014-offer-sign-in-codes-and-links-to-pateat.md): an owner that
exhausts its retries, rejects, stays unknown or is not settled 15 minutes after
receipt is notified as an owner failure instead of holding the mail (owner,
04:38 UTC). Since ADR 0014's amendment of 2026-12-31 such mail goes to the rules
and the classifier instead.
Amended on 2026-12-24 by [ADR 0029](0029-start-live-mail-near-the-catalog.md):
the offer is made by a Durable Object near the catalog, to which the email
handler hands the stored mail, and no longer in the email event's background
work.

Date: 2026-12-11

## Context

- The Email Routing rule for the V Point code address points at a Kogane Worker.
  Kogane reads the code in its own `email()` handler, logs in, then forwards the
  mail to Gmail, which forwards it to fumi (`via: gmail_forwarding`). fumi's
  Kogane owner adoption was offered each such mail of the 30 days before
  2026-12-11 and got `not_applicable` every time, because Kogane had already
  used the code.
- fumi offered an owner only after the MIME Workflow had catalogued and
  extracted the message, on the `MAIL_PROCESSING` Workflow that live mail shares
  with historical imports, with no priority for live mail
  ([processing capacity](../processing-workflows.md#execution-and-repair)). The
  owner measured seven quiet-hour mails (2026-12-03 to 12-10, about 06:15 JST):
  16.1 to 20.6 seconds from fumi's receipt to the offer, after 8 to 11 seconds
  through Gmail.
- Kogane keeps a code request for 60 seconds (`CHALLENGE_TTL_MS` in
  `services/collector-vpoint/src/session.ts`) and accepts an offer attempt that
  expires at most 10 seconds ahead. A Takeout or PST backlog could push the
  Workflow path past 60 seconds; nothing guaranteed it.
- Kogane records `rejected` for good when an offer lacks `subject`, `envelope`
  or `text`, or when another body arrives under the same operation ID. It
  answers `retryable_error` while its code request is in flight or another job
  runs. The Workflow hook retried after 2 and 4 seconds, then waited for the
  five-minute repair.

## Decision

- **Offer at ingress.** Once the email handler has stored the original and its
  receipt, it decodes the original bytes it holds in memory, evaluates the
  adopted CEL match rules over subject, from, to and attachments, and offers a
  matching exclusive owner from `ctx.waitUntil`, without waiting for the MIME
  Workflow. A matching message is catalogued first; then its Workflow is
  requested and runs alongside the offer, as it runs for every message.
- **Same operation.** The offer uses the existing `routing_dispatch_outbox` row,
  operation ID `['fumi-routing-v1', rawKey, 'owner:<pluginId>']`, source job
  lease, attempt expiry stamped before the D1 claim, and claim fences. The first
  payload is frozen: when the Workflow reaches the owner later, it returns the
  recorded outcome or resends the same body, whose text came from the original
  bytes rather than from the extraction. Owners are walked in priority order and
  only a durable `not_applicable` moves on to the next one; ordinary rules, the
  classifier and notifications stay in the Workflow.
- **All granted fields or nothing.** The handler first catalogues the message
  (the same `indexArchiveSource` the Workflow runs), so the `archive_sources`
  row and its `receipt_snapshot` exist, and the offer is fenced on that live row
  holding the SHA-256 of the bytes it decoded. When the text, the envelope or
  the catalog row is not available, it makes no offer and leaves the message to
  the Workflow.
- **Faster owner retries.** A guaranteed no-effect owner answer is retried after
  1, 2 and 4 seconds (offers at 0, 1, 3 and 7 seconds), at ingress and in the
  Workflow hook, instead of 2 and 4 seconds and then the repair cadence. The
  fifth and last offer of the attempt budget is due 60 seconds later and is sent
  by the next Cron pass, past the owner's window, so an owner whose code request
  has expired by then ends with a durable `not_applicable` and ordinary routing.
  An owner that still answers `retryable_error` exhausts the budget and the
  source is held as `dead`, as before; treating an exhausted no-effect owner as
  a decline would be a separate decision. A sent ingress offer is also retried
  before a MIME failure of the same message is notified.
- **The email result never depends on it.** The work runs in `ctx.waitUntil`
  after archival (after delivery too until 2026-12-11; since then it no longer
  waits for the Gmail forward, see
  [v5 receipts](../ingress.md#receipts-written-before-the-forward-settles-v5));
  messages over 256 KiB are not decoded for it; every failure leaves the message
  to the Workflow.
- **Acceptance (owner's proposed criteria).** Receipt to offer within 5 seconds
  when idle, and send to offer within 30 seconds while a historical import is
  running, measured in production and recorded in [plugins](../plugins.md).
- **Cutover is separate.** Pointing the Email Routing rule at fumi needs the
  owner's OK after this ships. Then fumi is the only forwarder to Gmail, the
  rule is changed in place so that pointing it back at Kogane's Worker restores
  the old path, and changes in the Kogane repository (removing its direct
  `email()` path) are Kogane's.

Not confirmed by the owner (agent choices within the decision): the 256 KiB
decode bound, the retry delays above, starting no offer at ingress later than 20
seconds after receipt so that the work fits the event's `waitUntil` lifetime, a
5-second bound on the preparation before the Workflow is requested anyway,
offering relayed copies received from Gmail too, and cataloguing before the
Workflow is requested so the two catalog commits do not race.

## Consequences

- An owner no longer waits for Workflow queueing, catalog registration or MIME
  extraction. A Workflow backlog no longer delays it; D1 and the owner's RPC
  still do.
- The email event's background work now includes at most four RPC calls per
  matching owner (more when several owners match and decline) and the catalog
  commit for matching mail. Non-matching mail costs one R2 read of the dispatch
  configuration and one MIME decode of at most 256 KiB.
- An owner can see a body decoded by a plain parse of the original rather than
  the bounded extraction's text. Both use postal-mime with the same nesting,
  header and part limits.
- A routing job row written at ingress records extraction time 0, so the
  Workflow hook and the full Cron pass select the source again once it is
  extracted.

## Alternatives

- **A separate live-only Workflow or a priority queue.** Kept MIME processing on
  the critical path (seconds of queueing and extraction) and still gave no
  deadline.
- **Keep Kogane's direct route.** Leaves fumi without the code mail and keeps
  two Gmail forwarders.
- **Retry only from Cron.** A five-minute cadence cannot meet a 60-second
  window.
