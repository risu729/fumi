# ADR 0020: Routing rules and the classifier prompt in D1, edited live over MCP

Status: accepted by the owner on 2026-12-12. Decision 3 is implemented
([fumi#421](https://github.com/risu729/fumi/pull/421), with an amendment to
[ADR 0015](0015-name-owners-once-and-trust-their-manifests.md)). Decision 1 and
the import of step 2 are implemented
([fumi#434](https://github.com/risu729/fumi/pull/434)), and the rule tools of
decision 2
([changing rules over MCP](../routing-dispatch.md#changing-rules-over-mcp)) and
its policy tools
([changing the policy over MCP](../routing-policy.md#changing-the-policy-over-mcp)).
The production import ran on 2026-12-12 at 07:47 UTC (rule set 10, policy 1).
Step 3 is implemented: the R2 readers and the import tool are removed
([fumi#442](https://github.com/risu729/fumi/pull/442)), the two R2 objects were
deleted on 2026-12-12 at 09:00 UTC after D1 was checked to hold the same
content, and the candidate and shadow code are removed with `routing_rule_usage`
and `explain_routing` reading the D1 rule sets
([reading rules over MCP](../routing-shadow.md#reading-rules-and-their-usage-over-mcp)).
Dropping the two empty shadow tables (a later release) and step 4 are not yet.
Amended on 2026-12-19: a rule set holds at most 128 rules instead of 32
([amendment](#amendment-2026-12-19-at-most-128-rules)). Amended on 2027-01-01:
the rows are compiled directly, once per isolate
([amendment](#amendment-2027-01-01-compile-the-rows-directly-and-once)), and a
rule change neither closes dispatch nor is refused while a row is `uncertain`
([amendment](#amendment-2027-01-01-rule-changes-never-close-dispatch)). Amended
on 2027-01-02: `mail:routing` alone reads and changes the configuration
([amendment](#amendment-2027-01-02-one-routing-scope)), each rule is stored once
per content instead of once per rule set
([amendment](#amendment-2027-01-02-each-rule-once-per-content)), and no client
is limited in the MCP Portal
([amendment](#amendment-2027-01-02-no-limits-in-the-mcp-portal)). The owner's
decisions:

- 2026-12-12 03:37 UTC, on a decision card: the rule MCP tools write the live
  dispatch configuration as a new revision and activate it, instead of the
  candidate (shadow) configuration, and MCP tools also read and write the live
  classifier policy, with revision records and a rollback tool. Reason: the
  owner's 2026-11-17 decision not to restrict Portal (MCP) tools inside fumi
  ([ADR 0003](0003-signed-notification-webhooks.md), Consequences); restrictions
  belong in Cloudflare Access and the MCP Portal.
- 2026-12-12 03:38 to 03:40 UTC: asked whether D1 is better than R2 for this,
  then that the configuration be normalized D1 tables rather than JSON blobs
  ("D1 should be properly structured; what is the merit of doing NoSQL-like
  things inside D1?"), and approved a sketch of rule sets, rules, policies and
  sender notes keyed by id instead of SHA-256 ("yes, do that").
- 2026-12-12 04:02 UTC, on a decision card: mail that already has a decided
  outcome is not routed again after a rule change (decision 3), rather than
  routing everything again or moving the cutoff on each write.
- 2026-12-12 04:52 UTC: "ok" to this design after an independent review against
  the code, including its three departures from the sketch: no `active` column,
  a classification cache key hashed over the policy's columns instead of
  `policy_id`, and the existing tool names kept.

Column names, the new tool names and the migration steps are the agent's, not
confirmed by the owner one by one.

Date: 2026-12-12

## Context

- **Where it lives today.** Two private R2 objects in the `fumi-mail` bucket:
  `config/routing-dispatch-v1.json` (revision, generation, enabled, destination,
  `notifyReceivedAfter`, and inside `routing.configJson` a JSON string holding
  `rules`, `fallback` and the owner adoptions, plus the pinned owner manifests)
  and `config/routing-policy-v1.json` (provider, model, instructions,
  `minimumConfidence`, `maxCallsPerDay`, `allowModelIgnore`, `linkSelection`).
  They are written by hand through the Cloudflare API and activated with
  `POST /api/admin/routing/activate`, or written by the owner-manifest pass of
  ADR 0015.
- **The MCP tools write a configuration nothing reads.** `propose_routing_rule`,
  `update_routing_rule` and `retire_routing_rule` write only the candidate
  `config/routing-shadow-v1.json`
  ([routing shadow](../routing-shadow.md#changing-candidate-rules-over-mcp)),
  which does not exist in production, so they fail with `configuration_absent`.
  `routing_shadow_decisions` holds 0 rows (2026-12-12 03:45 UTC), so
  `routing_rule_usage` has nothing to count. There is no MCP tool for the
  policy.
- **Two systems and three identities for one change.** A revision is an R2
  write, then a D1 update of `routing_dispatch_control`. Readers keep in step
  the R2 etag (conditional writes; the classifier's and link selection's "is the
  policy still current" checks), a SHA-256 of the whole artifact (the control
  row, the claim fences in `routing-dispatch.ts`, shadow decisions,
  `list_routing_rules`' `expected_` hash) and a SHA-256 of the policy (the key
  of `routing_classifications` and, until
  [#787](https://github.com/risu729/fumi/issues/787),
  `sms_routing_classifications`, shown by `explain_routing` and the mail page).
- **Readers.** Dispatch and its claim fences (`routing-dispatch.ts`), offers at
  ingress (`owner-ingress.ts`), the manifest pass and its candidate sync
  (`routing-owner-repin.ts`), rule listing and usage (`routing-rules.ts`), rule
  labels (`readRuleLabels` in `web-mail.ts` and `mail-read.ts`), the classifier
  (`routing-policy.ts`), link selection (`link-selection.ts`) and the
  mail-handling display (`mail-handling.ts`).
- **Every revision re-routed every mail** until fumi#421. A job whose `revision`
  was below the active one was routed again whatever its state (`j.revision<?`
  in the three stale-job queries), three sources per five-minute pass. On
  2026-12-12 03:45 UTC, with revision 9 active since 02:06 UTC, 65 jobs were at
  revision 9 and about 2,350 still at revisions 2 to 8 waiting for their turn.
  Mail received before `notifyReceivedAfter` ended ignored again, but mail that
  a rule or the classifier ignored after the cutoff was routed again under the
  new rules, so a rule change could wake the bot for mail that was days old, and
  a newly adopted owner was offered (or, for HTML-only mail, notified as an
  owner failure for) past mail. Live edits would add revisions often.
- **Moving to a revision closes dispatch until nothing is in flight.**
  `observe()` sets `accepting=0` as soon as a newer revision appears and moves
  only when no outbox row is `sending` or `uncertain`; while closed, ingress
  offers return `inactive`. A webhook row that becomes `uncertain` waits for a
  manual receipt (`manual_reconciliation_required`).

## Decision

### 1. Normalized D1 tables

Append-only: a write inserts new rows and never updates or deletes old ones, so
a mail decided under rule set 12 still points at the rules that decided it.
Column names below are the agent's proposal.

- `routing_rule_sets`: `id` (integer; it is the dispatch `revision`),
  `created_at`, `created_by` (principal id), `operation` (`propose`, `update`,
  `retire`, `rollback`, `settings`, `manifest`, `import`), `rule_id` (the rule
  concerned, or null), `rolled_back_to`, `enabled`, `generation`, `fallback`,
  `notify_received_after`, and the destination: `destination_id`,
  `destination_kind` (`webhook`, `https`, `service`, `rpc`), `destination_url`,
  `destination_offer_url`, `destination_status_url`, `destination_auth_ref`,
  `destination_service_ref`, `destination_timeout_ms`,
  `destination_offer_fields` (all null for owner-only dispatch).
  Since 2027-01-01 ([#799](https://github.com/risu729/fumi/issues/799)) a
  destination is a webhook only; the columns of the other kinds were dropped by
  migration 0082.
- `routing_rules`: `rule_set_id`, `rule_id`, `priority`, `match` (CEL text),
  `outcome` (CHECK on the allowed values), `category`, `urgent`, `label`,
  `added_at`, `changed_at`. Primary key (`rule_set_id`, `rule_id`). Every write
  copies the unchanged rules forward; evaluation order stays priority order, as
  today (the sketch had `position`).
- `routing_owners`: `rule_set_id`, `plugin_id`, `ref`, `priority`, `enabled`,
  `manifest_json`. The manifest stays the exact bytes the owner's binding
  returned, because ADR 0015 pins and trusts those bytes; it is the one stored
  JSON text, and nothing queries inside it. ADR 0015's owner shape and trust
  rules are unchanged.
- `routing_policies`: `id`, `created_at`, `created_by`, `operation`,
  `rolled_back_to`, `enabled`, `provider`, `model`, `instructions`,
  `minimum_confidence`, `max_calls_per_day`, `allow_model_ignore`,
  `link_selection_enabled`.
- `routing_sender_notes` (per-sender classifier notes keyed by `policy_id`)
  belongs to [ADR 0017](0017-track-what-is-still-owed-on-each-mail.md) and
  arrives with it, as do the outcome renames and the reason codes that replace
  `allow_model_ignore`.

**The newest row is in force** (the sketch had an `active` column). The
classifier uses the newest policy; dispatch moves to the newest rule set.
`routing_dispatch_control` keeps recording which set dispatch actually runs; an
`active` flag would be a second pointer that can disagree with it. A rollback is
a new row, so ids only grow.

**Identities.** Jobs and outbox rows keep `revision`, now a rule set id. The
control row keeps its `configuration_sha256` column (dropping it would break the
running Worker in the window where a migration is applied before the upload, ADR
0002), but its value becomes a SHA-256 of the rule set as built from its rows,
so the claim fences stay as they are. `destination_sha256` keeps its meaning
(destination and credential identity). The classification caches stay keyed by a
policy hash, computed over the policy's columns instead of the R2 bytes, so a
rollback to identical content still hits the cache and the two tables need no
rebuilt primary key (the sketch keyed it by `policy_id`; `explain_routing` and
the mail page show the policy id beside it). "Is the policy still current"
compares the newest policy id instead of the R2 etag.

**Bounds stay** as validation in code: at most 32 rules, the CEL subset and its
size limits, labels as today, instructions at most 24,000 characters,
`max_calls_per_day` 1 to 1,000, `minimum_confidence` 0.5 to 1, model `claude-*`.
A write builds the whole new set from the newest rows plus the change, runs the
same compile and checks the loader runs, then inserts it in one D1 batch. A
check that fails writes nothing.

### 2. MCP tools write the live configuration

Tool names are kept where they exist, so the Portal's aliases
(`fumi_propose_routing_rule` and so on) keep working.

| Tool | Does |
| --- | --- |
| `list_routing_rules` | The newest rule set (or `rule_set_id`): rules, owners, fallback, cutoff, destination id, whether dispatch runs it yet; and the last 20 rule sets (id, time, principal, operation, rule id) |
| `propose_routing_rule` | New rule set with one rule added |
| `update_routing_rule` | New rule set with one rule's fields replaced |
| `retire_routing_rule` | New rule set without that rule |
| `rollback_routing_rules` (new) | New rule set whose rules and fallback are copied from `to_rule_set_id`; owners, destination, cutoff and generation stay as now. Optionally routes again the decided mail that rules changed after `to_rule_set_id` ignored (see decision 3) |
| `update_routing_settings` (new) | New rule set with `enabled`, `fallback`, `notify_received_after` or the destination changed; a destination change takes the next generation by itself (not built: no tool changes the destination) |
| `get_routing_policy` (new) | The newest policy (or `policy_id`) and the last 20 policies |
| `update_routing_policy` (new) | New policy with the given fields replaced, the rest kept |
| `rollback_routing_policy` (new) | New policy copied from `to_policy_id` |

- **Conflict check.** Each write takes `expected_rule_set_id` or
  `expected_policy_id`, the newest id the caller read, and inserts the new set
  with the explicit id `expected + 1` as a plain insert. When another writer
  (another client, or the manifest pass, which writes rule sets the same way)
  took that id first, the primary key refuses the insert, the whole batch rolls
  back and the tool returns `configuration_conflict`. A conditioned
  `INSERT … SELECT` is not used, because matching no row does not abort a D1
  batch.
- **Moving to the new set.** A write never calls the activation route: that
  would clear a deliberate drain. It runs the same observation step a dispatch
  pass runs. When dispatch is paused, the set is stored and the result says
  `paused`. Otherwise:
  - A new set with the same generation and destination becomes active at once,
    without closing acceptance and without waiting for rows in flight: such a
    row was built for the same destination and credentials, and keeps its
    operation id. Implemented on 2026-12-24, with the
    [exploration test](../routing-dispatch.md#exploration-test) as the proof;
    until then a write moved only once no row was in flight. Since 2027-01-01
    acceptance never closes in such a step
    ([amendment](#amendment-2027-01-01-rule-changes-never-close-dispatch)).
  - A generation change (by hand; no tool makes one) keeps today's handoff:
    close, wait for rows in flight, then move.
- **Policy writes** are in force for the next classification.
- **Authorization unchanged** (until the
  [amendment of 2027-01-02](#amendment-2027-01-02-one-routing-scope)). The tools
  keep the existing scopes (`mail:routing` to read, plus `mail:routing:write` to
  write; the owner's principal holds both). No new gate is added, per ADR 0003.
  The descriptions keep asking for the owner's explicit instruction and keep
  `destructiveHint`, so a client can confirm.
- **The candidate goes.** `config/routing-shadow-v1.json`, its revision records
  under `config/routing-shadow-revisions/`, the shadow repair, the manifest
  pass's candidate sync and, one release later, the empty
  `routing_shadow_decisions` and `routing_shadow_scan` tables.
  `routing_rule_usage` evaluates the requested rule set against the stored
  metadata of recent live mail when asked (the router is a pure function), so it
  also covers a rule that was never applied to old mail. `explain_routing` reads
  the job's and the notification lane's `rule_id` and `revision`.

### 3. A new rule set does not route decided mail again (implemented)

- A job that is `ignored`, `complete` or `dead` keeps its outcome and the rule
  set that decided it
  ([decided mail under a new revision](../routing-dispatch.md#decided-mail-under-a-new-revision)).
  A new rule set routes new mail and jobs still `waiting` or `held`. Changed
  original bytes or a new extraction still route a mail again, as before. In
  code, a job of an older revision is stale only while it is `waiting` or
  `held`.
- A `waiting` job whose notification was already attempted keeps that
  notification and its classification under a new revision
  ([a notification already sent](../routing-dispatch.md#owner-failures)).
  Implemented on 2026-12-24; until then the rules were evaluated again, which
  left its `retry` row unclaimed, or held the job when the category changed, and
  the notification was lost.
- `notifyReceivedAfter` therefore stays where it is (2026-12-10T06:55:11.954Z)
  and is not moved on each write. Moving it earlier no longer uncovers mail that
  was already ignored as `received_before_cutoff`.
- A newly adopted owner, or an owner whose manifest now matches more mail, is
  offered only mail that arrives (or is still undecided) after the change, not
  past mail. This replaces ADR 0015's "past sources are routed again gradually"
  and the matching note in
  [owner failures](../routing-dispatch.md#owner-failures).
- Routing decided mail again stays possible: an `ignored` message with the
  existing admin retry (`POST /api/admin/routing/retry/mail_<id>`), and after a
  rollback, optionally, every job that a rule changed or added after
  `to_rule_set_id` ignored (found by the job's `rule_id` and `revision`).
- This also ends the re-route backlog that each manifest pin causes today, and
  the full scan no longer re-routes everything when its fingerprint (the
  revision) changes.

### 4. Migration order

1. **PR 1:** decision 3 alone, on today's R2 configuration (done: fumi#421).
2. **PR 2:** a migration creating the tables; readers read D1 once it holds a
   rule set and R2 until then, so a deploy never leaves dispatch or ingress
   offers (Kogane, Pateat) without configuration. An import
   (`POST /api/admin/routing/import`, also reachable as an MCP tool so a cloud
   session can run it) copies the live R2 objects into rule set 9 and policy 1
   (rule set 10 in production: revision 10 was active by the import) with the
   same revision, generation, destination and manifest bytes. In one batch it
   also rewrites the control row's `configuration_sha256` from the R2 hash to
   the D1 hash, conditioned on revision 9 and the old hash; it refuses unless
   the destination hash built from the rows equals the stored one. A pass that
   loaded R2 just before fails its claim fence and retries at the next pass. The
   MCP tools switch to D1 in the same PR. Hand-written R2 revisions are not
   allowed from this deploy on.
3. **PR 3:** remove the R2 fallback, the candidate and shadow code; usage and
   explain as in decision 2; then delete the two R2 objects (rule set 10 and
   policy 1 hold the same content). The shadow tables are dropped in a later
   release.
4. The outcome and state work then changes columns by migration (`leave`, the
   `review`/`hold` renames, `push`, the `channel` input) and adds
   `routing_sender_notes`
   ([ADR 0017](0017-track-what-is-still-owed-on-each-mail.md) item 20).

## Consequences

- **One atomic write.** A rule change is one D1 batch instead of an R2 write
  followed by a D1 update; no etags.
- **SQL instead of parsing.** Rule labels come from a join on the deciding
  rule's own revision (the notification lane's `revision` for a notification,
  the job's for an ignore), so a mail shows the label of the set that decided
  it. "When did this rule change, and who changed it" is a query.
- **Changes take effect at once.** A session that reads mail and holds these
  tools could be led by an injected instruction to add an ignore rule that hides
  alerts, and nothing holds the change for review. This follows the owner's
  choice. What remains: every write is a row with its principal and time;
  rollback is one call and can route the hidden mail again; the MCP Portal can
  turn the write tools off for a client that reads untrusted mail (for example
  the Grok routines) if the owner wants that.
- **Worker rollback.** From the first write after PR 2, a Worker version from
  before PR 2 sees R2 at revision 9 against a higher control revision, reports
  `stale` and dispatches nothing. Roll back no further than PR 2.
- **A notification already attempted is not re-planned** under new rules
  (decision 3).
- **Cost.** D1 holds at most 32 rule rows per write; 1,000 writes are about
  32,000 small rows, so no pruning is planned.
- **Replaces**, once implemented, the candidate-only rule changes of
  [routing shadow](../routing-shadow.md#changing-candidate-rules-over-mcp), the
  "re-evaluates every job" statement of
  [notification cutoff](../routing-dispatch.md#notification-cutoff), the "an
  administrator who changes the artifact by hand" steps of
  [owner manifest updates](../routing-dispatch.md#owner-manifest-updates), and
  ADR 0015's "past sources are routed again gradually".

## Alternatives

- **Keep R2, write the dispatch object from MCP.** Smallest change, but keeps
  the two-system write, the etag bookkeeping and whole-object parsing in every
  reader.
- **One D1 row per revision holding the whole JSON** (the first recommendation
  from the mail-state work). Atomic like the tables, but the database cannot
  check or query inside it, labels and history still need parsing, and the owner
  asked for normalized tables.
- **Move `notifyReceivedAfter` to the time of every write.** No code change, but
  it ignores mail received just before a write that no pass has routed yet
  (passes run every five minutes) and every `held` mail, including mail the
  owner asked to have classified late.
- **Keep re-routing everything on each revision.** Today's behavior; with live
  edits the backlog never clears, and a rule changed to notify wakes the bot for
  old mail.
- **Key the classification cache by `policy_id`** (the sketch). Misses on
  rollback to the same content and needs both cache tables rebuilt; the hash
  over columns avoids both.
- **Call the activation route from a write.** Clears a deliberate drain and
  starts a full scan; rejected in decision 2.

## Amendment 2026-12-19: at most 128 rules

Status: asked for by the owner on 2026-12-19 at 06:25 UTC
("please raise the limit on the number of rules"); the new number is the
agent's, not confirmed by the owner. Implemented in
[fumi#566](https://github.com/risu729/fumi/pull/566).

**Context.** Live rule set 73 holds 32 rules, the cap of decision 1 ("Bounds
stay"), and the cap was first reached on 2026-12-18 when a promotion rule was
added. A new ignore rule for another sender's promotions could not be added
without retiring one. The 32 was carried over from the R2 artifact, where the
whole configuration was one 64 KiB object; nothing in the D1 tables or the CEL
evaluation depends on it.

**Decision.** A rule set holds at most 128 rules (`ROUTING_LIMITS.rules`), and
the routing configuration JSON that the loader compiles is at most 128 KiB
(`ROUTING_LIMITS.configBytes`, also the bound of the dispatch artifact's
`configJson`) instead of 64 KiB. The whole dispatch artifact stays at most 256
KiB. A rule change that would exceed either byte bound fails with
`configuration_too_large` (the configuration bound used to surface as
`configuration_invalid`), so a set of long rules can stop before it reaches 128:
rules with expressions near the 2048-byte limit reach 128 KiB at about 70. Every
other bound stays: per expression 2048 bytes, 128 nodes and depth 16; 16 owners.

Measured on 2026-12-19: the 32 stored rules of rule set 73 take about 13 KB as
D1 rows, about 400 bytes a rule, so 128 such rules make a configuration of about
52 KB, well inside both bounds.

**Consequences.**

- Each mail is evaluated against at most 128 rules and 16 owners: 144 bounded
  predicates instead of 48. The subset has no loops or regular expressions, so
  the work per mail stays bounded. Measured by the PR review in Bun (not
  workerd, so approximate): one mail against 128 rules of today's size takes
  about 1 ms (about 2 ms for the densest allowed set), so `routing_rule_usage`,
  which evaluates up to 2,000 mails a call, takes up to about 4 s of CPU instead
  of about 1 s.
- Compiling the rule set grows with it: about 115 ms for 128 rules of today's
  size (about 190 ms for the densest set) against 35 to 50 ms for 32, measured
  the same way. It runs each time the dispatch configuration is loaded: once per
  received mail (owner offers), each dispatch pass, the push step, and twice per
  rule change. This is within the Workers CPU limit; caching the compiled router
  per rule set is the remedy if it ever matters.
- A rule change writes at most 128 rule rows; 1,000 writes are at most 128,000
  small rows, still no pruning.
- **Worker rollback.** A Worker from before this amendment refuses a stored rule
  set with more than 32 rules (or a configuration over 64 KiB) as invalid and
  dispatches nothing. Roll back past it only after the newest set is back to at
  most 32 rules.

**Alternatives.** Keep 32 and merge rules (for example one ignore rule per
category of promotion): the cap was what blocked the owner, and merged rules
lose the per-rule label and usage. Remove the count limit and keep only the byte
bounds: the count is the clearer error for a caller and bounds the work per mail
on its own.

## Amendment 2027-01-01: compile the rows directly, and once

Status: approved by the owner on 2027-01-01 at 16:42 UTC, as part of the plan
that includes [#771](https://github.com/risu729/fumi/issues/771).

**Context.** The reader of decision 1 turned the rows back into the JSON text of
the former R2 object, parsed that text, and compiled every rule again, on each
received mail, each dispatch pass and each push.

**Decision.**

- The rows are checked and compiled as they are. Only the text that the
  configuration SHA-256 is taken over keeps the shape of the R2 object, so the
  digests do not change and no rule set in force reads as `stale`.
- Each isolate keeps the configuration it compiled last, and asks D1 for the
  newest rule set's `id` and `created_at` before each use
  ([rule sets in D1](../routing-dispatch.md#rule-sets-in-d1)). Append-only rows,
  which decision 1 already requires, are what makes this safe.
- Old rule sets are still not pruned. `explain_routing` reads the set that
  decided a mail, a rollback may name any set, and 90 sets in the first three
  weeks are a few thousand small rows. Storing changes instead of copies is
  [#808](https://github.com/risu729/fumi/issues/808), which replaces any
  pruning.

## Amendment 2027-01-01: rule changes never close dispatch

Status: approved by the owner on 2027-01-01 at 17:53 UTC
([#785](https://github.com/risu729/fumi/issues/785), items 1 and 2; item 3 is
replaced by [#814](https://github.com/risu729/fumi/issues/814)).

**Context.** A rule set with the same generation already became active without
waiting for rows in flight, but in two D1 calls: the first set `accepting=0`,
the second set the new revision and `accepting=1`. An offer between them found
dispatch closed, and an error between them left it closed until the next pass.
The rule tools also still refused every change with `dispatch_uncertain` while a
row was `uncertain`, a rule from when such a row kept dispatch closed.

**Decision.**

- The observation step moves dispatch in one D1 batch. Among enabled sets, only
  a higher generation sets `accepting=0`, and it keeps today's handoff: dispatch
  stays closed until no row is `sending` or `uncertain`. A destination change
  without a higher generation is still refused as `stale`.
- The rule tools no longer look at `uncertain` rows, and the error
  `dispatch_uncertain` is gone. They never change the generation or the
  destination, so there is no change left for it to refuse. A hand-written set
  with a new generation is held back by the observation step itself.
- Unchanged: once a newer set is stored, no claim is made under the older one. A
  mail whose offer loaded the older set just before is offered by the next pass.

## Amendment 2027-01-02: no destination, and no closing by a generation

Accepted by the owner in [#806](https://github.com/risu729/fumi/issues/806), and
decided in [ADR 0032](0032-give-side-effects-one-plugin-registry.md), decision
14. A rule set no longer holds where notifications go, only
`notify_received_after`; null turns them off, which `update_routing_settings`
can now do. A newer rule set becomes active at once whatever its generation, and
dispatch is fenced by the ID of the rule set, which never changes once stored.
`generation` stays because owners are still sent it
([#814](https://github.com/risu729/fumi/issues/814)) and because it is how an
operator lets an offer be repeated under a new binding identity. The unread
columns go with [#902](https://github.com/risu729/fumi/issues/902).

## Amendment 2027-01-02: one routing scope

Owner, 2027-01-02 04:46 UTC, on a decision card: retire `mail:routing:write`
into `mail:routing`
([#789](https://github.com/risu729/fumi/issues/789)), and remove it from the
production `MAIL_GRANTS` together with `sms:read` and `mail:events`
([#877](https://github.com/risu729/fumi/issues/877)).

- **Why.** The rule and policy tools needed both scopes, while the HTTP admin
  routes that activate, drain, retry and record a receipt needed only
  `mail:routing`, so `mail:routing` was never read-only. One principal exists,
  the owner's sign-in, and it held both. What one client may use is set in the
  MCP Portal.
- **What it gives up.** A grant can no longer read the rules over MCP without
  being able to change them, an `ignore` rule and the classifier's instructions
  included. The Portal limits only clients that come through it, so a principal
  that calls `/mcp` directly with `mail:routing` can do both.
- **Not chosen:** requiring `mail:routing:write` on the changing HTTP routes
  too, a real split that no principal uses.

## Amendment 2027-01-02: each rule once per content

Status: chosen by the owner on 2027-01-02 at 08:58 UTC ("I see. Do that"), after
asking which shape is the best one when the work of changing the code does not
count ([#808](https://github.com/risu729/fumi/issues/808)). The table and column
names and the order of the migration are the agent's.

**Context.** Every change copied all unchanged rules and adopted plugins to the
new rule set, and every policy change all sender notes. Measured in production
on 2027-01-02: 82 rule sets held 2,184 rule rows and 269 plugin rows with 77 and
10 different contents, and 13 policies held 117 note rows with 15. It cost
little, about 735 KB of a 917 MB database, so the reason for the change is the
shape of the data and not its size: a copy does not say what changed.

**Decision.**

- `routing_rule_versions`, `routing_owner_versions` and
  `routing_sender_note_versions` replace `routing_rules`, `routing_owners` and
  `routing_sender_notes`. A row is one content of one rule, plugin or note, with
  the first and the last rule set (or policy) it is part of. The last one is
  NULL while the row is part of the newest. For example `gaishi-scout` had three
  contents: one in the rule sets 22 to 39, one in 40 to 77 and one since 78.
- A change stores the new rule set's own row, sets the last ID of the rows that
  it changes or removes, and inserts what it changes or adds. Nothing else of a
  stored row ever changes, so an older rule set always reads as it was stored,
  which decision 1, the configuration kept per isolate and `explain_routing`
  rely on.
- `routing_rule_sets` and `routing_policies` keep one row per write: they record
  who changed what and when, and their newest ID is still the fence of every
  write and dispatch.
- Old rule sets are kept without a limit, as before.

**Consequences.** Any rule set is one query, and the history of a rule is its
own rows. Nothing in the schema stops two rows of one rule from overlapping in
older rule sets; a unique index allows only one in the newest, and one function
(`versionStatements`) writes them all.

**Migration.** Migration 0097 fills the new tables from the copies and stops if
any rule set or policy would read differently. Views with the old names, and
triggers behind them, let the Worker of before it keep writing copies, so it
could run while the migration applied and could be rolled back to. Migration
0098 drops these and the old tables, so a rollback cannot go past
[#942](https://github.com/risu729/fumi/pull/942).

**Alternatives.**

- **The newest state and a log of changes**, as #808 first proposed. An older
  rule set has to be computed by undoing one change after another, and the log
  and the newest state can disagree.
- **Keep the copies.** Simplest to write, and the size does not matter for
  years.
- **Keep the copies and delete old rule sets.** Loses rollback targets and the
  record of what decided a mail.

## Amendment 2027-01-02: no limits in the MCP Portal

Owner, 2027-01-02 10:12 and 10:32 UTC: for the MCP servers we build, such as
fumi, tools are not turned on or off in the MCP Portal, and a server is not
designed around that. A permission that needs a limit is limited upstream, here
in fumi, and at present no single client is limited. The rule for every project,
with the one for third-party servers, is in the
[handbook](https://github.com/risu729/handbook/blob/main/development/mcp-permissions.md).

This replaces what this ADR says about the Portal: that restrictions belong
there (the decision of 2026-12-12 03:37 UTC), that it can turn the write tools
off for a client that reads untrusted mail (Consequences), and that what one
client may use is set there
([one routing scope](#amendment-2027-01-02-one-routing-scope)). `mail:routing`
stays one scope for reading and changing the rules and the policy.

## Amendment 2027-01-02: one tool for rule changes

The owner chose on 2027-01-02 to merge fumi's overlapping MCP tools
([#796](https://github.com/risu729/fumi/issues/796),
[which tools there are](../agent-mail.md#which-tools-there-are)).
`change_routing_rules` replaces `propose_routing_rule`, `update_routing_rule`
and `retire_routing_rule`: one call adds, updates and removes several rules, as
one new rule set or not at all. Its rule set has the operation `change` when it
changed more than one rule. The old names stopped working in the same release,
so "tool names are kept" above no longer holds. The other tools, the conflict
check and the rollback are as decided.
