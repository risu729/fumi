# Owner-maintained integration plugins

Status: strict owner manifest/adoption contracts have a
[bounded CEL router](routing-shadow.md) and a private-configured
[durable offer and dispatch runtime](routing-dispatch.md). Production endpoint
configuration, specialist-owner activation and real acceptance remain separate.
No plugin is called without explicit private configuration and capability
grants.

## Two roles

Whatever acts on a message is a plugin
([ADR 0032](adr/0032-give-side-effects-one-plugin-registry.md)):

| Role | May end routing | Called by | Today |
| --- | --- | --- | --- |
| `exclusive` | Yes, with `handled` | routing, before the rules and the classifier | external owners |
| `observer` | No: its failure changes neither the outcome nor the mail's state | `src/plugins/` | `tayori-webhook`, `web-push`, external observers |

## Built-in plugins

A built-in plugin is a file in `src/plugins/` with an entry in
`src/plugins/registry.ts`. It implements `RoutingPlugin`
(`src/plugins/plugin.ts`): its `id`, which no manifest may use; its `stage`;
its `retry`; `wants`, the trigger; and `deliver`, one try.

- `web-push` (`fast`, `retry: "none"`): pushes a mail that a rule with `push`
  asks for ([push](verification-codes.md#push)).
- `tayori-webhook` (`post-routing`, `retry: "short"`): notifies a mail or an SMS
  that routing decided `notify`
  ([notifications](routing-dispatch.md#notifications)).

A `fast` plugin may act before the classifier has answered; a `post-routing` one
only once no exclusive owner can take the message. Both learn that from
`src/routing/owner-standing.ts`, except `tayori-webhook`, which routing calls
after its owners.

## Fields

There is one catalog of the fields that routing works with,
[`src/routing/routing-fields.ts`](../src/routing/routing-fields.ts)
([#809](https://github.com/risu729/fumi/issues/809)). A rule, a push-only rule
and the `match` of any manifest may read every field of the first table. A field
is added there alone, and no kind of rule and no mode gets a list of its own.

| Field | Type | Value |
| --- | --- | --- |
| `subject`, `from`, `to` | text | from the message's own headers, which the sender writes; an SMS has no subject |
| `hasAttachments` | true or false | |
| `channel` | text | `mail` or `sms`; a rule or manifest is evaluated for an SMS only when it names this field |
| `authDomain` | text | the From domain that Cloudflare's verdict authenticates ([sender authentication](dkim.md)) |
| `dmarc` | text | Cloudflare's DMARC result word, such as `pass` |
| `recipient` | text | the address the mail was delivered to, lowercase, from the receipt |
| `hasCode` | true or false | fumi found a [verification code](verification-codes.md), expired by now or not |
| `hasSignInLink` | true or false | fumi found a [sign-in link](sign-in-links.md) that an owner could be offered: the From domain is authenticated, and the signatures cover `To` |
| `signInLinkHost` | text | the host of those links; empty when they name several |
| `answersSentMail` | true or false | the mail [answers one sent from fumi](#mail-that-answers-sent-mail) |

A text is empty when it is unknown or the message has none. The code and the
link's address are never in a match, a log or Workflow state. Rules alone may
also read `receivedAt`
([time of day](routing-dispatch.md#matching-the-time-of-day)).

A plugin may ask in `offerInputFields` for any of these, and for `envelope`,
`text`, `signIn` (the code and the links) and `authenticatedDomain` (`null` when
there is none)
([input disclosure](routing-dispatch.md#input-disclosure-and-source-integrity)).
An observer may ask for the same fields as an owner.

### Mail that answers sent mail

`answersSentMail`
([ADR 0021](adr/0021-flag-and-close-spam.md#amendment-2027-01-02-mail-that-answers-sent-mail))
is true when both hold, and false for an SMS:

- the mail's `In-Reply-To` or `References` names the Message-ID of a mail sent
  from fumi;
- its `authDomain` is exactly the domain of a recipient of that sent mail.

It says that the owner wrote to someone at this domain, not that the content is
true or harmless. The domain is asked for because anyone who has seen the sent
mail knows its Message-ID. At a shared mail provider such as Gmail the domain
alone does not tell people apart: another user of it who has seen the sent mail
can answer it. An answer to received mail is not counted, since a sender
can answer their own. A reply from another domain than the one written to, such
as a support desk's host or a subdomain, is false, and so is one without an
`authDomain`. Mail sent from elsewhere, such as Gmail, is not counted.

`routingAnswersSentMail`
([`src/routing/routing-auth.ts`](../src/routing/routing-auth.ts)) is the only
reader. A mail that names an earlier one and whose original cannot be read is
never taken as false: routing holds it as for `authDomain`, and the classifier
gets `null`. When an
exclusive owner's manifest names the field, every owner is offered such a mail
by the Workflow, not [at receipt](routing-dispatch.md#owner-offers-at-ingress).

The answer is found once. An automatic reply that is routed before fumi has
recorded the Message-ID of its own send stays false.

A plugin that is offered the field learns whether the owner wrote to someone at
the sender's domain.

### Reading the fields

**One reading.** `readSignIn`
([`src/extraction/sign-in-reading.ts`](../src/extraction/sign-in-reading.ts)) is
the only caller of the code and link extractors, which a test checks. The
matches, the offers, the classifier's `fumiChecks`, the rows of the web client
and Web Push all take its result. A plugin should likewise ask for `signIn`
rather than `text` with a parser of its own.

**What is read when.** Routing waits for the sender and sign-in fields only when
an adopted manifest or a rule names one. Owners come first, so what an exclusive
manifest names is read before the first offer. The results, except `recipient`
and never a code or a link's address, are kept in D1 `routing_auth_domains`
(migrations 0049, 0053, 0095 and 0099), where the head start also puts all but
`answersSentMail` for later.
They are read once for each original, so a later change of the extractors does
not change them. A stored body that is missing counts as one without a code or a
link. When the original cannot be read, the message is held as
`auth_domain_unavailable` and tried again, before the cutoff too when an
exclusive manifest names the field. A field that only the offer carries is
waited for until 15 minutes after receipt; then the owner's lane ends as
`input_unavailable`.

**An older Worker** refuses a rule set that names a field it does not know, and
then routes nothing: take the field out of the rules and manifests before
rolling back past the change that added it.

### The manifest

| Key | Value |
| --- | --- |
| `schemaVersion`, `protocol` | `1`, `"fumi-offer-v1"` |
| `pluginId`, `version` | the plugin's name, and a version that is only recorded |
| `mode` | `exclusive` or `observer` ([roles](#two-roles)) |
| `inputFields` | the fields that `match` reads |
| `match` | a [CEL expression](routing-shadow.md#cel-implementation-and-bounds) over them |
| `offerInputFields` | the fields it is offered; `inputFields` when left out |
| `retry` | `none`, `short` or `long` ([retries](#retries)); when left out, `short` for an owner and `long` for an observer |
| `capabilities` | `["offer"]` |

- A manifest that reads `channel` must also be offered it, so that the plugin
  knows an SMS, whose `from` anyone can choose.
- A plugin offered `signIn` whose `match` names `hasCode`, `hasSignInLink` or
  `signInLinkHost` chooses its own messages: it is also offered a fresh one
  without a code or a link, with empty lists. One that names none of them is
  offered only a message that has one
  ([sign-in offers](routing-dispatch.md#sign-in-offers)).
- fumi has to know a key or field before a manifest uses it: an older Worker
  does not pin such a manifest, and routes nothing once one is pinned. The same
  goes for an observer that reads `channel` or is offered `signIn`, which a
  Worker from before [#809](https://github.com/risu729/fumi/issues/809) refuses.

### Retries

`retry` says how often a try is made again after an answer that leaves the
message with fumi. The waits and their ends are fumi's:

| `retry` | `exclusive`: after `retryable_error` | `observer`: after `retryable_error` or no readable answer |
| --- | --- | --- |
| `none` | never; the next owner or the rules take the message | never |
| `short` | 1 s, 2 s, 4 s and 1 minute | 1, 4, 16 and 60 minutes |
| `long` | 1 s, 10 s, 2 minutes and 8 minutes | 1, 5, 15 and 60 minutes, then every 3 hours, for 24 hours |

- The rules, the classifier and the notification wait for an owner, so even
  `long` ends within the 15 minutes after which an open owner is an
  [owner failure](routing-dispatch.md#owner-failures). A wait under half a
  minute can take that long when it falls to a
  [look](mail-tasks.md#a-look-at-one-message).
- An owner whose answer was lost is asked for it with `receipt()`, whatever its
  `retry`. `not_found` then counts as `retryable_error`.
- A new rule set makes an offer that waits for its retry due at once, so an
  owner whose new manifest says `none` is asked once more.
- Nothing granted `signIn` is sent later than 15 minutes after its row was
  made.

### Owners of one priority

An adoption gives each exclusive owner a `priority`. Owners are asked from the
lowest number up, and those of **one priority at once**
([#809](https://github.com/risu729/fumi/issues/809)), so that owners of
unrelated senders do not wait for each other. Give two owners different numbers
only when one has to be asked before the other.

- Each has its own row, retries and receipts
  ([routing dispatch](routing-dispatch.md#runtime-and-ownership)).
- `handled` by any of them ends the routing. Another one that was to be asked
  again is not (`not_applicable`, `other_owner_handled`), and neither is one
  when the answer of another was given up (`other_owner_uncertain`).
- An owner whose offer cannot be made, such as for an original that cannot be
  read now, is asked later and does not hold back the others.
- While the answer of one is unknown, no other owner is asked, nor one of them
  again. The next priority is asked once all have declined or failed without
  effect.

**What every exclusive owner must do** (owner, 2026-12-31). More than one owner
can be given the same code or link, which works once. Before its `offer()` uses
or claims one, an exclusive owner:

1. checks the sender, domain or recipient it expects, whatever its `match` says;
2. checks that a challenge or session of its own is waiting for a code or link
   now, and claims that session in one step, so that a second offer cannot claim
   it too;
3. otherwise answers `not_applicable`, without using the code, opening the link
   or keeping either.

An owner's own tests have to show that it declines without a waiting session,
for another sender, and once the session is used. fumi's
`test/owners-of-one-priority.test.ts` runs owners that follow this contract
against its dispatch. fumi cannot check it in an owner: read its tests before
adopting it at a priority that another one has.

## Deliveries

Every observer, built in or external, has one row per message in D1
`plugin_deliveries` (migration 0085): `pending`, then `handled`,
`not_applicable`, `rejected` or `dead` with a `failure_code`.

- **Retries** as the plugin's [`retry`](#retries) says. With `none`, the next
  sweep or look records a try that has not ended after 5 minutes as `dead`
  (`outcome_uncertain`). `short` ends as `retry_exhausted` and `long` as
  `retry_expired`, as does an external plugin's `short` that could not be tried
  for a day.
  [A look at the message](mail-tasks.md#a-look-at-one-message) makes each retry
  when it is due; the [sweep of messages](mail-tasks.md#the-sweep-of-messages)
  makes those that no look was queued for.
- **Body.** `payload_json` is there only while the same body may be sent again.
  A plugin that is never retried stores none.
- **Facts.** `result_json`: what a push reached, or why a notification was sent
  (category, urgency, evidence code and rule).
- **Once for several messages.** `dedupe_key`, a hash, is unique for each
  plugin.
- **Logs.** One `plugin_delivery` line for each try, with the plugin's ID. Any
  result but `handled` and `not_applicable` is an error with a `failureCode`.
- **The old tables.** `mail_observer_copies` and `mail_pushes` are written by
  triggers alone, so that the Worker before this one can be rolled back to. A
  later migration drops them
  ([#902](https://github.com/risu729/fumi/issues/902)).

## Ownership and adoption

An integration such as Kogane owns its match rules, handler, domain-specific
parsers and state. It publishes a versioned manifest from its own repository or
authenticated Worker. fumi does not become the source of truth for those rules.

fumi holds an adoption record that names the owner once
([ADR 0015](adr/0015-name-owners-once-and-trust-their-manifests.md)): plugin ID,
the reference of its deploy-time Service Binding, priority and enabled state.
The binding authenticates the owner, and the pinned manifest is trusted for
everything else: its version, input fields and the fields it is offered.
Credentials and private configuration are not part of the public repository. A
new manifest is pinned by fumi's hourly cron, never fetched per message: the
first read of other bytes with the same `pluginId` and the same `mode` becomes a
new rule set, once the loader accepts it
([owner manifest updates](routing-dispatch.md#owner-manifest-updates)).

The manifest can contain declarative CEL expressions for cheap static matching,
its input schema, requested capabilities, supported protocol version and handler
contract. Rules are authored and released upstream. fumi may keep a validated
immutable runtime cache for availability; it is derived, not an
edited fork of the plugin's rules. A digest pins bytes but does not authenticate
the publisher: fumi takes the bytes only from the owner's own binding.

No arbitrary JavaScript is evaluated in the fumi isolate. Domain-specific code
runs in the owner's Worker through a Service Binding RPC entrypoint (the unused
HTTPS offer adapter was retired in
[#799](https://github.com/risu729/fumi/issues/799)). A manifest cannot grant
itself capabilities, select new destinations, fetch arbitrary URLs or read the
whole archive. The fields an owner named once is offered are the ones its own
manifest requests, inside the fixed list fumi allows any owner.

## Offer and claim protocol

1. Apply fumi's global safety and privacy policy, then bounded adopted match
   rules over the fields that owner has been allowed to see.
2. Offer only the necessary data with a stable event/idempotency key and
   manifest version. Keep logical operation identity separate from manifest
   version and attempt number so an upgrade does not replay an external action.
   Attachments are permission-scoped references, not bulk inline data.
3. The owner atomically checks current state and claims/handles the offer. For
   OTP, matching an active, unexpired request belongs to the owner, not to fumi
   or an LLM.
4. Interpret the result according to the declared contract:

| Result                                      | Meaning                                                           | fumi action                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `handled`                                   | Owner durably accepted responsibility and can deduplicate retries | Record receipt, stop this exclusive routing lane                               |
| `not_applicable`                            | No side effect and no claim was made                              | Try the next plugin, then normal rules/model/notification processing                |
| `retryable_error`                           | Owner guarantees no side effect or durable claim was made         | Retry the same key with a bounded policy                                       |
| `rejected`                                  | Known permanent failure, such as unsupported contract             | Record failure and follow explicit operator policy                             |
| timeout / connection loss / malformed reply | Result may already have committed                                 | Mark uncertain; query receipt or retry idempotently; do not treat as unmatched |

The owner provides receipt/status lookup, or an equivalent idempotent re-offer
that returns the durable previous outcome. Expired claims and receipts need
specified retention. Plugins must not use a separate check-then-act call as a
claim: an OTP can expire or be consumed between those calls.

Distinguish exclusive consumers (such as OTP handling) from explicitly permitted
observers. A manifest with `mode: "observer"` is given a copy of each new mail
it matches, in the same request; the results then end the copy or have it sent
again, and never change what fumi does with the mail
([observers](routing-dispatch.md#observers),
[ADR 0031](adr/0031-give-observers-a-copy-of-mail.md)). Ask owners in the order
of their priority, and [at once](#owners-of-one-priority) only those that each
guard what they claim; do not broadcast authentication codes to every plugin.
Limit the number of offers, hop count, evaluation cost and overall time. fumi
retains ownership of normal fallback; plugins do not recursively forward mail
back to fumi. Revoking an adoption immediately blocks further data disclosure.

Gmail forwarding and archival are independent delivery lanes. A plugin's
`handled` result suppresses the ordinary notification for that lane; it does not
suppress Gmail forwarding or raw archival during the initial phase. Gmail
forwarding is temporary; after retirement, plugin handling preserves raw
archival and normal notification fallback without requiring a Gmail delivery
lane.

## Kogane implementation and adoption status

The owner adapter in
[Kogane PR #1317](https://github.com/risu729/kogane/pull/1317) is implemented
and deployed as of 2026-11-12. Its private `FumiOffer` service entrypoint
publishes a manifest and exposes offer/receipt methods. The owner atomically
claims the active challenge and stable operation before accepting
responsibility; the legacy email path shares the claim gate. A durable `handled`
receipt means the owner accepted responsibility, not that authentication
succeeded.

A private owner-only adoption was activated on 2026-11-12 using a verified
native RPC binding, authenticated manifest publication, pinned bytes and
explicit input grants. A controlled incoming synthetic message matched the owner
predicate but contained no verification code. Its first production readback
confirmed one durable `not_applicable` receipt with one offer attempt, a held
source with `notification_not_configured`, and no ordinary action operation.
This verifies the configured RPC path and durable decline. Repeat-receipt
verification remains pending. No financial login was initiated; handled OTP or
completed financial authentication has not been demonstrated. The ordinary
webhook receiver and classifier credentials remain deferred.

The no-code check precedes the owner's challenge-freshness checks. This probe
establishes safe transport and durable decline, not expiry as the cause of the
decline or acceptance of a valid OTP. Its first database readback is an
observation, not a measurement of capture-to-offer latency.

Decision (owner, 2026-12-11 03:17 UTC in the Kogane project, asked of fumi at
03:33 UTC): V Point code mail moves from Kogane's direct Email Routing rule to
fumi, after the offer delay is fixed. Owner offers used to run after MIME
processing on the shared archive Workflow: on seven quiet mornings (2026-12-03
to 12-10) fumi's receipt to offer took 16.1 to 20.6 seconds, and a historical
backlog could push it past the owner's sixty-second window. Since
[ADR 0012](adr/0012-offer-exclusive-owners-at-ingress.md) a matching exclusive
owner is offered from the original bytes at receipt, without waiting for the
Workflow
([owner offers at ingress](routing-dispatch.md#owner-offers-at-ingress)).
Acceptance proposed by the owner: receipt to offer within 5 seconds when idle,
and send to offer within 30 seconds while a historical import runs. The change
does not weaken the owner's freshness checks.

At cutover (owner, 2026-12-11 04:46 UTC), the Email Routing rule for the V Point
code address kept its name and match. Its action switched from Kogane's
collector to the fumi Worker. fumi became the only Gmail forwarder for that
address. Reverting the action would have restored the previous path. The rule
changed through the Cloudflare API while the infrastructure repository's
Terraform runs were suspended. Use the
[coverage check](ingress.md#checking-email-routing-coverage) to verify the
current configuration. The measurements below describe the cutover and come from
the stored outbox row, the `owner_ingress` log and Kogane's collection status.

| Receipt (UTC) | Path | Receipt to first offer | Result | Kogane `vpoint` run |
| --- | --- | --- | --- | --- |
| 2026-12-10 21:15:17 | Gmail relay, after the Workflow | 19.5 s | `not_applicable` (code already used by Kogane's direct route) | direct route |
| 2026-12-11 12:10:34 | direct, at ingress | 5.7 s (log), 7.2 s (attempt stamped) | `handled`, one offer | succeeded |
| 2026-12-11 21:15:13 | direct, at ingress | 2.7 s (log), 4.0 s (attempt stamped) | `handled`, one offer | succeeded 21:15:21 after `reauthentication_pending` |

The log's `firstOfferMs` is taken when the owner round starts; the attempt stamp
is the offer's expiry minus the adapter's five-second timeout, set just before
the D1 claim, so the offer leaves between the two. The 12:10 message still
waited for the Gmail forward before the offer started; since
[fumi#397](https://github.com/risu729/fumi/pull/397) (17:49 UTC) the receipt is
written and the offer started without waiting for it. The idle criterion (5
seconds) is met on the 21:15 message. The login notice that follows each code
arrived and was forwarded. The backlog criterion (send to offer within 30
seconds during a historical import) is not measured yet: no import ran during
these messages.

Login notices (owner, 2026-12-11 17:19 UTC in thread "Let Kogane claim its own
login notices"): Kogane's second owner `kogane-login-notice` (Worker
`kogane-observation-pipeline`, entrypoint `FumiLoginNotice`, ref `kogane-login`)
is offered the login notices its manifest matches, with `from`, `subject`,
`text` and `authenticatedDomain`. It answers `handled` only for a login Kogane
made, and `not_applicable` for any other. Adopted at priority 3 (after
`kogane-vpoint-otp` and `pateat`) on 2026-12-12 at 02:06 UTC (owner, 01:47 UTC);
the GitHub variable `FUMI_ROUTING_RPC_OWNERS` names it. Before adoption, a
sample of 261 live notices (2026-11-11 to 12-11) all had a text part (at most
3.6 KiB) and an authenticated sender domain. Checked in production on
2026-12-12: Kogane's own logins of its scheduled runs (SBI VC Trade 09:15 UTC,
JR East ID 21:10, Money Forward 21:15, V Point 21:15, SMBC Trust Bank 21:35,
added by manifest 1.1.0) were `handled`; the four evening ones were recorded 2
to 5 seconds after receipt. Two notices from 2026-11-30, offered when the new
revision routed old mail again, were `rejected`. They were received before the
cutoff, so no owner failure was notified.

Then (owner, decision card at 10:19 UTC, following the rules page decisions of
02:27 to 02:29 UTC) the per-sender rules that had dropped every such notice were
changed at 21:41 to 21:42 UTC (rule sets 58 to 62):

- `kogane-sbivc-login`, `kogane-jre-login`, `kogane-mf-login` and
  `kogane-vpoint` were removed, so a login Kogane did not make reaches the
  security rule and notifies, and other V Point mail goes to the classifier.
- `kogane-sbisec-login` now sends its mail on to the classifier (`unresolved`).
  The classifier's SBI Securities sender note ignores the owner's app logins
  (channel 米国株アプリ or 株アプリ, named only in the body) and treats other
  channels as a security notice.

SMS ([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md)): an SMS is
offered only to owners whose manifest reads `channel`, from the ingest request
itself right after fumi stores it, so a mail backlog does not delay it. Its
[Workflow](processing-workflows.md#sms) and the looks and sweeps after it offer
it again only when that request did not finish. Its receive-to-answer time is
logged as `sms_owner`. Measured in production from that log for the 12 SMS
offered to `pateat` between 2026-12-15 09:26 and 12-17 15:19 UTC (Pateat had no
code wait, so each answer was `not_applicable`; Kogane's manifest does not read
`channel`):

| From fumi's receipt | Median | Range |
| --- | --- | --- |
| to the first offer (`firstOfferMs`) | 0.8 s | 0.6 to 1.3 s |
| to the owner's answer (`elapsedMs`) | 2.1 s | 1.9 to 2.5 s |

The phone's own receive time (`device_received_at`, on the phone's clock) was
1.9 to 3.7 s before fumi's receipt for these SMS. Two more SMS in the same days
were declined without an offer (`no_sign_in`), and the log ended 1.4 s after
receipt.

While Gmail forwarding remains enabled, designate exactly one forwarding owner
to prevent duplicate delivery. Retirement must also remove specialist forwarding
so adopted routes do not retain a hidden Gmail dependency.

## Kogane's card-use notices

Kogane's observer `kogane-card-use-notice` (Worker
`kogane-observation-pipeline`, entrypoint `FumiCardUseNotice`, ref
`kogane-card-use`; owner, 2026-12-25 03:30 UTC) is given a
[copy](routing-dispatch.md#observers) of the card-use notices of SMBC Card and
JCB that its manifest matches, with `from`, `subject`, `text`, `envelope` and
`authenticatedDomain`. It decides nothing about them.

Adopted at priority 4 on 2026-12-25 at 12:11 UTC as rule set 80, a copy of 79
with this observer added, written to D1 because the rule tools cannot add an
owner. Checked in production on 2026-12-28 with the first two notices, both from
SMBC Card (07:59 and 09:06 UTC): the outcome was still `leave`, as for such
notices before the adoption, and Kogane answered `handled` on the first try, 7
and 8 seconds after receipt.

A JCB notice of the same day (04:46 UTC) was not copied, and that is intended:
it reports that the sale reached JCB, days after the use, under another subject
that manifest 1.0.0 does not match. Kogane keeps the manifest as it is
(2026-12-29), because its own collection from MyJCB already has the use by then.

## Pateat's sign-in notices

Decision (owner, 2026-12-28 05:55 UTC in the pateat project; the production
steps below on a card at 17:57 UTC): a site's notice of a sign-in that Pateat
made is closed without a notification, and every other notice is told as before.
The rule is Pateat's
([its ADR 0095](https://github.com/risu729/pateat/blob/main/docs/adr/0095-close-notices-of-own-sign-ins.md)).

Pateat's second owner `pateat-login-notice` (Worker `pateat-api`, entrypoint
`FumiLoginNotice`, ref `pateat-login`) is offered mail whose subject holds a
word of signing in and one of a notice, with `subject`, `text` and
`authenticatedDomain`. It answers `handled` only when a sign-in that Pateat
reported to its service explains the notice, one notice for each sign-in, and
`not_applicable` otherwise. It has priority 5, after `kogane-login-notice` (3)
and the observer `kogane-card-use-notice` (4), so a login Kogane made stays
Kogane's. Owners come before the rules, so the `security-alert` rule notifies
only what no owner took.

Before adoption, the match was run over the subjects of the 3,802 live mails
received since 2026-11-11: it hit 612, all about signing in. Among them are a
few login codes and announcements, which Pateat's own subject check declines.

Known limits, told to the owner before the approval:

- Someone else's sign-in to the same site within about five minutes after a
  login by Pateat is closed in its place when the notice of Pateat's own login
  never comes or comes later. The mail stays in the archive.
- While Pateat's entrypoint fails, a notice goes to the rules as an
  [owner failure](routing-dispatch.md#owner-failures), which can take 15 to 20
  minutes. (Until 2026-12-31 it was notified as an owner failure instead.)

Adopted on 2026-12-28 at 18:09 UTC as rule set 82, a copy of 81 with this owner
added, written to D1 because the rule tools cannot add an owner. fumi names the
owner in `FUMI_ROUTING_RPC_OWNERS` since
[infra#913](https://github.com/risu729/infra/pull/913), deployed at 18:08 UTC.
The manifest's bytes were checked against the deployed Pateat Worker's code
before the adoption, and the first scheduled pass after it (18:11 UTC) read the
same bytes through the binding (`unchanged`).

The first real notices:

- Before Pateat's extension reported sign-ins, which it does since
  [0.9.0](https://github.com/risu729/pateat/pull/2529), two notices were offered
  on 2026-12-28 (Money Forward, OpenAI). Both were `not_applicable` within a
  second and notified as before.
- On 2026-12-29 the notices of two sign-ins by Pateat were `handled`, 2 seconds
  after receipt and without a notification: JRE ID at 04:33 UTC, from the
  owner's Chrome, and Luma at 05:24 UTC, from a fresh browser of
  [Lustret](https://github.com/risu729/lustret), in a trial the owner asked for.
- Slack is not confirmed. In the same trial Pateat signed in to a Slack
  workspace at 05:19 UTC, and Slack had mailed no notice five minutes later.

## Slack's sign-in codes

Decision (owner, 2027-01-02 04:45 UTC, on a card): the code that Slack mails
during a sign-in that the owner's sign-in Worker started is given to that
Worker, without a notification. Every other Slack code is told as before.

The owner `slack-sign-in` is the Worker `aikagi` of
[infra](https://github.com/risu729/infra/blob/main/docs/chat-sign-in.md)
(entrypoint `FumiOffer`, ref `slack-sign-in`), which signs the chat bridges in.
It is offered mail from Slack whose subject starts as Slack's confirmation-code
mail does in English or Japanese, with `to`, `signIn` and `authenticatedDomain`.
It answers `handled` only while one of its sign-ins waits for a code, for the
address of that sign-in, for a mail received after the sign-in began and with
Slack's authenticated domain, and `not_applicable` otherwise. It has priority 6,
the last, so a code that Pateat waits for stays Pateat's.

It uses a code's `display`, such as `ABC-123`. The `value` of that code is
`123`, because Slack's codes contain letters.

Known limits, told to the owner before the approval:

- A real Slack code that someone else requests for the same address during such
  a sign-in is taken in its place, and the sign-in fails. Nobody gains a code.
  The mail stays in the archive.
- While the Worker does not answer, the push of a Slack code comes up to about a
  minute late, and the mail goes to the rules as an
  [owner failure](routing-dispatch.md#owner-failures).

Adopted on 2027-01-02 at 05:11 UTC as rule set 91, a copy of 90 with this owner
added, written to D1 because the rule tools cannot add an owner. fumi names the
owner in `FUMI_ROUTING_RPC_OWNERS` since
[infra#968](https://github.com/risu729/infra/pull/968), deployed at 05:08 UTC.
The manifest (version 1.0.0) was compared with the deployed Worker's code before
the adoption, and the first scheduled pass after it (05:16 UTC) read the same
bytes through the binding (`unchanged`).

The first real code was `handled` on 2027-01-02 at 05:54 UTC, 3 seconds after
receipt and without a notification. Pateat was asked first and answered
`not_applicable`.

The Worker takes offers with and without the token, `requestSha256`,
`manifestSha256` and the `attempt` since
[infra#971](https://github.com/risu729/infra/pull/971), deployed at 05:41 UTC,
so [#814](https://github.com/risu729/fumi/issues/814) can drop them.

## Acceptance cases

Requested OTP is handled once; unrelated OTP falls through; expired request is
not accepted; two simultaneous offers cannot consume one request twice; a
timeout after commit reaches no later owner, and reaches the rules and the
classifier only once its status lookups are exhausted or it is 15 minutes old
([owner failures](routing-dispatch.md#owner-failures)); revoked adoption leaks
no payload; invalid rules cannot block the Gmail lane; plugin upgrade and
rollback remain reproducible.
