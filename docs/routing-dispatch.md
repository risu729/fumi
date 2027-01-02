# Durable owner offers and ordinary routing dispatch

Status: private-configured runtime with synthetic local workerd validation.
Absent configuration disables external calls. No real endpoint, account,
credential or policy is provisioned by this change. Production delivery and the
specialist-owner implementation require separate acceptance. Draft MCP Events
callbacks were removed ([#790](https://github.com/risu729/fumi/issues/790);
re-introduction blocked in
[#789](https://github.com/risu729/fumi/issues/789)) and are not this ordinary
action webhook.

A private owner-only RPC adoption and its first durable decline were verified on
2026-11-12 with a controlled incoming message containing no verification code.
The first readback recorded one owner attempt and `not_applicable` receipt, held
fallback without a configured notification destination, and no ordinary action
operation. Repeat-receipt verification is pending. This acceptance does not
establish handled OTP, financial authentication, classification or ordinary
webhook delivery. See
[owner adoption status](plugins.md#kogane-implementation-and-adoption-status).

## Runtime and ownership

The code is in [`src/routing/`](../src/routing), by what each file does
([#764](https://github.com/risu729/fumi/issues/764)):

| File | What it does |
| --- | --- |
| `routing-dispatch.ts` | the passes: the scheduled one and the Workflow hook, which route each source under a lease |
| `routing-dispatch-selection.ts` | which sources a pass routes: those without a current job, and due retries |
| `routing-dispatch-engine.ts` | one source: its prior outcomes, its owners, the rules and the classifier, as one decision |
| `routing-notification.ts` | the transaction that writes the decision, and with `notify` the delivery of its [notification](#notifications) |
| `routing-dispatch-control.ts` | the configuration in force, its activation and the pause, the status, and the lookup of offers without a known outcome |
| `routing-dispatch-ingress.ts` | offers to exclusive owners at receipt, for mail and SMS |
| `routing-dispatch-delivery.ts` | one offer: whether it may be sent, its row, the claim that lets one worker send it, and its answer |
| `routing-dispatch-source.ts` | a mail, a failed mail or an SMS as routing reads it, and the condition that it is still current |
| `routing-dispatch-input.ts` | the granted fields of an offer |
| `routing-dispatch-outbox.ts` | the rows of `routing_dispatch_outbox`: receipts, retries and how a lane ends |
| `routing-dispatch-job.ts` | the rows of `routing_dispatch_jobs`, and the mail state written with them |
| `routing-dispatch-transport.ts` | the bindings, the callbacks and the credentials that reach an owner or the receiver of notifications |
| `routing-dispatch-config.ts` | the configuration read from D1 |

`dispatchRoutingSource(env, rawKey, runtime)` is the immediate post-MIME hook.
The application Workflow calls it after successful extraction; specialist OTP
messages must not wait for the hourly
[sweep of messages](mail-tasks.md#the-sweep-of-messages). This targeted path
evaluates the bounded CEL router against the current source directly. It reads
that one source by its key, so a hook call costs a few D1 rows whatever the
catalog size; a filter of the form `? IS NULL OR e.raw_key=?` could not use the
key and read every extraction for each call. It uses the same durable leases and
outbox as `repairRoutingDispatch(env, runtime)`, the bounded path of that sweep.
Between full passes at the
[scan cadence](processing-workflows.md#scheduled-scan-cadence), which a new
configuration revision also starts, the sweep reads only the `waiting` and
`held` jobs that are due, oldest first. A notification's retry is no turn of its
job: the plugin that notifies makes it ([notifications](#notifications)), so no
source that stays undecided can delay it. On a full pass one of its three slots
stays with the first due retry, so a backlog of past sources cannot hold a live
mail's retry: on 2026-12-12 a backlog of about 1,000 past sources took every
slot for 29 hours, and a mail held as `model_uncertain` on 12-11 was notified
only after it. A guaranteed-no-effect owner answer (`retryable_error`, or
`not_found` from a status query) is retried after 1, 2 and 4 seconds, inside an
OTP owner's sixty-second window. The fifth and last offer of the budget is due
60 seconds later, past the window, and goes out from the next look at the mail.
An owner whose code request has expired by then declines durably and ordinary
routing goes ahead, instead of the budget running out inside the window. An
owner that still answers `retryable_error` to the fifth offer exhausts the
budget, its lane ends `dead`, and the source goes on as after any
[owner failure](#owner-failures). Retries of a live mail that are due later than
the hook waits are made by
[a look at that mail](mail-tasks.md#a-look-at-one-message), which calls the same
hook when one is due. The Cron pass finds what no look was queued for. The hook
waits in place for a retry that is due within four seconds, and for up to four
seconds when another pass holds the source's lease, at most four times. Neither
helper starts a promise of its own; the only background work is the offer at
ingress, below, which runs in the lifetime of the `ReceiptRunner` object. There,
a catalog commit that outlives its 5-second bound is no longer awaited but can
still run until its next deadline check, and none starts after it.

### Owner offers at ingress

Decision ([ADR 0012](adr/0012-offer-exclusive-owners-at-ingress.md), owner,
2026-12-11 03:33 UTC): exclusive owners are offered at receipt, not after the
MIME Workflow. `src/routing/owner-ingress.ts` and `offerOwnerAtIngress`
implement it. Since [ADR 0029](adr/0029-start-live-mail-near-the-catalog.md) the
[head start](processing-workflows.md#head-start) makes the offer, not the email
handler itself.

- **When.** After the original and its receipt are stored and delivery was
  attempted, for live mail and relayed copies from Gmail alike. An original over
  256 KiB is not handed over. Nothing here changes the email event's result.
- **Match.** The object reads the rule configuration, decodes the original bytes
  it was given with postal-mime (nesting 16, headers 64 KiB, 64 parts, as the
  extraction) and evaluates the adopted CEL rules over the same
  [fields](plugins.md#fields) as the Workflow. Without a matching exclusive
  owner it offers nothing. When an exclusive owner names `answersSentMail`, a
  mail from an authenticated domain that names an earlier one is left to the
  Workflow.
- **Catalog first.** The message is catalogued with `indexArchiveSource` (up to
  three tries) before it is offered and before the Workflow is requested, so the
  two catalog commits do not race; the Workflow is requested at the latest 5
  seconds after the commit starts, and then runs alongside the offer. No try
  starts past that bound. Like the extraction, input that does not start with a
  header line is not decoded. The offer then needs the live `archive_sources`
  row (`email_routing`, `notify_events=1`, original present) holding the SHA-256
  of the decoded bytes; its `receipt_snapshot` supplies the trusted envelope.
- **Payload.** `text` is the decoded text part when it fits 16 KiB, or for mail
  without a text part the text of its HTML part, as in
  [HTML-only text](#html-only-text). When an owner's grant needs text or an
  envelope that is not available, neither it nor an owner of a later priority is
  offered at ingress: an incomplete body under the shared operation ID could be
  refused for good. The outbox row records `manifest_key` `ingress-owner-v1` and
  `extraction_updated_at` 0; the source fence for it is the live source with the
  same bytes.
- **Lanes.** Owners are offered in priority order, those of
  [one priority](plugins.md#owners-of-one-priority) at once, under the source's
  job lease (45 seconds, one offer to each per lease), with the attempt expiry
  stamped before the D1 claim; a durable `not_applicable`, `rejected`, or
  guaranteed-no-effect `dead` of them all moves on to the next priority, while
  `uncertain` stops further exclusive offers. The mail waits for each D1 round
  trip, so an offer takes few: the lease with what is read under it, the outbox
  row with its claim, and after the answer the receipt and the job with the
  lease's release. A `retryable_error` is retried when due. No round starts
  later than 20 seconds after receipt. The job row then records the owner lane's
  state (`complete`, or `waiting` with `owner_declined`, `owner_failed`,
  `owner_pending`, `owner_uncertain` or `ingress_held`) and extraction time 0.
- **Afterwards.** The extraction's time never matches 0, so the Workflow hook
  (and a full Cron pass) routes the source again. It returns an owner's recorded
  outcome, and resends a retryable ingress offer with its frozen body against
  the same original bytes. An ingress row that was never claimed is rebuilt from
  the extraction. Rules, the classifier and notifications run only there. When
  the message's MIME processing fails instead, a sent ingress offer that may
  still be retried (`retry` or `revoked`) is retried from its frozen body before
  the failure notification, whatever the current rules and adoptions say: the
  operation already reached the owner. A durable decline or
  [owner failure](#owner-failures) lets the MIME failure notification go; a
  `handled` owner, or one still open within 15 minutes of receipt, stops it as
  in the extracted path. A message with no such ingress row is notified as
  before.
- **Logs.** One `owner_ingress` line for each message an owner rule matched: a
  fixed status (`offered`, `busy`, `inactive`, `not_live`, `no_owner`,
  `input_unavailable`, `late`, or `deferred` when the preparation timed out or
  anything threw), the owner lane result, the offers sent (`sends`), and
  `firstOfferMs` and `elapsedMs` since receipt; no mail content. A mail whose
  processing job another pass has, or could not be recorded, is left to the
  Workflow without an offer or a line.

Live sources (`source_kind=email_routing`, `notify_events=1`, a present
original) enter the path at their MIME outcome: a complete current extraction
with a matching catalog/extraction SHA, or a failed MIME job (see
[failed MIME processing](#failed-mime-processing)). Historical/imported mail
creates no offers or notifications. Per-source leases let an urgent owner
proceed independently of another source's asynchronous classification. At most
three sources, three offers and three status lookups are processed per repair
invocation, except that the owners of one priority are all asked when the first
of them may be; the targeted path reconciles only its own source. Each adapter
call is capped at five seconds, response data at 4 KiB, and injected
asynchronous classification at 45 seconds.

Specialist matches run first, in the order of their priority and
[at once within one](plugins.md#owners-of-one-priority). `handled` stops the
exclusive lane, and closes the mail for the first by ID if several answered it.
`not_applicable`, `rejected`, and guaranteed-no-effect `dead` outcomes continue
to the matching exclusive owners of the next priority and then to ordinary CEL
rules and the classifier. Timed-out or reconciliation-exhausted `uncertain`
outcomes skip subsequent exclusive owners (to avoid double-consuming a
single-use token) and still fall through to ordinary CEL rules and the
classifier ([owner failures](#owner-failures)). Existing `handled` or active
in-flight `sending`/`uncertain` owner operations remain authoritative when a new
manifest stops matching or an adoption is removed.

### Owner failures

Decision (owner, 2026-12-31,
[ADR 0014 amendment](adr/0014-offer-sign-in-codes-and-links-to-pateat.md),
[#807](https://github.com/risu729/fumi/issues/807)): adding an exclusive owner
changes a message's routing outcome only when that owner returns `handled`.
Plugin failures are reported as structured operational errors rather than
forcing synthetic notifications.

- **What fails.** An exclusive owner lane that ends `rejected` or `dead`
  (`retry_exhausted`, `sign_in_expired`, or `input_unavailable` when granted
  text cannot be built), an `uncertain` lane whose status reconciliation is
  exhausted (`reconciliation_exhausted`), a lane that was sent at least once and
  is still open (`sending`, `retry`, `uncertain`, or withdrawn as `revoked`) 15
  minutes after the later of the source's receipt and the lane's first row
  (`owner_settle_timeout`), or an owner whose binding still cannot be called 15
  minutes after receipt (or at once when the receipt time is unknown,
  `owner_unavailable_timeout`). Otherwise a lane that never reached the owner is
  not a failure, and a source first routed long after receipt still gets its
  owner's retries.
- **Routing behavior (fallthrough).**
  - Guaranteed no-effect failures (`rejected`, `dead`,
    `owner_unavailable_timeout`, or a `retry` lane past 15 minutes) continue to
    the next matching exclusive owner, and if none handle the source, fall
    through to ordinary CEL rules and the classifier.
  - Uncertain or previously sent timed-out failures (`reconciliation_exhausted`,
    or `sending`/`uncertain`/`revoked` past 15 minutes) skip subsequent
    exclusive owners (avoiding double-consumption of a single-use OTP or link)
    and fall through to ordinary CEL rules and the classifier.
  - No synthetic `owner_failed` notification is generated, and `owner_failed` is
    no longer reserved. The source receives the exact outcome ordinary CEL
    rules, classifier, cutoff, and Web Push rules would give without the failing
    owner (and a source whose MIME processing failed keeps its
    `extraction_failed` classification).
- **Operational error reporting.** Owner failures emit a structured
  `console.error` entry
  (`{"event":"plugin_error","mode":"exclusive","ingestId":...,"pluginId":...,"failureCode":...,"state":...}`)
  and observer failures emit
  `{"event":"plugin_delivery","mode":"observer",...,"failureCode":...}` (never
  mail content or tokens) for Cloudflare Workers Logs and Workers Issues, while
  `routing_dispatch_outbox` / `plugin_deliveries` keep the failure state for
  `explain_routing`.
- **A notification already sent.** Once a source's ordinary notification has
  been sent at least once, it is the source's one notification: it keeps
  retrying with its own classification while no owner lane is handled, an owner
  adopted afterwards is not offered the source, and an owner lane that ended
  without handling it neither holds it nor alters it. While it waits for a
  retry, a rule set, a classifier policy or a classifier answer that changed
  since decides nothing about it: a new `ignore` or `leave` rule, or another
  category, does not stop or alter it. A webhook body carries nothing read from
  the extraction, so an extraction written again from the same original bytes
  does not stop it either. The [cutoff](#notification-cutoff), an owner that
  handled the source, and a [copy](#copies-of-one-message) that an owner handled
  or that was notified still end it.
- **Afterwards.** The owner rows keep their states, and status reconciliation of
  an unknown row goes on. If it later finds that the owner handled the source
  after the ordinary notification was delivered, both the owner's action and the
  notification stand; a notification not yet delivered is not retried, as for
  any source an owner handled.

### Observers

Decision ([ADR 0031](adr/0031-give-observers-a-copy-of-mail.md), owner,
2026-12-25): a plugin adopted with `mode: "observer"` in its manifest is given a
copy of each new mail it matches, and decides nothing. Since
[#809](https://github.com/risu729/fumi/issues/809) that includes SMS, when its
manifest reads `channel`.
An observer is an external [plugin](plugins.md) of the stage `post-routing`:
`src/plugins/post-routing.ts` reads the owner lanes and the outcome, and keeps
its rows apart from the executor above.

- **When.** In the mail Workflow, beside routing, once the MIME extraction is
  complete (`copy-observers-v1-<n>`). While an exclusive owner may still take
  the mail, the step asks again after the waits of the
  [push](verification-codes.md#push) (3, 5, 10, 15 and 30 seconds), then leaves
  the mail to [a look](mail-tasks.md#a-look-at-one-message). An SMS is given
  once after its routing, and then by a look
  ([its Workflow](processing-workflows.md#sms)).
- **Which mail.** Live mail (`email_routing`, `notify_events=1`) with a complete
  extraction, received less than 24 hours ago and after the observer was
  adopted: the time of the oldest rule set since which it has been enabled
  without a break. Never imported mail, mail whose MIME processing failed, an
  SMS whose line is unknown, or mail an exclusive owner handled. Mail an owner
  declined, rejected or could not be offered is copied; mail whose owner's
  answer was lost for good (`uncertain`, `reconciliation_exhausted`) is not,
  because the owner may have handled it.
- **What is sent.** The body of an owner's offer
  ([input disclosure](#input-disclosure-and-source-integrity)): `kind: "owner"`,
  the fields the manifest's `offerInputFields` name, and an operation ID made
  from the mail's key and the lane `observer:<pluginId>`. `authenticatedDomain`
  is `null` only when the original was read and says so; an original that cannot
  be read is read again later. The binding must have `offer()` and `receipt()`,
  as an owner's, but `receipt()` is never called.
- **Codes and links.** An observer offered `signIn` gets a code or a link only
  after every owner that matches has declined it, and only in the first 15
  minutes. The body leaves D1 15 minutes after the copy was made, at
  [a look at the mail](mail-tasks.md#a-look-at-one-message) (`sign_in_expired`),
  or after the answer to a try under way then. A message without one ends as
  `not_applicable` with `no_sign_in`, unless the observer's match names
  `hasCode` or a field like it ([sign-in offers](#sign-in-offers)).
- **Answers.** `handled`, `not_applicable` and `rejected` end the copy. After
  `retryable_error`, a timeout, a lost connection or an unreadable answer, the
  same body is sent again with the same operation ID as the manifest's
  [`retry`](plugins.md#retries) says, by
  [a look at the mail](mail-tasks.md#a-look-at-one-message).
- **Turned off.** Each try is claimed only while dispatch runs exactly the
  newest rule set and is not paused, so a paused dispatch or a disabled adoption
  sends nothing more. An owner that handles the mail in the meantime ends its
  copy as `owner_handled`, and one that may be handling it holds the copy. A
  copy never tried is made again under a new rule set. Copies of an observer
  that is no longer adopted end as `observer_removed`, and one whose body has a
  field the manifest no longer asks for as `grant_changed`.
- **The sweep** (`repairPluginDeliveries` without a raw key, in the
  [sweep of messages](mail-tasks.md#the-sweep-of-messages)) gives up
  old copies, retries up to five due ones, and at each full
  [scan](processing-workflows.md#scheduled-scan-cadence) copies up to five
  matching mails that have no copy, looking at 20 in full. A mail that cannot be
  read is looked at again in the next pass (`input_deferred` in the log); one
  whose Workflow step failed for another reason waits for the hourly pass.
- **Stored** in D1 [`plugin_deliveries`](plugins.md#deliveries), one row per
  mail and observer: `pending`, `handled`, `not_applicable`, `rejected` or
  `dead`. The body is there only while the row is `pending`. Text that cannot be
  granted ([grants a source cannot supply](#grants-a-source-cannot-supply)) or a
  body over 32 KiB makes a `dead` row with `input_unavailable`.
- **Logs.** One `plugin_delivery` line for each try: ingest ID, plugin ID,
  result, number of tries and milliseconds since receipt. Anything but `handled`
  and `not_applicable` is logged as an error. Nothing is notified.
- **Rolling back.** A Worker from before ADR 0031 refuses a rule set that adopts
  an observer, disabled or not, and routes nothing. Store a rule set without the
  adoption first. One from before
  [#809](https://github.com/risu729/fumi/issues/809) does the same for an
  observer that reads `channel` or is offered `signIn`, and keeps the codes and
  links of a copy not yet sent for up to a day.

### Outcomes

Each source ends in one of four outcomes
([ADR 0017](adr/0017-track-what-is-still-owed-on-each-mail.md) item 7), kept in
`routing_dispatch_jobs.outcome` (migration 0048) beside the job's state:

| Outcome | Job state | Written when |
| --- | --- | --- |
| `notify` | `complete` | a `notify` rule, the classifier or a [failure](#failed-mime-processing) decided it; its [notification](#notifications) is added in the same transaction |
| `leave` | `ignored` | a `leave` rule or fallback, a classifier answer that is not a notification (including low confidence and a classifier `ignore` that no sender note allowed or the [second model](routing-policy.md#second-model-before-closing) did not confirm), the [cutoff](#notification-cutoff), or a [copy](#copies-of-one-message) that already notified (`copy_notified`) |
| `ignore` | `ignored` | an `ignore` rule or fallback, a classifier `ignore` that a matched `authDomain` [sender note](routing-policy.md#sender-notes) allowed (`model_note_<reason>`), a classifier spam answer that `allowSpamIgnore` allowed (`model_spam`), or a [copy](#copies-of-one-message) an owner handled (`copy_handled`) |
| `unknown` | `held` | no decision yet: `unresolved` with no classifier answer, a classifier that gave none, notifications off, a source not readable yet |

A job whose notification left fumi keeps `notify`, with no code: what becomes of
the notification is on its delivery, and changes nothing here. A job an owner
ended (`complete` after `handled`) has no outcome, and neither has one that died
before any decision. Jobs are no longer written `dead`; those from before
migration 0086 are jobs whose notification was given up. Rules and settings take
`notify`, `leave`, `ignore` and `unresolved`. Migration 0084 rewrote the names
from before ADR 0017 in rule sets, classifier answers and jobs, so no reader
knows them any more. Only the notification payload still says
`classification.outcome: "review"`, so a payload built earlier keeps its bytes
on retry.

`routing_dispatch_jobs.spam` (migration 0054,
[ADR 0021](adr/0021-flag-and-close-spam.md) decision 4) flags the decision: 1
when a rule with `spam: true` decided or the classifier answered reason code
`spam` (whatever outcome that gave: `ignore`, `leave`, or `notify` for an urgent
answer), 0 for any other decision, an owner's included, and NULL while the
outcome is `unknown` and for jobs decided before the column. A later pass that
finds the notification already out keeps the flag it was sent with. A Worker
older than the column leaves it as it is.

`leave` and `ignore` look the same to dispatch; they differ in the
[mail state](mail-state.md#routing-closes-mail). An `ignore` rule writes `done`
with actor `rule:<id>`, and an owner that answers `handled` writes `done` with
actor `owner:<pluginId>`, on a [copy](#copies-of-one-message) too, in the same
batch as the job update. Everything else
leaves the state alone: `leave`, `notify`, `unknown`, an `ignore` fallback (no
rule decided it) and the cutoff.

Ordinary `notify` rules may attach a bounded generic `category` identifier and
urgency. The default has no category and is nonurgent. These values are evidence
for the receiver, never a destination, account or bot selection. Other rules
cannot set a category or urgency. Unresolved mail invokes the trusted optional
`resolveFallback(source, decision)` callback.
Mail/model content cannot configure the callback, grant itself authority, or
choose an endpoint or credential.

Existing handled and uncertain outcomes are checked before new owner offers,
including after adoption upgrades. A source whose notification left fumi cannot
be retroactively rerouted to a newly adopted owner. Cron does not repeatedly
query ignored sources. Explicit targeted re-evaluation after a new source
revision or a new configuration revision can reconsider a policy ignore.
Completed and uncertain operations stay protected.

### Copies of one message

A sender, or a forwarding service, may deliver one message to two of the owner's
addresses, usually 1 to 12 seconds apart. Ingress archives every delivery and
routing decides each one, but the message notifies once
([issue 742](https://github.com/risu729/fumi/issues/742), 2027-01-01). Until
then each copy could notify, and a copy whose twin an owner had handled did: on
2026-12-28 Kogane handled one copy of a login notice and declined the other,
because one login explains one notice.

The check (`src/routing/routing-copies.ts`) runs when a mail is about to notify:
after its own owners declined it and a rule or the classifier chose `notify`.
Owners are still offered each copy, and a copy that ends in `leave` or `ignore`
keeps that outcome.

- **What counts as a copy.** Another live mail in the same
  [copy group](copy-grouping.md#groups) by the rule `message_id_dkim` (the same
  Message-ID and From, and a shared DKIM body hash), when Cloudflare's verdict
  authenticates the same From domain for both (`routing_auth_domains`, the
  `authDomain` rule input). A sender can write any Message-ID and body hash, so
  without the second condition a forged mail could stop the notification of the
  message it imitates. Mail without an authenticated sender always notifies. The
  recipient and the time between the copies do not matter: it is the same
  message at another address or hours later.

- **The result of the copy.**

  | Another copy | This mail |
  | --- | --- |
  | An owner answered `handled` | `ignored`, outcome `ignore`, code `copy_handled`; the same owner closes it |
  | Its notification was accepted | `ignored`, outcome `leave`, code `copy_notified`; its [state](mail-state.md) stays as it is |
  | An offer or a notification is being sent | `waiting`, code `copy_pending`; a later pass looks again |
  | One was sent and waits for a retry or a receipt | The same, until 15 minutes after this mail's receipt or until nothing will look it up again; then it notifies |
  | Anything else: held, never sent, declined, refused, given up, left or ignored | It notifies |

  A notification of a [failed extraction](#failed-mime-processing) neither
  counts for another copy nor looks for one: it says nothing about the message.

- **Two copies at once.** A copy can be notified after this mail looked, so the
  statement that adds a notification and the claim of each try check the stored
  identities, senders and offers again. D1 runs one after the other, and the
  second is refused: its source waits and is decided again.

- **Order of work.** The receipt workflow indexes the copy group beside routing,
  so routing writes this mail's identity itself when it is still missing, and
  the [owner offer at ingress](#owner-offers-at-ingress) has it written beside
  the offer. When the identity or the sender cannot be read
  (`routing_copies`, `identity_unavailable` in the log), the mail notifies: a
  second notification is better than none. For the same reason a copy that is
  offered or handled but not indexed yet does not stop this mail.

- **Web Push is apart.** It drops a second copy of the same code or link by its
  [own key](verification-codes.md), and does not look at what an owner did with
  another copy.

## Private configuration

The configuration is the newest rule set in D1
([rule sets in D1](#rule-sets-in-d1)). `compileRuleSet` in
[`src/routing/routing-dispatch-config.ts`](../src/routing/routing-dispatch-config.ts)
checks it and compiles its rules, when it is read and before it is written. It
holds:

- `id`, the revision, and `generation`, positive integers, and `enabled`.
- The rules and the `fallback`, and the owners, each named once as
  `{pluginId, ref, priority, enabled}`
  ([ADR 0015](adr/0015-name-owners-once-and-trust-their-manifests.md)) with its
  pinned manifest: the bytes exactly as the owner's binding returned them. The
  binding authenticates the owner; a manifest carries no origin.
- There is no owner list. fumi derives each enabled owner's adapter from its
  adoption: `{kind: "rpc", serviceRef: ref, timeoutMs: 5000}`, offered the
  fields its pinned manifest requests (`offerInputFields`, else `inputFields`)
  in the manifest's order. A disabled owner gets no adapter.
- `notifyReceivedAfter`: a UTC instant in `toISOString` form, for example
  `"2026-11-29T00:00:00.000Z"`, or null: nothing is notified. See
  [notification cutoff](#notification-cutoff). Where notifications go is not in
  the rule set ([notifications](#notifications)).

The configuration is bounded to 256 KiB, its rules to 128 KiB. A revision is
immutable: a change is a new rule set with a larger revision, so a revision
names one configuration and the stored control row is compared by it alone. The
D1 statement that activates a revision applies only over a lower one, and a
Worker that finds a higher one there is `stale` and sends nothing.
Missing, disabled, invalid or uncredentialed configuration cannot send. Keep
private rule sets, real endpoint details and credentials outside Git.

### Rule sets in D1

[ADR 0020](adr/0020-live-routing-configuration-in-d1.md) moved this
configuration into D1 tables (migration 0044). Implementation status on
2026-12-12: the tables, the readers, the rule tools below and the
[policy tools](routing-policy.md#changing-the-policy-over-mcp) exist, and the R2
objects are no longer read. A one-time MCP tool, `import_routing_configuration`,
copied the live R2 objects into rule set 10 and policy 1 at 07:47 UTC, moving
the dispatch control row to the hash of the rows in the same batch; it was
removed with the R2 readers afterwards.

- `routing_rule_sets` holds one row per revision: `id` is the revision, with
  `created_at`, `created_by`, `operation` (`import`, `propose`, `update`,
  `retire`, `change` for several rules, `rollback`, `settings` or `manifest`),
  `rule_id`, `rolled_back_to`,
  `enabled`, `generation`, `fallback` and `notify_received_after`. The five
  `destination_*` columns are no longer read; each new row still gets the fixed
  receiver there, for a rollback to the Worker that read them, until
  [#902](https://github.com/risu729/fumi/issues/902) drops them. The columns and
  the table of the destination adapters retired in
  [#799](https://github.com/risu729/fumi/issues/799) were dropped by migration
  0082, so a rollback cannot go past
  [#862](https://github.com/risu729/fumi/pull/862).
- `routing_rule_versions` holds the rules (`rule_id`, `priority`, `match`,
  `outcome` (NULL for a push-only rule), `category`, `urgent`, `label`, `push`,
  `spam`, `expires_at` (milliseconds), `added_at`, `changed_at`), and
  `routing_owner_versions` the adopted plugins with the pinned manifest bytes
  (`plugin_id`, `ref`, `priority`, `enabled`, `manifest_json`).
- Each content of a rule or plugin is **one row**, with the first and the last
  set it is part of (`first_rule_set_id`, `last_rule_set_id`, migration 0097,
  [ADR 0020](adr/0020-live-routing-configuration-in-d1.md#amendment-2027-01-02-each-rule-once-per-content)).
  `last_rule_set_id` is NULL while it is part of the newest set. The rules of
  set 50 are the rows with `first_rule_set_id <= 50` and a `last_rule_set_id`
  that is NULL or at least 50.
- The tables check structure only. The decision-relevant values (outcomes,
  fallback, priorities, labels, policy ranges) are
  checked by the same validator as the R2 objects were, whenever they are read,
  so renaming a value later needs no table rebuild. `operation` and the times
  are records only and decide nothing.
- A write adds a set and never changes what an older one holds: it ends the rows
  that it changes or removes at the set before, and inserts the changed and new
  ones. The set with the largest `id` is in force. The insert puts `created_at`
  behind a condition that the largest stored `id` is still the one the writer
  read, so a lost race fails the whole batch on the NOT NULL constraint (or on
  the primary key) and writes nothing.
- Dispatch, owner offers, rule labels and the manifest pass read only D1.
  Without any rule set, nothing is dispatched and the rule tools refuse with
  `configuration_absent`; there is no tool that creates the first set, so a new
  deployment inserts it with SQL. The reader takes rules ordered by `priority`
  then `rule_id` and owners by `priority` then `plugin_id`, the order the router
  evaluates them in.
- **Compiled once.** Compiling 32 rules takes 35 to 50 ms, so each Worker
  isolate keeps the configuration it compiled last
  ([#771](https://github.com/risu729/fumi/issues/771)). Every use still asks D1
  for the newest `id` and `created_at`, one indexed row, and reads and compiles
  only a set it does not hold, so a rule change applies at once. This rests on a
  stored set never changing: a hand-made change inserts a new set, never an
  `UPDATE`, and a migration may rewrite only sets that are no longer in force.
  What is kept is frozen, as every caller shares it. The labels that the screens
  show are one query of their own and compile nothing.
- **The digests.** `digestInput` builds the text whose SHA-256 is the
  configuration's in `routing_dispatch_control`. It keeps the shape of the R2
  object of before 2026-12-12. This Worker compares the ID of the set instead;
  the one before [#806](https://github.com/risu729/fumi/issues/806) ended stops
  as `stale` on another digest for the set in force, so after a rollback it
  must find the one it knows. A test holds known digests. The claim itself
  checks that the control row still has that revision and accepts, and that no
  newer set exists.
  A notification is added, and each of its tries claimed, only under the same
  condition on the newest set. `list_routing_rules` shows any stored set by id
  ([reading rules over MCP](routing-shadow.md#reading-rules-and-their-usage-over-mcp)).
- A Worker version from before migration 0044's readers, deployed again, would
  read the R2 object, which was deleted on 2026-12-12 at 09:00 UTC once D1 was
  checked to hold the same rule set 10 and policy 1: it finds no configuration
  and sends nothing. Nothing is lost, and dispatch resumes once a current
  version is back.

### Changing rules over MCP

Implemented 2026-12-12 ([ADR 0020](adr/0020-live-routing-configuration-in-d1.md)
decision 2, owner's choice at 03:37 UTC). The tools write the live rule set;
each change is a new rule set whose principal and time are kept.

| Tool | Change |
| --- | --- |
| `change_routing_rules` | `add`: rules with `id`, `priority`, `match`, `outcome` (`notify`, `leave`, `ignore` or `unresolved`; left out for a push-only rule), optional `category`, `urgent`, `label`, `push`, `spam` and `expires_at`. `update`: whole rules, each in place of the one with its `id`; an optional field left out is removed, and without an `outcome` the rule is push-only. `remove`: rule IDs |
| `rollback_routing_rules` | Copy the rules and `fallback` of `to_rule_set_id`; owners, cutoff, `enabled` and generation stay |
| `update_routing_settings` | Change `enabled`, `fallback` (one of the rule outcomes) or `notify_received_after` (null turns notifications off); omitted fields stay |

- **Several rules at once.** One `change_routing_rules` call stores all its
  changes as one new rule set, or none of them: a broken rule refuses the whole
  call, and the error has its place (`add.1.match`) and its `rule_id`. Removals
  come first, so an added rule can take a removed one's place among the 128. An
  ID may stand in one of the three lists only, once. The rule set's `operation`
  is `propose`, `update` or `retire` with the `rule_id` for a call about one
  rule, and `change` without one for several. Since 2027-01-02
  ([the tools](agent-mail.md#which-tools-there-are)); before, each rule was a
  call and a rule set of its own.
- **Input and conflict check.** Every tool takes `expected_rule_set_id`, the
  newest id the caller read (`list_routing_rules` `rule_set.id` without
  `rule_set_id`; `rule_sets` lists the newest 20). A different newest id fails
  with `configuration_conflict` and writes nothing; the new set is inserted as
  id `expected + 1` behind the newest-id condition and the primary key, so of
  two concurrent changes exactly one commits, including against the manifest
  pass.
- **Validation.** The whole next set is built from the newest rows plus the
  change and checked with the dispatch loader (at most 128 rules, the bounded
  CEL subset over the [field catalog](plugins.md#fields) and
  [`receivedAt`](#matching-the-time-of-day), labels as below). Errors are
  `{"error": {"code", "path"}}` with an input key path such as `add.0.match`,
  never a value; for a key the caller added, the path stops at the parent.
- **Taking effect.** After the insert the tool runs the observation step of a
  dispatch pass (`dispatch` in the result): it moves dispatch to the new set at
  once (`active`), also while a row is `sending`, which keeps its operation ID
  ([handoff](#handoff-revocation-and-recovery)). It never
  calls the activation route, so an operator's drain stays
  (`paused`); a set with `enabled: false` closes acceptance (`disabled`), fenced
  so that a pass holding an older disabled set cannot close a newer enabled one.
  The rules are stored in evaluation order (priority, then ID), and
  `configuration_sha256` in the result is the router's hash that
  `list_routing_rules` shows. Moving `notify_received_after` earlier lets mail
  that is still `held` or `waiting` be notified when it is routed again. Mail
  already decided is not routed again
  ([decided mail under a new revision](#decided-mail-under-a-new-revision)).
- **While a row is `uncertain`** every change works as usual and none waits for
  that row's receipt. Until 2027-01-01 every change was refused with
  `dispatch_uncertain` ([#785](https://github.com/risu729/fumi/issues/785)).
- **Not yet.** A rollback does not route again the mail ignored in between.
- **Authorization** is `mail:routing`, as for the read tools and the HTTP admin
  routes; the tools are hidden from and refused for any other principal. Until
  2027-01-02 they also needed `mail:routing:write`
  ([#789](https://github.com/risu729/fumi/issues/789)). The descriptions ask for
  the owner's explicit instruction and the tools are annotated destructive. A
  change takes effect at once, so an injected instruction read in the same
  session could hide alerts. Every change is recorded and one call rolls it
  back; no client has the write tools turned off
  ([ADR 0020](adr/0020-live-routing-configuration-in-d1.md#amendment-2027-01-02-no-limits-in-the-mcp-portal)).
- **Labels.** A rule's optional `label` is its readable name shown in the web
  client in place of the ID ([web client: outcome](web-client.md#outcome);
  owner, 2026-12-11 16:15 UTC): 1 to 80 UTF-16 code units, no control, direction
  or invisible characters, no space at either end. It is shown to `mail:read`
  principals, so it never holds an address or a match term.
- **Push.** A rule's optional `push: true` sends new mail the rule decides to
  the owner's devices by Web Push, with any outcome, `ignore` and `unresolved`
  included (ADR 0017 item 16; owner, 2026-12-11 17:18 UTC, for example one
  personal sender's mail without waking the bot). It is read by the push step,
  not by dispatch, so it changes no outcome and no notification
  ([verification codes: push](verification-codes.md#push)). An unset `push` is
  stored as NULL and left out of the rule, so rules without it keep their
  configuration hash; `push: false` is stored the same way. Once a rule has
  `push: true`, a Worker older than this field reads that rule set with another
  hash (dispatch reports `stale`) and drops `push` from any rule set it writes:
  roll the Worker back no further than this change while such a rule exists, or
  remove `push` first.
- **Spam.** A rule's optional `spam: true` marks the mail it decides as spam
  ([ADR 0021](adr/0021-flag-and-close-spam.md) decisions 2 and 4): the job's
  `spam` flag (see [Outcomes](#outcomes)), shown as `read_messages`
  `routing_outcome.spam` and searched with `is:spam`. Only an `ignore` rule may
  set it (`rule_category_not_allowed`, path `add.0.spam`), so it closes the mail
  as any `ignore` rule does. An unset or false `spam` is stored as NULL and left
  out of the rule, so other rules keep their configuration hash; a Worker older
  than migration 0054 drops it from any rule set it writes and reads that set
  with another hash, so remove `spam` before rolling back past it.
- **Expiry.** A rule's optional `expires_at` (a UTC instant in `toISOString`
  form, such as `2027-02-01T00:00:00.000Z`;
  [fumi#500](https://github.com/risu729/fumi/issues/500), asked for by the owner
  on 2026-12-19 at 06:25 UTC for campaign and other temporary rules) limits it
  to mail received before that instant. Mail received at or after it, or whose
  receive time is unknown, is routed as if the rule were not there: the next
  matching rule or the fallback decides, and an expired push-only rule pushes
  nothing. The receive time is the source's `received_at` (fumi's receipt of the
  mail or SMS), so a decision does not depend on when a pass runs, and no
  cleanup job is needed for it. An expired rule stays in the set until it is
  removed: `list_routing_rules` shows `expires_at` and `expired` (whether it has
  passed now), it still counts toward the 128 rules, and a rollback can bring
  one back. A new expiry must be later than the change (`rule_expiry_past`, path
  `add.0.expires_at`); an update may keep a rule's existing expiry, passed or
  not. `routing_rule_usage` evaluates each mail by its own receive time, and
  `explain_routing` `expiring_rules` lists the expiring rules of the rule set
  the mail was decided under, each with `applied` (received before its expiry).
  A Worker older than migration 0060 reads an expiring rule as one that never
  expires, with another configuration hash (dispatch reports `stale`), and drops
  every expiry from any rule set it writes: retire or update such rules before
  rolling back past it. No notification before an expiry is sent (the issue
  makes it optional); the details above are the agent's, not confirmed by the
  owner one by one.
- **Push-only rules.** A rule without `outcome` and with `push: true` decides
  nothing: the first matching rule with an outcome decides, or the fallback. It
  pushes the new mail it matches unless `ignore` decided it, from a rule without
  `push` or the fallback (owner, 2026-12-12 11:20 UTC; ADR 0017 item 15 as
  amended). For a push-only rule `hasCode` is an unexpired verification code
  that the mail list shows, and `hasSignInLink` and `signInLinkHost` the sign-in
  link that it shows ([verification codes: push](verification-codes.md#push)).
  Until [#809](https://github.com/risu729/fumi/issues/809) only a push-only rule
  could read them. A push-only rule is never evaluated for an SMS. Without
  `push: true`, a rule without an outcome is refused (`rule_outcome_required`),
  and so is one with `category` or `urgent` (`rule_category_not_allowed`).
  `list_routing_rules` shows its `outcome` as null, and `routing_rule_usage`
  lists it with 0 matches, since it never decides a mail, and leaves it out of
  `unmatched_rule_ids`. A Worker older than migration 0050 refuses a rule set
  that holds one: roll back no further while one is stored.

| Code | Meaning |
| --- | --- |
| `invalid_arguments` | The input does not match the tool schema, or `notify_received_after` is not a real date |
| `rule_match_invalid`, `rule_category_not_allowed` | The expression is outside the CEL subset or names an unknown field; `category` or `urgent` on a rule that is not `notify`, or `spam` on one that is not `ignore` |
| `rule_outcome_required` | A rule without `outcome` that does not set `push: true` |
| `rule_expiry_past` | A new `expires_at` that is not later than the change |
| `rule_id_exists`, `rule_not_found`, `rule_unchanged`, `rule_limit_exceeded` | Duplicate ID, unknown ID, an update with no effect, 128 rules already |
| `rule_set_not_found`, `configuration_unchanged` | Unknown `to_rule_set_id`; a rollback or settings change with no effect |
| `configuration_too_large`, `configuration_invalid` | The new set exceeds a byte bound or fails the loader |
| `configuration_absent`, `configuration_unavailable` | No rule set in D1 yet (before the import), or D1 unreachable |
| `configuration_conflict` | `expected_rule_set_id` is not the newest, or another write won the race |

A rollback keeps each rule's times when it equals the live one, and marks a rule
it changes as changed now (and one it brings back as added now).

A committed change logs `event: "routing_rule_set_change"`, `operation`,
`principal_id`, `rule_set_id`, `previous_rule_set_id` and `dispatch`; rule IDs,
expressions and addresses are never logged. When the insert fails, the tool
reads the set at the ID it tried to write. If that set is its own, with the same
author, time, operation and content (the error came after the commit), it
carries on. Otherwise it reports `configuration_conflict` (another change took
that ID or is newest) or `configuration_unavailable`, after which
`list_routing_rules` shows whether the change committed.

### Keeping Web Push when triage ignores mail

Suppose a priority 1 push-only rule matches `hasCode` and a priority 10 rule
ignores mail matching `subject == "Example login code"`. The push-only rule
appears first but never decides the outcome. The priority 10 rule marks the
mail done. Its `push` setting determines whether to request Web Push.

| Priority 10 rule | `suppresses_push_only_rules` | Same subject with a code | Same subject without a code |
| --- | --- | --- | --- |
| `ignore`, `push` omitted or false | true | Priority 1 request suppressed | No request |
| `ignore`, `push: true` | false | Request a push | Request a push |

Keep `push: true` in each update of that rule to keep
Web Push. The rule asks for its own push even without a push-only match.

`list_routing_rules` shows `suppresses_push_only_rules` on every rule.
`change_routing_rules` returns the IDs of the added and updated rules for which
it is true. It is true only for an `ignore` rule without `push: true`, and
applies only when that rule decides the mail. An `ignore` fallback also
suppresses push-only matches (`fallback_suppresses_push_only_rules` in the
list). Both fields are read-only.
[Owner handling and device delivery](verification-codes.md#push) still apply.

### Matching the time of day

Implemented 2027-01-01 (owner, 09:45 UTC, on rules that could not see the time:
"It is odd that this can't be done, so have fumi fix it"). A rule's `match` may
read `receivedAt`, when fumi received the mail or SMS, as a 24-hour `HH:MM` in a
named time zone. This matches mail received from 01:54:00 to 01:59:59 in Japan:

```text
receivedAt.timeIn("Asia/Tokyo") >= "01:54" && receivedAt.timeIn("Asia/Tokyo") < "02:00"
```

A range over midnight takes `||`, because each comparison is within one day:

```text
receivedAt.timeIn("Asia/Tokyo") >= "23:50" || receivedAt.timeIn("Asia/Tokyo") < "00:10"
```

- The time is fumi's own `received_at`, as for an expiry, never the `Date`
  header (the sender writes it) or a time in the body. A mail arrives after the
  event it reports, so leave room at the end of the range: the first real mail
  this was made for named a change at 16:55:11 UTC and arrived at 16:55:23.
- The time alone says nothing about the sender. A rule should also name one,
  preferably by `authDomain`.
- The zone is always written, as `UTC` or an IANA `Area/City` name, and daylight
  saving time is followed. An abbreviation (`JST`), an offset (`+09:00`), an
  unknown zone or a time not written as `HH:MM` is `rule_match_invalid`.
- A rule that names `receivedAt` does not apply to mail whose receive time is
  unknown, whatever the rest of its expression says.
- Owner and observer manifests cannot read it. The day of the week and the date
  are not offered.
- A Worker older than this input refuses a rule set that names it and routes
  nothing: retire or update such rules before rolling back past it.

The details are the agent's, not confirmed by the owner one by one.

### Owner manifest updates

fumi pins an owner's new manifest by itself
([ADR 0015](adr/0015-name-owners-once-and-trust-their-manifests.md), amendment
2027-01-02). The hourly cron calls `manifest()` on the binding of every enabled
adoption (the `ROUTING_OWNER_RPC_<i>` its `ref` names) under the five-second
deadline, with the same checks as the `owner-manifest` control below. For each
owner it records one outcome:

| Outcome | Meaning |
| --- | --- |
| `unchanged` | The bytes equal the pinned copy |
| `unreadable` | No binding, an error, a timeout, or bytes that fail the manifest checks or their SHA-256; the pinned copy stays |
| `refused_plugin_id`, `refused_mode` | Another `pluginId`, or another `mode` than the pinned copy |
| `refused_invalid` | The rule set with only this owner's manifest replaced would fail the configuration loader, for example a manifest that reads `channel` without being offered it; or, for every owner with new bytes, the rule set with all of them would |
| `waiting` | New bytes, not written for the reason in `hold` below |
| `pinned` | Written in the next revision |

New bytes are pinned the first time they are read, whatever their `version`: an
owner that is rolled back gets its older manifest pinned again, and one whose
gradual deployment serves two manifests in turn can have them pinned in turn
until the deployment ends. A refused publication is never pinned, and is logged
as an error on every pass.

New bytes are written only while dispatch is active on the stored rule set: the
control row has the stored revision, accepts, and is not paused. Otherwise the
pass reports `held` with `not_active`, and a later pass writes. Offers in flight
or without a known outcome do not hold an update. Once such an offer is known to
have had no effect, it is sent again with the body that it was first sent with,
while the new manifest still matches the source and asks for every field in that
body; the retries that the ingress pass makes within seconds stop at the new
revision, and a later pass makes them. The write takes the stored rule set,
raises its `id` by one, replaces only these owners' manifests, checks the result
as any rule set, and inserts it in D1 (operation `manifest`, by `fumi`); a lost
race reports `held` with `conflict` and the next pass reads again. The pass
never activates: the [sweep of messages](mail-tasks.md#the-sweep-of-messages)
that it queues takes up the new revision as for any revision, and a revision
taken up during an operator's drain stays paused and sends nothing.

The pass logs `event: "owner_manifest_repin"` with `status` (`disabled`,
`invalid_config`, `checked`, `held`, `pinned`), `hold` and each owner's
`pluginId` and outcome; nothing from the manifest.
`POST /api/admin/routing/repin` (`mail:routing`, no query or body) runs the same
pass at once and returns the same object.

An administrator who changes the configuration by hand inserts the next rule set
with SQL in one batch, behind the same condition on the newest `id`: first the
row of `routing_rule_sets`. Then, for each rule or plugin that changes or goes
away, the `id` of the set before goes into `last_rule_set_id` of its one row
where that is NULL. Last comes a row that starts with the new set for each one
that changes or is new. What stays needs nothing. The next mail or the hourly
sweep takes the set up. Never change the content of a stored row: an isolate
that compiled it keeps the old rules, and another one runs the new ones.

A job row keeps the outcome of its source in `state` and `failure_code`. The ID
of the static rule that decided the ordinary routing (a `notify`, `leave` or
`ignore` rule, not the configuration's default and not the classifier) is kept
too (migration 0035): with the notification's facts (`result_json`) when the
rule sends one, and on the job's row in `rule_id` when the rule ends the routing
without one. Every other write of a
job's outcome clears the job's `rule_id`. The web client's list reads these
([web client: outcome](web-client.md#outcome)).

Without `notifyReceivedAfter`, notifications are off. Adopted owners still
receive only their granted inputs, and an owner claim remains exclusive;
declined or unmatched mail is durably held with `notification_not_configured`.
No classifier or notification webhook is called. Activation and status
responses expose the `mode`: `owner_only`, `notifying`, or `unobserved` before a
control row exists. This is configuration evidence, not proof of delivery or
owner readiness.

Turning notifications on or off is a new revision as any other. Prior
accepted/handled and uncertain operations retain their original identities, and
a handled source is never re-offered. Existing archive and Gmail-forwarding
lanes are unchanged. Deploying this support does not create a Service Binding,
pin/adopt an owner manifest, activate private policy or perform a real
OTP/provider operation; each remains a separate operator step.

An owner's adapter is always the derived `{kind: "rpc", serviceRef, timeoutMs}`.
The receiver of notifications is always the relay tayori, over its own Service
Binding ([notifications](#notifications)). Other adapters for it (`rpc`,
`https`, `service`) and their `offerFields` were retired in
[#799](https://github.com/risu729/fumi/issues/799); a host outside Cloudflare
receives notifications through tayori, and one that should be an owner sits
behind a small bridge Worker with the RPC entrypoint. Bound RPC services use
trusted capability mappings, never mail-selected bindings. A reference resolves
only to an entry that the capability mapping defines itself. Any other name,
including an inherited object member such as `constructor`, is unmapped, like a
missing reference: an owner's offer is held before an outbox row exists. No
optional service is declared required by deployment.

RPC owners are named in the repository variable `FUMI_ROUTING_RPC_OWNERS`
([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md)), a JSON list
of at most 16 entries such as
`[{"ref":"kogane","worker":"<worker>","entrypoint":"FumiOffer"},{"ref":"pateat","worker":"pateat-api","entrypoint":"FumiOffer"}]`.
Its value is set in risu729/infra, as
[GitHub Actions variables](repository-conventions.md#github-actions-variables)
says. A `ref` is a unique lowercase identifier of at most 32 characters,
`worker` a lowercase Worker identifier of at most 63 characters, and
`entrypoint` an export identifier of at most 128 characters. Absent or empty
adds nothing; anything malformed fails the build. The owner at index `i` is
bound as `ROUTING_OWNER_RPC_<i>`, and the text binding `ROUTING_RPC_OWNERS`
lists `{ref, identity}` in binding-index order, with the identity
`JSON.stringify([worker, entrypoint])`. An adoption's `ref` picks the binding;
neither mail nor an owner manifest does. Malformed runtime metadata exposes no
owner, so an adoption that uses one is held. Add an owner only after its Worker
deploys the entrypoint: a missing entrypoint is not a quiet hold but an unknown
result.

An owner keeps its credential fingerprint when its adoption moves to another
`ref` of the same Worker and entrypoint in a new activated revision: an
unfinished row keeps its operation and is retried through the new binding. With
a different identity, a row that was already offered is held as changed
credentials, and one that was never sent is rebuilt. Keep the old entry until no
unfinished outbox row uses it. Kogane's V Point owner moved this way on
2027-01-01, from `default`, the single owner that `FUMI_ROUTING_RPC_WORKER` and
`FUMI_ROUTING_RPC_ENTRYPOINT` once bound as `ROUTING_DISPATCH_RPC`, to
`kogane-vpoint` (rule set 90). A rule set older than 90 names `default`, which
no longer exists.

Before owner activation, verify the target deployment and named entrypoint, read
its manifest through the binding (below) and pin those exact bytes in a reviewed
revision with the owner's `{pluginId, ref, priority, enabled}`. The
native artifact test can bind a synthetic local named export to prove opt-in
serialization/RPC wiring; it does not exercise a production owner.

RPC binding identities are fingerprinted privately without persisting their
values, and an owner's is frozen with its outbox operation. A
changed RPC identity under the same reference cannot query an old operation's
status or reoffer it (`credentials_changed`). Keep separate immutable references
for old/new endpoints until all old uncertainty is resolved; do not repurpose an
active reference. Replacing one requires an explicit new revision and
generation.
Private RPC binding targets are opaque capabilities and must retain their
operator-verified identity per reference; replacing their endpoint/owner
identity requires the same deliberate generation handoff.

## Notifications

A notification is one delivery of the built-in [plugin](plugins.md)
`tayori-webhook` (`src/plugins/tayori-webhook.ts`,
[ADR 0032](adr/0032-give-side-effects-one-plugin-registry.md)), for a mail and
an SMS alike. Routing decides that a source is notified and adds the delivery to
`plugin_deliveries`; from then on the two are apart, and no answer of the
receiver changes the outcome or the mail's state.

- **With the decision.** `recordDecision`
  (`src/routing/routing-notification.ts`) writes the job and adds the delivery
  in one D1 transaction, while the turn still holds the source as it read it,
  the rule set is the newest, no owner handled the source and no
  [copy](#copies-of-one-message) was or may be notified. Otherwise the job waits
  (`notification_pending`) and the next pass decides again. The same turn then
  makes the first try.
- **Before the first try** the delivery belongs to its decision: a source that
  is decided again loses it, and gets a new one if it is still notified. Once
  tried, it is the source's one notification ([owner
  failures](#owner-failures)).
- **Each try** is claimed while dispatch accepts and is not paused, the worker
  holds the newest rule set, the original is still the one it was made from and
  not before the [cutoff](#notification-cutoff), and no owner or copy settled
  the message. What ends it for good is recorded as `not_applicable` with its
  code: `owner_handled`, `received_before_cutoff`, `copy_handled` or
  `copy_notified`, after which its source is decided again, or `source_changed`,
  which leaves nothing to decide.
- **Retry.** Any answer but `true`, a timeout, a failed call or an interrupted
  try repeats the same call with the same ID and body, after 1, 4,
  16 and then 60 minutes, by
  [a look at the message](mail-tasks.md#a-look-at-one-message). The scheduled
  pass sends up to five that are due each time, whatever routing has to do.
  After five tries the delivery ends `dead` with `retry_exhausted`. It does not
  grow too old: one that waits while dispatch is paused is sent afterwards. The
  receiver must deduplicate by the ID for at least 24 hours.
- **Acceptance.** `true` records `handled`: tayori forwarded the notification
  to its active target, now or at an earlier call with the same ID. It does not
  establish reading or durable downstream processing.
- **Logs.** One `plugin_delivery` line for each try ([plugins:
  deliveries](plugins.md#deliveries)).
- **Receiver.** The method `notify(webhookId, body)` of the entrypoint
  `FumiNotification` of the Worker tayori, which `cloudflare.config.ts` binds as
  `TAYORI`, with 5 seconds for an answer. `webhookId` is the stable
  `operationId`, and `body` the exact frozen body. It is part of the code, so
  another receiver is a pull request. tayori's contract is in its
  [design](https://github.com/risu729/tayori/blob/main/docs/design.md),
  "Notifications over a Service Binding".
- **No signature.** Only a Worker of the same Cloudflare account can bind the
  entrypoint, and it answers with no secret, so the call carries neither a
  signature nor a token
  ([ADR 0003](adr/0003-signed-notification-webhooks.md), amendment of
  2027-01-02).
- **Waiting.** Without the binding nothing is sent and no try is used up: the
  delivery waits. It waits in the same way while notifications are off, and is
  sent once they are on again, unless the cutoff then excludes it.
- **Body.** It carries `messageId` (`mail_<ingestId>`, or `sms_<uuid>` for an
  [SMS](#sms), the IDs that `read_messages` takes), the source identity and the
  classification, with `input: {}`. The receiver reads mail through fumi's MCP
  tools.

Until migration 0086 (2027-01) a notification was the `routing_dispatch_outbox`
row with the lane `action`, and its receiver was the `destination` of the rule
set, which the decisions below name. Migration 0087 deleted those rows
([#806](https://github.com/risu729/fumi/issues/806)). An attempted one was bound
to its destination generation, and ended `destination_changed` under a newer
one.

Decision (owner, 2026-11-12 22:50 UTC): the receiver for Grok Bot notifications
is a webhook proxy that the Grok Bot side builds and operates. The proxy, not
fumi, chooses the active Grok Bot account (A or B) and holds the per-account
webhook URLs and secrets. Fumi configures the proxy as its single generic
`webhook` destination and has no account selection, account-switch API or
per-account targets. This replaces the earlier note that Techo owns the account
choice: Techo is a notes repository without a runtime. An A/B switch inside the
proxy does not touch fumi configuration.

Amended (owner, 2026-11-20 17:13 UTC): the proxy is a Worker built by this
project's agents, because the Grok Bot side has no runtime. The retrying
notification above implements
[ADR 0003](adr/0003-signed-notification-webhooks.md).

Decision (owner, 2026-11-21 17:18 UTC to 2026-11-22 14:23 UTC): the receiver is
a generic webhook relay. It is a Worker in its own repository,
[risu729/tayori](https://github.com/risu729/tayori), built by this project's
agents.

- **Sources and routes.** A source POSTs to `/in/<source>` with Standard
  Webhooks signing; fumi did so until 2027-01-02. Its route lists targets, for
  example `fumi → [grok-a, grok-b]`, and sends to one active target. The route
  shape allows a "send to all" mode later, but that is not built until a second
  real destination exists.
- **Active target.** The relay never reads git. While a Grok account holds the
  lease, its scheduled runs call the relay's MCP tool `set_active` with that
  account's lease time. The relay refuses an older lease time. A daily agent
  check compares the result with techo's `state/active`.
- **Grok trigger.** A routine's webhook trigger is
  `https://api2.cursor.sh/automations/webhook/<id>`. The relay calls it with
  `Authorization: Bearer <crsr_ key>`; Grok does not verify Standard Webhooks
  (gate, 2026-11-22 14:22 UTC). The bot can create the trigger but cannot read
  its URL or key, so the owner copies them from the routine panel into the
  relay's Worker secrets. Neither value is kept in a repository.
- **Routine input.** The routine reads only `kind` and `messageId` from the body
  and reads the mail through `fumi_read_messages`.
- **Deduplication.** The relay deduplicates on (`source`, webhook ID) for 7
  days. When Grok does not answer in time, fumi's next attempt resends, which
  may cause a duplicate run. The routine checks existing drafts and replies for
  the `messageId` before acting.
- **No fallback.** The relay never falls back to the inactive account.

Amended (owner, 2026-12-24 14:44 UTC, "are fumi's notifications going to Muse
now? If not, make them"): the active target for `fumi` is Muse since 2026-12-24
15:36 UTC. The Grok accounts stay in the route as inactive targets, so
`set_active` can switch back, and Grok's scheduled runs no longer call
`set_active` for `fumi`. fumi's destination, body and signing did not change.
The relay sends Muse a fixed sentence with the `messageId`, not the body; see
tayori's
[Muse document](https://github.com/risu729/tayori/blob/main/docs/muse.md#fumi-notifications).

Transport: from 2026-12-25 the signed webhook went through the Service Binding
`TAYORI`. Since 2027-01-02
([#814](https://github.com/risu729/fumi/issues/814)) fumi calls a method over
that binding and signs nothing; the body, the ID and tayori's deduplication are
the same.

## Decided mail under a new revision

Decision (owner, 2026-12-12 04:02 UTC, on a decision card): after a rule change,
mail that already has a decided outcome is not routed again. A job that is
`ignored`, `complete` or `dead` keeps its outcome, its `revision` and its
`rule_id`. A new revision routes new sources and jobs that are still `waiting`
or `held`; a changed original or a new extraction routes a source again, as
before. The owner chose this so that rule changes, which are to be made often
over MCP, neither restart a re-route of every past source nor notify mail that a
rule ignored days earlier once that rule turns to `review` (the reason the card
gave). Before this, every revision routed every job again, three per five-minute
pass: on 2026-12-12 03:45 UTC, with revision 9 active since 02:06 UTC, about
2,350 jobs still sat at revisions 2 to 8.

- **Owners.** A newly adopted owner, or one whose manifest now matches more
  mail, is offered new and undecided mail only, not past mail
  ([ADR 0015](adr/0015-name-owners-once-and-trust-their-manifests.md), amendment
  of 2026-12-12).
- **Routing one message again** stays the admin retry
  (`POST /api/admin/routing/retry/<mail_id>`) or a targeted hook: either
  re-checks an `ignored` job under the active revision. A `complete` or `dead`
  job is not routed again, by either.
- **The cutoff** need not move with each revision; see
  [notification cutoff](#notification-cutoff).

## Notification cutoff

Decision (owner, 2026-11-28 16:54 UTC): mail received before a set time is never
notified. Before this, a destination configured after a period of
`destination: null` re-routed every held source: on 2026-11-28 production held
1,388 sources with `notification_not_configured` (received from 2026-11-11 12:30
UTC), which three sources per five-minute pass would have notified over about 38
hours, with a classifier call for each unresolved one.

- **Rule.** After the owner lanes and the rules, and before classification, a
  source whose `archive_sources.received_at` is earlier than
  `notifyReceivedAfter` ends in the terminal job state `ignored` with
  `failure_code: "received_before_cutoff"` and outcome `leave`, unless an
  `ignore` rule decided it: that rule's decision stands (ADR 0017 item 17, since
  2026-12-12; before, the cutoff came before every rule). A `notify` rule's mail
  before the cutoff is left too, and so is one that would otherwise be held for
  a reason only a rule or a notification waits out: an `authDomain` that cannot
  be read, or invalid metadata after reading it. A source received exactly at
  the cutoff or later is routed as before. A source without `received_at` cannot
  be shown to be newer and is ignored too; on 2026-11-28 no live source lacked
  one.
- **What stays.** Owner offers (such as the OTP owner) run before the check and
  are unchanged. An accepted notification keeps its outcome. One that waits for
  a try, tried before or not, is withdrawn with the same code when the try is
  due, and the next pass decides its source under the cutoff, or by an `ignore`
  rule.
- **No classifier call** is made for an ignored source. Cron does not
  select `ignored` jobs again; a targeted hook or admin retry re-checks one and
  ignores it again.
- **Changing it.** The cutoff is part of the rule set, so changing it needs a
  new revision. A revision does not route decided jobs again
  ([decided mail under a new revision](#decided-mail-under-a-new-revision)), so
  moving the cutoff earlier notifies nothing that was already ignored as
  `received_before_cutoff`; only a targeted retry would. Until 2026-12-12 a
  revision re-evaluated every job, `ignored` ones included, and moving the
  cutoff earlier notified the mail it uncovered.
- **Turning notifications on.** Without a cutoff they are off. Set it to the
  time they are turned on, so only mail received from then on is notified.

## Production notification policy

Decision (owner, 2026-12-10 05:24 UTC): fumi wakes the Grok Bot through tayori
right away only for mail that cannot wait for Grok's 1.5-hour inbox sweep.
Deterministic rules pick the clear urgent cases, and a small Claude model judges
the rest (proposal derived from the urgency rules in techo `ref/inbox-rules.md`,
chosen over "rules only" and "notify everything").

- **Live since 2026-12-10 05:31 UTC (revision 3, generation 2).** Destination
  `tayori` (webhook `https://tayori.takuk.me/in/fumi`, auth ref `tayori-fumi`, 5
  s timeout), `notifyReceivedAfter` 2026-12-10T05:27:34.419Z. Fourteen private
  rules: Kogane's scheduled logins and Google alert copies are ignored;
  unrequested codes to public addresses, security alerts, payment failures,
  schedule changes and booking cancellations are `review` with `urgent: true`.
  The fallback was `ignore` until revision 4. The rule text stays in the private
  configuration.
- **Sample.** On the 15 days of live mail before activation (1,070 messages),
  the rules would have notified 52 (about 3.5 a day).
- **First delivery.** A sign-on notice received 2026-12-10 05:34:03 UTC matched
  a security rule; the outbox row reached `accepted` and tayori forwarded it to
  `grok-b-inbox` with HTTP 200 at 05:34:17 UTC.
- **Classifier, live since 2026-12-10 06:55 UTC (revision 4, generation 2).**
  The fallback is `unresolved` and `notifyReceivedAfter` moved to
  2026-12-10T06:55:11.954Z. The private `config/routing-policy-v1.json` uses
  `claude-haiku-5-5` with `allowModelIgnore`, `minimumConfidence` 0.65 and
  `maxCallsPerDay` 300; it reviews only mail that cannot wait and ignores the
  rest with `policy_exclusion`. The key is in the Anthropic Console workspace
  `fumi`, which has a $20 monthly limit.
- **Model check (owner asked 2026-12-10 06:11 UTC whether Haiku is accurate
  enough).** A temporary private Worker sent the same request as production to
  the Message Batches API for the 886 sample messages that fall through the
  rules. Haiku judged all of them, and Sonnet 5.5 and Opus 5.5 judged 268 of
  them plus 24 synthetic cases. Haiku woke 53 of 800 at a 0.6 minimum (45 at
  0.65, about 3 a day) and held 4. On the same subset Opus woke 38 and Haiku 21,
  and the extra wakes were verification codes the owner had requested. No mail
  that only Opus woke had to wake. On the synthetic cases all three models
  scored 23 of 24. All eight Haiku wakes at confidence exactly 0.6 had little
  value (an invoice, inquiry receipts, codes), so the minimum is 0.65. The
  busiest sample day had about 200 such messages, so the daily cap is 300. The
  check cost about $3. The Worker, its R2 data and its key were deleted after
  the run.
- **Google alert copies notify, since 2026-12-10 14:38 UTC (revision 5,
  generation 2; owner, 14:36 UTC).** Revision 4 ignored Google account alerts
  sent to an account's recovery address, on the assumption that the same alert
  also reaches fumi through the account's own Gmail. Of the 34 such copies
  received from 2026-11-10 to 2026-12-10, 3 had no copy at the account's address
  in fumi, one of them a security notice. The recovery copy is also the one that
  does not depend on the account: a takeover can stop its Gmail forwarding.
  Revision 5 drops that rule, so such mail goes through the security rules or
  the classifier like any other, and an alert that also arrives through Gmail
  may wake the bot twice (unless it is a [copy](#copies-of-one-message) of the
  same message). The cutoff stays at 2026-12-10T06:55:11.954Z, because
  no such copy arrived after it and moving it would ignore the held HTML-only
  mail the owner chose to have classified late.
- **HTML-only mail (owner, 2026-12-10 09:45 UTC).** Until then, mail without a
  text/plain part was held as `body_not_supported` and never notified: 79 of the
  886 sample messages, including an interview reminder and a new sign-in notice.
  The classifier now reads the text of the HTML part, since 2026-12-24 also for
  mail with both parts ([routing policy](routing-policy.md#which-part-is-read)).
  On the 93 HTML-only live messages of the sample period (HTML up to 109 KB),
  that text was 1.1 KB at the median and 5.1 KB at most, so all fit the 24 KiB
  bound. This sends their text to Anthropic as well, about five messages a day.
  Such mail that arrived after the cutoff and was held before the change is
  classified on the next pass and may notify late; the owner chose that over
  moving the cutoff.
- **Long mail and classifier failures (owner, 2026-12-24 07:53 UTC).** Until
  then, mail whose text part is over 24 KiB was held without a classifier call
  and never notified (7 of the 886 sample messages), and so was mail whose three
  classifier attempts failed. The classifier now reads the first 24 KiB, and
  mail it cannot judge is notified with the evidence code
  `classification_failed`
  ([routing policy](routing-policy.md#mail-the-classifier-cannot-judge)). The 8
  long messages held on 2026-12-24 are judged after the deploy and may notify
  late.
- **Known limits.** tayori answers 503 while Grok account A
  is active, because `TARGET_GROK_A_INBOX` is not set yet, and fumi gives up
  after its retries. The 1.5-hour sweep still reads every message; the Grok
  routine keys its handoff by the Gmail thread found by Message-ID, so the sweep
  does not hand the same message over again
  ([techo#213](https://github.com/risu729/techo/pull/213)).

## Failed MIME processing

Decision ([ADR 0007](adr/0007-notify-failed-mime-processing.md), owner,
2026-11-28 16:55 UTC and 2026-11-29 06:01 UTC): a live mail is notified at its
MIME outcome, success or failure, and a failure is always notified.

- **Failure.** The source's `mime-v1` processing job is `failed`, and no
  complete extraction of its current original exists. That covers a `blocked`
  extraction (whose `raw_sha256` may be NULL), a Workflow that failed before
  writing an extraction row, and a lost Workflow the processing repair has ended
  `failed`. A job that is still `pending` or `running` is not an outcome and is
  not selected.
- **Always notified.** No CEL rule, owner or classifier runs. The classification
  is
  `{outcome: "review", category: null, urgent: false, evidenceCode: "extraction_failed"}`.
  Its notification has no input fields, as any other. The cutoff still applies,
  and so do notifications that are off.
- **Triggers.** The MIME Workflow dispatches the source right after it records
  the failure (step `dispatch-routing-failure-v1`; a superseded or completed
  attempt does not). When the cron finds that a Workflow ended without that, it
  queues a look at the mail. Every sweep also selects failed sources without a
  current job through the `processing_jobs` state index, ahead of the full-pass
  sources. Their due retries share the leftover slots with due extractions, in
  the same order, so held failures cannot keep a full pass from finishing.
- **Identity.** The operation ID is that of any notification of the source. The
  routing job of a failure stores minus the failed job's `updated_at` as
  `extraction_updated_at`, and the delivery the evidence code
  `extraction_failed`. The delivery is added only while the job is still that
  failed job and no complete extraction has appeared, so a retry that completes
  first wins.
- **A later success.** A failure notification that was sent at least once is the
  source's notification: it keeps retrying its frozen body and ID
  before any owner or rule runs, also when an ingress owner's answer never came;
  an owner found handled still ends it. One never sent goes, and the completed
  extraction is routed as usual. While an operator retry runs, the source is not
  a failure.
- **Receiver.** The body has only the ID and classification. `read_messages`
  returns the header fields of a mail without extraction metadata, from its
  `mail_identity` row, with `metadata_source: "headers"`
  ([agent mail](agent-mail.md)).

Recipient lists no longer hold complete mail as `invalid_source`. Routing uses a
group's members in its place (postal-mime stores `To: undisclosed-recipients:;`
as a group without an address), keeps the first `To` addresses whose
comma-joined list fits 4 KiB, and drops an address over 4 KiB.

## SMS

Decision (owner, 2026-12-10 13:55 UTC:
"if SMS does not go through the filters and webhook sending like mail, make it;
treat it basically like mail";
[ADR 0010](adr/0010-sms-from-the-owners-phone.md)): every stored SMS
from the owner's phone goes through the same rules, classifier, cutoff and
notification as live mail.

- **Source.** A row of `sms_messages` (its R2 key `sms/<day>/<uuid>/raw.json` is
  the routing key). The router sees `subject: ""`, `from` = the sender as the
  phone reported it, `to` = the owner's `line_number` (empty when unknown) and
  `hasAttachments: false`, `channel: "sms"`, `hasCode` as read from its text,
  `hasSignInLink: false`, `answersSentMail: false`, and `authDomain`,
  `recipient`, `dmarc` and `signInLinkHost` empty. `receivedAt` is when fumi
  received it, not the phone's `device_received_at`. A rule is evaluated for an
  SMS only when it names `channel`
  ([ADR 0017](adr/0017-track-what-is-still-owed-on-each-mail.md) item 9), so a
  mail rule, even a negated or catch-all one, never decides an SMS. A rule for
  SMS names the channel and a sender number, such as
  `channel == "sms" && from == "+81..."`.
- **Owners** ([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md)).
  An SMS is evaluated only against owner manifests whose `inputFields` list
  `channel`; a manifest without it (Kogane's OTP owner today) never sees an SMS,
  even when its `match` would. A manifest that reads `channel` must also request
  it in its offer fields, so every offer says whether it is `"mail"` or `"sms"`.
  For an SMS an owner granted `envelope` gets `{from, to, receivedAt}` with
  `from` = the sender **as the phone reported it** (not authenticated: anyone
  can send an SMS that shows any number, and an email-to-SMS gateway can show an
  address), `to` = the owner's line number from the private line map and
  `receivedAt` = fumi's receive time; `text` is the SMS body from its D1 row. An
  SMS whose line number is unknown is offered to no owner. Owners come first, in
  the order of their priority as for mail; a `not_applicable`, `rejected`, or
  `dead` owner lets the SMS continue to the next exclusive owner and then to
  rules, the classifier and the notification, while a timed-out `uncertain`
  owner skips subsequent exclusive owners and still falls through to ordinary
  rules and the classifier ([owner failures](#owner-failures)).
- **Owners at once.** After the ingest endpoint answers `stored`, the same
  request's `waitUntil` offers the SMS to its matching owners
  (`offerSmsOwners`), with the same outbox rows, operation IDs and retries as
  routing, under the 45-second lease of an offer at ingress, and starts no round
  later than 20 seconds after receipt. It runs only the owner lanes: a declined
  or failed SMS keeps its job `waiting` and due (`owner_declined`,
  `owner_failed`), and its Workflow, which starts next, routes it to rules, the
  classifier and the notification, and offers owners an SMS the request did not
  finish. It logs
  `{"event":"sms_owner","smsId":...,"status":...,"result":...,"sends":...,"firstOfferMs":...,"elapsedMs":...}`,
  with no SMS content, unless no owner matched or dispatch is inactive.
- **Classifier.** The same private policy, told that it is classifying SMS data:
  the model gets `untrustedSms: {from, to, body}` instead of `untrustedMail`.
  Results are kept in `routing_classifications` beside those of mail.
- **Notification.** The body is the ordinary notification with `messageId` =
  `sms_<uuid>`; the receiver reads it with `read_messages` (scope
  `mail:read`). Every check before the send claims that
  the `sms_messages` row still holds the same original bytes. tayori accepts
  `sms_` IDs since
  [risu729/tayori#57](https://github.com/risu729/tayori/pull/57).
- **Explanation.** `explain_routing` and the web client's
  [handling](web-client.md#handling) read an SMS's job, lanes and
  classifications as they read a mail's. Both need `mail:routing`.
- **Counts.** The policy status route counts the classifications of mail and SMS
  together. Rule usage does not cover SMS yet: it reads only mail's jobs and
  classifications.
- **Triggers.** When its offer to owners ends, the SMS starts a Workflow
  instance that routes it at once ([processing](processing-workflows.md#sms),
  [#788](https://github.com/risu729/fumi/issues/788)). A look a minute after the
  receipt routes it when that start fails or never comes. The hourly sweep still
  selects the last day's SMS without a current job through the `received_at`
  index, ahead of mail, and due SMS retries share the leftover slots: it takes
  an SMS whose Workflow did not run, or whose owner had given no final answer
  yet. The hourly full pass, and a new configuration revision, look at all SMS;
  a full pass whose SMS fill the limit stays open.
- **Cutoff.** `notifyReceivedAfter` applies to an SMS's `received_at` (fumi's
  receive time), as for mail.

## Input disclosure and source integrity

What a match may read and what an offer may carry is the
[field catalog](plugins.md#fields). The owner manifest can separately declare
`offerInputFields`, defaulting to its `inputFields`. An owner is offered exactly
what its pinned manifest requests
([ADR 0015](adr/0015-name-owners-once-and-trust-their-manifests.md)); no second
list grants it. A notification carries none. No arbitrary
JavaScript or private archive credential is supplied to an owner.

For mail, envelope fields come from a validated SMTP receipt tied to the exact
raw object key, SHA and received time; for an SMS they are the phone's report
and the private line map ([SMS](#sms)), and an SMS's `text` is its D1 row's
body. Parsed MIME `To` remains an untrusted claim and never becomes
SMTP-recipient authorization. A text grant reads at most 16 KiB from the
D1-selected derivative, verifies its source SHA, path, length and content SHA
against the MIME manifest, and never grants a handler archive access. External
payloads contain an opaque event ID and source SHA, not an R2 object key, raw
MIME or archive URL.

### Grants a source cannot supply

Request (owner, 2026-12-11 17:19 UTC): mail that cannot be handed to an owner
must not be held without anyone being told. Until then, an owner offer whose
granted `text` could not be built threw, and the source's job stayed `held` with
`processing_unavailable`: no outbox row, no rule, no owner failure notification,
and a retry every 30 seconds that took a slot from other due retries. The owner
left the choice between a decline and an owner failure to the agent; the agent
chose the owner failure. Since 2026-12-31
([#807](https://github.com/risu729/fumi/issues/807)) both hand the source to the
ordinary rules, and the failure is also logged as an error.

- **What counts.** Mail with neither a text nor an HTML part, a text part over
  16 KiB, or an HTML part whose text is over 16 KiB or whose stored part is over
  512 KiB; a stored text or HTML part that is missing (R2 has no object) or not
  UTF-8, whose MIME manifest is missing, over 128 KiB, not UTF-8, not JSON or
  about another source, or whose length or SHA-256 differs from that manifest;
  and an offer whose JSON is over 32 KiB, such as a text of control characters.
  Derivatives are written before the extraction row and never change, so none of
  these changes on a later pass of the same extraction. A field of the offer
  that is read from the original, such as `authDomain`, also counts once it
  still cannot be read 15 minutes after receipt.
- **What happens.** The owner is not offered the source, and nothing is sent.
  Its lane is written once as `dead` with failure code `input_unavailable`,
  payload `{}` and no attempts, under the pass's source
  lease, configuration and source fence like any claim. The source then goes on
  as after any [owner failure](#owner-failures) without effect: to the next
  matching owner, then to the ordinary rules and the classifier. The row is
  settled like any `dead` row: later passes, a new extraction included, do not
  offer the owner again.
- **What is retried.** An R2 read that throws, a read that outlives its 5-second
  bound, and a missing trusted envelope (the receipt can be written after the
  original) keep the job `held` with `processing_unavailable`, and the next pass
  tries again. This has no time limit: such a source waits for its stored data,
  not for an answer of the owner.
- **Where.** The extracted-mail pass and the SMS passes record it (an SMS's text
  is at most 16 KiB on intake, so it does not happen there today). The
  [ingress offer](#owner-offers-at-ingress) checks an owner's fields before
  offering and leaves such an owner to the extracted pass.
- **Kept.** An owner payload not granted `signIn` keeps its granted fields,
  `text` included, in `routing_dispatch_outbox.payload_json` for as long as the
  row exists: only rows granted `signIn` are scrubbed
  ([sign-in offers](#sign-in-offers)).

### HTML-only text

Request (2026-12-12, relayed to the agent as a bug report): the rule above made
every HTML-only sign-in mail an owner failure for Pateat, which is granted
`text`. The first was a Claude sign-in link mail at 04:30 UTC (text part none,
HTML part 22,356 bytes): Pateat was not offered the link fumi had read from the
HTML, and the owner was notified of an owner failure. The agent chose to grant
such mail the text a reader of its HTML sees, as the
[classifier](routing-policy.md) already reads it, rather than offer it without
`text` (an owner that needs the field would refuse such an offer for good).

- **What is granted.** For mail without a text part, `text` is `htmlToText`
  (`src/extraction/html-text.ts`) of the stored HTML part. The part is read only
  as the MIME manifest describes it (no text part, the same key, at most 512
  KiB, the same length and SHA-256) and the text must fit the 16 KiB of any
  granted text. Mail with a text part keeps using it, even one over 16 KiB. An
  empty text/plain part counts as none: the MIME parser drops it, so such mail
  is granted its HTML's text.
- **Ingress.** The [ingress offer](#owner-offers-at-ingress) converts the HTML
  part it decodes from the original the same way, with the same 512 KiB and 16
  KiB bounds, so the extracted pass offers the same body under the shared
  operation ID.
- **Not covered.** HTML whose text is over 16 KiB, or HTML over 512 KiB, remains
  an owner failure as above.

### Sign-in offers

[ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md) decisions 5, 7,
8 and 9, in `src/routing/sign-in-offer.ts`,
`src/routing/routing-dispatch-input.ts` (the fields), and
`src/routing/routing-dispatch-delivery.ts` and
`src/routing/routing-dispatch-outbox.ts` (their 15 minutes). Two offer fields
that a notification never carries. An [observer](#observers) that asks for
`signIn` follows the same rules:

```json
{
  "signIn": {
    "codes": [{ "value": "482913", "display": "482913" }],
    "links": [{ "url": "https://example.com/login?token=...", "host": "example.com" }]
  },
  "authenticatedDomain": "example.com"
}
```

- `codes` holds at most one code, read by the
  [verification code](verification-codes.md) extractor the web client uses: from
  the subject and the text part, or the text of the HTML part when there is
  none; for an SMS, from its text. At ingress the parts are the ones decoded
  from the original in memory.
- `links` holds at most three [sign-in links](sign-in-links.md), mail only. At
  most 1.5 MiB of each stored part is read; a part that is larger, or longer
  than the link extractor's 512 Ki characters, offers no link. Links are offered
  only to an owner granted `authenticatedDomain` too, and only when it is not
  `null`.
- `authenticatedDomain` is the From domain when [sender authentication](dkim.md)
  (Cloudflare's verdict at receipt, read by position) authenticates it,
  otherwise `null`; always `null` for an SMS. Links also need the passing
  signatures to sign `To` (`signed`). Only the header of the original is read:
  from R2 only when its stored SHA-256 is the source's, or from memory at
  ingress. A read that fails gives `null`.
- **Only fresh code and sign-in mail.** An owner granted `signIn` is offered a
  source only when it was received less than 15 minutes earlier and `signIn` has
  a code or a link, or a mail's subject names a code (next point); older mail,
  such as a backlog routed when the owner is adopted, is not offered. Otherwise
  fumi sends nothing and records the decline as the owner's row
  (`not_applicable`, failure code `no_sign_in`, payload `{}`), even while the
  owner cannot be reached, and the source goes on to the next owner and the
  ordinary rules. Only a source that is no longer fresh while the owner cannot
  be reached is recorded as `owner_unavailable_timeout` instead: a code may have
  been missed. Like any row, the decline decides later passes, so an original
  that reads later, or parts decoded differently by the Workflow than at
  ingress, cannot offer the source to this owner after a lower one. The sender
  check runs only when the owner is granted `authenticatedDomain` and will be
  offered the source. A source that already has a row for the owner is decided
  by that row.
- **A subject that names a code.** A mail without a code or a link that can be
  offered is offered with `{"codes": [], "links": []}` when its subject names a
  one-time code (owner, 2026-12-30 06:21 UTC,
  [ADR 0014 amendment](adr/0014-offer-sign-in-codes-and-links-to-pateat.md#amendment-2026-12-30-mail-whose-subject-names-a-code-that-is-not-found-owner)):
  the code can be a picture, as in
  `ANAマイレージクラブ-ワンタイムパスワード通知`. `subjectNamesCode`
  (`src/extraction/verification-code.ts`) decides, for every owner granted
  `signIn` alike. The body does not count, an SMS has no subject, and a mail
  with no text and no HTML part, or whose stored parts are missing, is declined
  as before. As for any offer, a failing owner or a `text` that cannot be
  granted (over 16 KiB) is an [owner failure](#owner-failures).
- **An owner that chooses its own messages.** When the manifest's `inputFields`
  name `hasCode`, `hasSignInLink` or `signInLinkHost`
  ([#809](https://github.com/risu729/fumi/issues/809)), its `match` already says
  which messages it wants, so a fresh one without a code or a link is offered
  with `{"codes": [], "links": []}` instead of being declined. One owner can
  then take both the codes and the notices of a site:
  `(subject == "Login code" && hasCode) || subject == "Login notice"`.
- **Kept briefly.** The frozen payload of a row granted `signIn` loses
  `input.signIn` and `input.text` in the write that saves a terminal receipt
  (`handled`, `not_applicable`, `rejected`, `dead`), or any receipt saved once
  the row is 15 minutes old. Fifteen minutes after the row was created it is
  never sent again: a row that could still be sent (`ready`, `retry`, `revoked`)
  becomes `dead` with failure code `sign_in_expired`, an
  [owner failure](#owner-failures), and an `uncertain` row loses the same fields
  while its receipt is still looked up by its operation ID. A reconciled
  `not_found` then ends the row `dead` the same way.
  [A look at the message](mail-tasks.md#a-look-at-one-message) that is queued
  for that time does this, also while dispatch is disabled or its configuration
  is refused, and the hourly sweep does it when a look was lost
  (`sign_in_offers`); an attempt ends such a row itself before sending, and the
  sending claim refuses it. A row still being sent is scrubbed by the first look
  after its attempt ends or its lease expires.
- An owner offer at ingress carries these fields only when its caller passes the
  decoded parts and the original; without them an owner granted
  either field is left to the Workflow.

## Idempotency and receipts

Migration `0010_routing_dispatch.sql` adds private control, source job and
outbox tables. Logical IDs are SHA-256 of JSON arrays:
`['fumi-routing-v1', rawKey, lane]`, where a notification uses the name `action`
and specialist lanes are `owner:<pluginId>`. They do not contain manifest
version, config hash, generation or retry number. An accepted operation
therefore cannot replay when a plugin or endpoint is upgraded. The first bounded
payload is frozen before any network call, and every retry sends it again. A
changed source revision, or a grant that no longer has every field of the
payload, is held when it conflicts with an attempted payload; it cannot silently
send stale content or mutate the meaning of an idempotency key. A changed
decision never conflicts with an attempted notification, which keeps
[its own](#owner-failures). A frozen payload that no attempt has claimed has
never left fumi; it is rebuilt from the current revision, source, grant,
decision and credentials instead of being held. The sending claim compares the
stored payload, source identity and grant with the row the worker read, so a row
another worker rebuilt meanwhile is held, not sent with a body or source D1 does
not keep, and the next pass rebuilds or sends it. Likewise, a worker holds
instead of sending a row it did not check: one another worker inserted first
with a different payload, or one that reappeared after this worker deleted it
for a rebuild. The next pass sends that row if the decision is unchanged and
rebuilds it if the decision or credentials changed and no attempt has claimed
it. Current source revisions are retained in the source job even when such a
conflict is held.

RPC exposes `offer(request)` and `receipt(statusRequest)` on an explicitly bound
WorkerEntrypoint. An offer is the frozen payload and nothing more:

| Field | Value |
| --- | --- |
| `schemaVersion` | `1` |
| `kind` | `"owner"` |
| `operationId` | The idempotency key: 64 lower-case hexadecimal characters |
| `source` | `{eventId, rawSha256, receivedAt}` |
| `pluginId` | The plugin that the offer is for |
| `manifestVersion` | The manifest under which fumi matched the source, for information only |
| `input` | The granted fields |

A status request is `{schemaVersion: 1, operationId}`. Before
[#814](https://github.com/risu729/fumi/issues/814) both also had a digest of the
request, and an offer had the manifest's digest and an expiry
([ADR 0015](adr/0015-name-owners-once-and-trust-their-manifests.md), amendment
"an offer has no digests and no expiry"). A body frozen before that keeps its
`manifestSha256` when it is sent again. Each call also had an OIDC token as its
second argument; now the request is the only one. Notification requests use
`kind: "notification"` and
`classification: {outcome: "review", category, urgent, evidenceCode}` instead of
plugin identity. Review does not imply the user has an action to take: valuable
notices can carry informational classification evidence.

fumi waits for an answer as long as the adapter's `timeoutMs`, and does not ask
for the receipt of an unknown result before that time has passed
(`attempt_expires_at`). An offer can still arrive, or its claim be committed,
after that. The owner's atomic claim by `operationId` keeps this safe: when fumi
was told `not_found` and sends the body again, the owner answers with the result
it stored. A notification does not claim this stronger receipt contract
([notifications](#notifications)).

A receipt has `schemaVersion: 1`, `operationId` and `result`; fumi ignores any
other key:

| Result | Required meaning | Host behavior |
| --- | --- | --- |
| `handled` | Owner durably accepted responsibility | Terminal; no ordinary fallback or other-endpoint replay |
| `not_applicable` | No claim/effect; owner durably declines this operation | Advance exclusive lane |
| `retryable_error` | Guaranteed no claim/effect or pending action | Retry the same body within budget |
| `rejected` | Permanent failure | Dead-letter; an owner's advances the exclusive lane as an [owner failure](#owner-failures) |
| `uncertain` | Outcome unknown | Status reconciliation; no offer/fallback until it is exhausted or 15 minutes have passed, then ordinary routing without a later owner ([owner failures](#owner-failures)) |
| `not_found` | Status only: no durable claim/effect or pending action for the operation ID | Reoffer the same frozen body within budget |

Any timeout, RPC/transport error, malformed reply, or mismatched operation ID
is uncertain. A receiver must atomically check current domain state and
operation identity, claim and act; an OTP check-then-act RPC sequence is
insufficient. An operation ID always comes with the same body, so a receiver
need not compare bodies. The specialist's legacy email path must share its claim
gate to avoid competing consumption.

The column `request_sha256` of `routing_dispatch_outbox` is written empty, and
that of `plugin_deliveries` is not written
([#902](https://github.com/risu729/fumi/issues/902) drops both).

The Worker before this change cannot read an answer about what was frozen
without the digest, not even `handled`. So after a rollback to it:

- An offer that this Worker stored and did not settle ends like an `uncertain`
  one whose status lookups are exhausted: no later owner, then ordinary routing.
  The user may be notified of mail that the owner handled.
- When MIME processing of such a source fails, its failure notification goes out
  without another try at the owner.
- An observer's copy that waits for a retry is sent until it is given up after a
  day, also when the observer took it.
- New offers work, as long as the owners still accept the digests and the expiry
  and repeat `requestSha256` in their answers.

## Handoff, revocation and recovery

Observing a new desired revision is one D1 batch, so nobody sees dispatch
halfway. Ready/retry offers from the old revision are revoked without action.
The new one becomes active in that batch, whatever is in flight, and acceptance
never closes: an operation that is `sending` or `uncertain` keeps its lane, so
the source it belongs to is neither offered nor notified past it, and its
receipt is still reconciled. Until 2026-12-24 it waited for such rows, and one
owner answer that never came kept dispatch closed for all later mail. A new
generation did so until the receiver of notifications left the rule set
([#806](https://github.com/risu729/fumi/issues/806)). Both activation and claim
conditions are enforced in D1 statements. The source, extraction revision,
manifest, live provenance, active config and exact source lease are checked
again after asynchronous policy work. New configuration is reloaded just before
the final claim. Where a notification goes never comes from a payload or
classifier result.

Already transmitted actions cannot be recalled. Revocation stops new offers,
while minimal status queries may reconcile a previous uncertain
action using its previously adopted endpoint. Removing its credential or all
configuration also stops those calls and leaves uncertainty held, rather than
guessing that a timeout means nothing happened.

Known no-effect failures use at most five offers with bounded exponential
backoff. Unknown outcomes receive at most five automatic status queries, then
remain quarantined with `reconciliation_exhausted`. Permanent or retry-exhausted
operations remain visible as dead letters. Source jobs preserve fixed failure
codes without logging mail, endpoint details, credentials or raw adapter error
text. Invalid-source jobs yield to later sources. Such a job records the source
SHA, extraction time and configuration revision it was checked against, so a
re-extracted source that is still invalid waits for the held retry time instead
of being selected as changed on every pass.

Administrative functions are intended only for root wiring behind
`mail:routing`: `activateRoutingDispatch`, `drainRoutingDispatch`,
`routingDispatchStatus`, `reconcileRoutingDispatch` (status-only), and
`recordRoutingDispatchReceipt`. Drain pauses new claims. Explicit activation
requires a current enabled rule set and settled old attempts. Administrators
must drain before changing an endpoint or revoking an adoption: rule set writes
are observed asynchronously and cannot recall an already authorized in-flight
attempt. Status returns bounded counts and held operations/jobs, not payloads.
Manual receipt recording requires independently verified receipt evidence
matching the stored operation ID, of an owner's offer only; it cannot invent a
missing result or blindly reset an uncertain operation.

The application mounts these controls after same-origin and Access JWT
validation: `GET /api/admin/routing/status`, and bodyless `POST` requests to
`/api/admin/routing/activate`, `/drain`, `/reconcile`, and `/retry/<mail_id>`
under the same routing prefix. Retry deliberately re-evaluates one current
source that is `waiting`, `held` or `ignored`, such as after a configuration
change; it cannot reset accepted or uncertain operations, and a `complete` or
`dead` job stays as it is. `POST /api/admin/routing/receipt` accepts only the
strict receipt JSON backed by independently verified evidence. These controls
require `mail:routing`; normal mail read/send permissions do not grant them. The
classification status route is documented in
[private policy](routing-policy.md).

Synthetic tests cover owner fallthrough/claims/timeouts, expiry, concurrent
repairs, upgrades, revocation, source and body integrity,
input grants, historical suppression, retries, dead letters, status
reconciliation and admin controls. They establish local runtime behavior, not
real provider notification delivery or production Kogane acceptance.

### Exploration test

`test/routing-dispatch-exploration.test.ts` checks that a notification is
neither sent twice nor lost, by running the real dispatch code against the local
D1 with one disturbance at every step it takes. A step is one D1 round trip, one
notification, one owner call or one classifier call. At each step of a pass
the test in turn:

- stops the Worker for good, or makes the step fail before or after it took
  effect;
- lets something else happen first: another pass, a pass after this one's leases
  expired, a rule set that ignores, leaves or notifies with another category, or
  the extraction written again.

Undisturbed sweeps then run until the source is decided and its
notification ended, and the test
checks what the receiver got: one ID, one body and one accepted
delivery. A source
may end without one only when the rules in force before its first attempt do not
notify it. A resend with the same ID and body
is allowed, since the receiver deduplicates by ID.

It covers one disturbance per run, not combinations, and not what is lost by
design: a receiver that refuses every attempt (`retry_exhausted`), and Web Push,
which is claimed before it is sent. A new step in the dispatch code is covered
without a change to the test, because it counts the steps as they happen.

References:
[D1 batches](https://developers.cloudflare.com/d1/worker-api/d1-database/),
[service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/http/),
[Workers Request behavior](https://developers.cloudflare.com/workers/runtime-apis/request/).

The authenticated GET /api/admin/routing/owner-manifest/<ref> control requires
the mail:routing grant and accepts no query selectors or body. It reads only the
named owner's `ROUTING_OWNER_RPC_<i>.manifest()` under a five-second deadline
and attests its `serviceRef` and binding name; a `ref` that is not configured is
404, and a configured `ref` whose binding is missing is 503. The owner must
return {json, sha256}; Fumi validates the bounded 8 KiB UTF-8 JSON publication
with the existing manifest/CEL restrictions and verifies its exact-byte SHA-256
before returning the unchanged JSON, digest and fixed binding attestation.
Missing capability is 503; invalid, unavailable or timed-out publication is a
redacted 502. This read invokes neither offer nor receipt and grants no
adoption. The binding attestation identifies a private RPC capability, not an
authenticated public website origin. The hourly cron pins new bytes itself (see
[owner manifest updates](#owner-manifest-updates)).

Each native RPC binding also emits its Worker/export identity as deploy
metadata. Dispatch snapshots and hashes that identity into the existing durable
credential fence. Changing the bound Worker or export cannot query the new
owner's status for an old uncertain operation or release it for
re-offer/fallback. Previously handled claims stay handled. An unresolved old
operation requires verified reconciliation with its original owner; changing the
binding is not evidence of non-delivery. Custom injected RPC transports may
supply `rpcIdentities` under their trusted service references for the same
protection.
