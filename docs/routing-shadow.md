# Routing rules and the CEL router

Status: the bounded routing library that dispatch runs
([routing dispatch](routing-dispatch.md)), and the MCP tools that read the rule
sets and their usage. The scheduled shadow pass that once evaluated a candidate
configuration was removed on 2026-12-12 ([the shadow](#the-shadow-removed)). No
production configuration or private rules are included.

## Administrator and owner boundary

`compileShadowRouter(configuration, published)` validates administrator-owned
rules, adoptions and fallback and owner manifest snapshots. Configuration and
manifests must never come from mail, retrieved documents, or model output. A
snapshot is `{json}`: the manifest bytes exactly as the owner's deploy-time
binding returned them
([ADR 0015](adr/0015-name-owners-once-and-trust-their-manifests.md)). The
binding, not the bytes, authenticates the owner. This module performs no network
request.

The strict manifest v1 contract contains `schemaVersion: 1`, `pluginId`,
`version`, `protocol: "fumi-offer-v1"`, `mode`, `inputFields`, optional
`offerInputFields`, `capabilities: ["offer"]`, and a CEL `match` expression.
`inputFields` name at most five of `subject`, `from`, `to`, `hasAttachments` and
`channel`; a manifest is evaluated for an SMS only when it lists `channel`
([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md)), and must then
also request `channel` as an offer field. For an SMS, `from` is the number the
phone reported, which anyone can choose; a manifest that reads `channel` guards
its mail-only clauses with `channel == "mail" && ...`. Owners publish and
maintain these exact bytes.

An adoption names its owner once: `{pluginId, ref, priority, enabled}` and
nothing else. `ref` names the deploy-time RPC binding (`default` or a named RPC
owner, see
[routing dispatch](routing-dispatch.md#private-configuration)); a
manifest or a message never selects it, and no two adoptions share one. The
manifest is the only grant: the version, SHA-256, `inputFields` and offer fields
come from the pinned snapshot, and no second list repeats them. The
manifest's `mode` is `exclusive`, or `observer` for a plugin that is given
[copies](routing-dispatch.md#observers); an observer may not read `channel` or
request `signIn`. Every adoption needs its manifest, even
while disabled. The configuration fingerprint covers
`[pluginId, manifestSha256]` of each adopted owner, so new manifest bytes are a
new configuration. Duplicate plugin IDs, references, rule IDs and field lists
are rejected. A disabled adoption is never evaluated. Revocation requires
replacing the compiled snapshot in the eventual caller; an old snapshot is not a
live grant store. Invalid configuration rejects the whole compilation with a
generic error and cannot become an empty set of successful matches. Error text
excludes private expressions, addresses and configuration values.

Administrator configuration also contains `schemaVersion: 1`, `rules`, and
`fallback`. Each ordinary rule has `id`, `priority`, `match`, and `outcome`.
Symbolic outcomes are `notify`, `leave`, `ignore`, and `unresolved`
([routing dispatch: outcomes](routing-dispatch.md#outcomes)). None names an
external account or destination. Lower numeric priority wins; equal
priorities use binary ID order. Specialist candidates are ordered independently
before ordinary fallback. An observer candidate never consumes the exclusive
lane, and one whose expression fails to evaluate is no match, where an exclusive
owner's holds the decision.

## CEL implementation and bounds

The evaluator is pinned to `@bufbuild/cel@0.6.2` and its locked dependencies.
Buf's [CEL-ES](https://github.com/bufbuild/cel-es) is an independent ECMAScript
CEL implementation, currently beta, rather than a Google-maintained JavaScript
runtime. The [CEL language](https://cel.dev/overview/cel-overview) uses
parse/check/evaluate phases. fumi parses at configuration compilation, validates
the supported AST and types itself, and uses Buf's reusable evaluation plan.
This does not claim support for the full CEL specification or for arbitrary
upstream CEL programs.

Supported inputs are flat `subject`, `from`, `to` strings and `hasAttachments`
boolean; owners may also read `channel`, and ordinary rules `channel`,
`authDomain`, `recipient`, `dmarc` and `receivedAt`. All but `authDomain`,
`dmarc` and `receivedAt` describe normalized message metadata, not verified
sender identity. A subject or address match cannot establish an active OTP
request or authorize an action. `authDomain` is the From domain when
Cloudflare's verdict at receipt authenticates it, the same value owners get as
`authenticatedDomain` ([sender authentication](dkim.md)), and empty otherwise
and for SMS ([ADR 0017](adr/0017-track-what-is-still-owed-on-each-mail.md) item
9). Routing reads it from the original's header only when a rule names it, keeps
it in `routing_auth_domains` (migration 0049) for those bytes, and holds the
mail (`auth_domain_unavailable`) when the original cannot be read. A rule that
decides by sender should name `authDomain`, because `from` can be forged. A rule
is evaluated for an SMS only when it names `channel`. `receivedAt` is when fumi
received the message, read only as a time of day
([time of day](routing-dispatch.md#changing-rules-over-mcp)).

The spam signals of [ADR 0021](adr/0021-flag-and-close-spam.md) (decisions 1 and
2): `recipient` is the address the mail was delivered to, lowercase, from the
receipt tied to the original's bytes (the envelope recipient); it is empty for
mail Gmail relayed back, whose envelope recipient is fumi's own, for an SMS and
without a trusted receipt. `dmarc` is the result word of Cloudflare's single
`dmarc` result (`pass`, `fail`, `none`, ...), empty when there is none or more
than one, or when Cloudflare's field ends its run of fields (a sender's folded
text could join it). A sender can therefore make `dmarc` empty, never `pass`: a
rule should test `dmarc == "pass"` or `dmarc != "pass"`, not `dmarc == "fail"`.
`dmarc` is read and kept with `authDomain` (migration 0053 adds `dmarc` and
`spam_score` to `routing_auth_domains`; a row written before them is read
again), so a rule naming either reads the original. No body, attachment bytes,
headers, object references, secrets, tools or other host functions are exposed.
Owner activations contain only explicitly granted fields.

The supported CEL subset is booleans, double-quoted string literals, declared
field identifiers, parentheses, `!`, `&&`, `||`, `==`, `!=`, and string
`contains`, `startsWith`, `endsWith`. An ordinary rule may also compare
`receivedAt.timeIn("<time zone>")`, a host method that gives `HH:MM`, with
an `HH:MM` literal by `==`, `!=`, `<`, `<=`, `>` or `>=`; no other value has an
order, and `receivedAt` has no other use. AST validation enforces operand types
and boolean results. Macros, collections, indexing, property selection, regex,
arithmetic, conversions, timestamps, optional types and arbitrary functions are
rejected. Double unary negation, comments, single-quoted, triple-quoted and raw
strings are outside this deliberately narrow contract. String escapes are
limited to `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t` and `\uXXXX`, which mean the
same in JSON and CEL; JSON's `\/` is rejected because the CEL parser keeps it as
two characters. The CEL parser also rejects `\uD800` to `\uDFFF`, including a
JSON surrogate pair, so a character outside the Basic Multilingual Plane is
written directly. A string literal directly followed by `"` is rejected, so the
token check and the CEL parser always split string literals the same way.

Before parsing, a token allowlist limits expression UTF-8 bytes to 2048, nesting
to 16 and tokens to 384. AST checking then limits nodes to 128 and depth to 16.
This prevents using rejected macros to expand arbitrary programs during parsing.
Configuration is at most 128 KiB; each manifest at most 8 KiB; there are at most
16 plugins and 128 ordinary rules (32 until 2026-12-19, see
[ADR 0020](adr/0020-live-routing-configuration-in-d1.md#amendment-2026-12-19-at-most-128-rules)).
Each mail string is at most 4096 UTF-8 bytes. With no loops or regex in the
subset, and no string construction but the five characters of `timeIn`, each
decision has a fixed upper bound of 144
predicates with at most 128 AST nodes each over bounded strings. This is a
structural operation/input bound, not a hard millisecond deadline or a promise
about elapsed time under platform contention. A promise race cannot cancel
synchronous CEL execution; the library does not pretend to impose such a
timeout. `timeoutMs` is an adoption contract for a future asynchronous owner
adapter only.

Synthetic tests run this exact package inside local workerd, including Japanese
text, malformed input, forbidden constructs, parser/AST/aggregate bounds and
repeated maximum-sized fields. Worker runtime tests establish local
compatibility; they do not establish deployed routing activation or production
delivery.

## Shadow output and claim semantics

`router.evaluate(metadata, provenance)` returns `configurationSha256`, evaluator
version, ordered matching candidates with manifest version/digest, and the first
ordinary rule outcome or default fallback. The configuration hash covers the
evaluator version and validated administrator snapshot, including owner digests.
Config whitespace is immaterial; owner manifest whitespace changes its exact
pin. The result contains no message fields or handler endpoints and always has
`dispatchAllowed: false`: dispatch acts on it under its own fences, and
`routing_rule_usage` only counts it.

Provenance is a separate trusted argument from archive/source metadata, never a
header or model inference. `historical` returns `historical_suppressed` before
rule evaluation, with no candidate or selected ordinary rule. Invalid metadata
and evaluation failures are explicit nonactionable statuses, never successful
claims.

`shadowClaimState` is a pure protocol simulator for exclusive candidates, not a
receipt verifier or owner handler. A match starts at `awaiting_claim`. A durable
`handled` receipt stops the lane. Only `not_applicable` advances to the next
owner and eventually ordinary fallback. `retryable_error` and `rejected` hold
the lane; timeout, connection loss or malformed reply must be supplied as
`uncertain` and never cause fallback. Results in a different owner order hold
the lane. Observers cannot claim the exclusive lane. Every path remains
shadow-only.

[Routing dispatch](routing-dispatch.md) adds what acting on a decision needs:
authenticated owner adapters, owner claims and receipts, stable operation
identities, bounded retries, a durable outbox and the destination generation
fence. Gmail forwarding and raw archival remain separate lanes.

## The shadow (removed)

From 2026-11-22 until 2026-12-12 a scheduled pass, `repairRoutingShadow`,
evaluated a candidate configuration (the fixed private R2 object
`config/routing-shadow-v1.json`) on live mail and stored the results in
`routing_shadow_decisions` (migration `0009_routing_shadow.sql`, five sources
per pass, with a scan cursor in `routing_shadow_scan`). The candidate was never
present in production, so the tables stayed empty.
[ADR 0020](adr/0020-live-routing-configuration-in-d1.md) removed the pass, the
candidate and its revision records `config/routing-shadow-revisions/` on
2026-12-12: the rule tools change the live rule set in D1, and
`routing_rule_usage` evaluates any stored rule set on demand instead. The two
empty tables stay until a later release drops them.

## Reading rules and their usage over MCP

Status: implements the read-only part of
[#145](https://github.com/risu729/fumi/issues/145) (items 1, 3 and 4) on
2026-11-22 07:47 UTC, reworked for the rule sets in D1 on 2026-12-12
([ADR 0020](adr/0020-live-routing-configuration-in-d1.md) decision 2). Changing
rules is described in
[changing rules over MCP](routing-dispatch.md#changing-rules-over-mcp). The tool
names, the reuse of `mail:routing` and returning rule `match` expressions to
`mail:routing` principals were approved by the owner on 2026-11-22.

Three MCP tools read the stored rule sets and decisions. They need the
`mail:routing` grant, the operator scope of the `/api/admin/routing/*` routes
([routing dispatch](routing-dispatch.md)). `mail:read`, `mail:send` and the
other mail scopes do not grant them, and the tools are not listed for a
principal without `mail:routing`. All three are read-only and call no plugin,
model or webhook.

| Tool                 | Returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_routing_rules` | The newest rule set, or `rule_set_id`: its id, time, principal and operation, rules with `id`, `priority`, `match`, `outcome`, `category`, `urgent`, `label`, `push`, `suppresses_push_only_rules`, `spam`, `expires_at`, `expired`, `added_at`, `changed_at`, owners, fallback, `fallback_suppresses_push_only_rules`, cutoff, destination id, generation, `enabled`, `activated`, router SHA-256 and the newest 20 rule sets                                               |
| `routing_rule_usage` | The newest rule set, or `rule_set_id`, evaluated on the stored metadata of recent live mail: per-rule match count, first and last matched receipt time, sample `mail_` IDs and unmatched rules over a window; plugin candidates, mail it could not evaluate, classifier outcomes by category and dispatch states                                                                                                                                                             |
| `explain_routing`    | For one `mail_` ID, or one `sms_` ID: the deciding rule, plugin or classifier outcome with the rule set revision it was decided under, the dispatch and classification rows behind it, `expiring_rules`: that rule set's rules with an expiry, each with `applied` ([rule expiry](routing-dispatch.md#changing-rules-over-mcp)), and `expiring_sender_notes`, the same for the sender notes of the policy that classified it ([note expiry](routing-policy.md#sender-notes)) |

When `suppresses_push_only_rules` is true, mail the rule decides loses even
higher-priority push-only requests. Set `push: true` on that `ignore` rule to
request Web Push with or without a push-only match. The
[login code example](routing-dispatch.md#keeping-web-push-when-triage-ignores-mail)
shows both settings. If the fallback decides instead,
`fallback_suppresses_push_only_rules` is true for `ignore`, false for other
outcomes and null without a readable set.

Exposure. `match` expressions can contain private addresses. These tools are the
only path that returns rule bodies, and they return them only to an
authenticated `mail:routing` principal, whose MCP client then holds them in its
context. They are never logged: the tools write no log line, their errors are
fixed codes, and the existing generic configuration errors still exclude
expressions. Destination URLs, owner adapters, credentials and owner manifest
bodies are not returned. Give `mail:routing`, which also changes the rules, only
to an owner or operator principal; a notification receiver that reads mail needs
`mail:read`, not `mail:routing`.

Rule sets. Each change is a new row in `routing_rule_sets`
([rule sets in D1](routing-dispatch.md#rule-sets-in-d1)); the newest is the one
in force. `activated` is true only for the newest set while it is enabled and
the `routing_dispatch_control` row has accepted its revision and digest, and
`null` when that row could not be read. `configuration_sha256` is the router
hash above. A rule's `added_at` and `changed_at` come from the rule rows and are
`null` for a rule that existed before the rule sets moved to D1. The first id of
`rule_sets` is the `expected_rule_set_id` of the next change. `status` is
`configured`, `absent` (no rule set is stored), `not_found` (no rule set has
`rule_set_id`), `unreadable` (the stored rows are invalid; a retry returns the
same until a new set replaces them) or `unavailable` (D1 could not be read; a
later retry may succeed). Only `configured` returns rules or a SHA-256, and
`routing_rule_usage` counts no rule otherwise.

Usage. The rule set's router runs now on the stored metadata of each live mail
of the window (`email_routing`, `notify_events = 1`, raw object present), as
dispatch would on that mail: `from`, `to`, `subject` and attachment presence
from the current `mime-v1` extraction, bounded the same way. A rule never
applied to that mail, such as one just added or one of an older rule set, is
counted as well. Historical and imported mail is never counted, nor SMS. Matched
times are the messages' `received_at`. A message with no rule match counts as
`default_matches`. Under `not_evaluated`, `processing_failed` counts mail whose
`mime-v1` processing job failed without a complete current extraction (dispatch
notifies it as a failure, never by a rule), `extraction_pending` other mail with
no complete extraction of its current bytes yet, `auth_domain_unread` mail whose
`authDomain` and `dmarc` are not stored yet (counted only when a rule names one;
they are read from `routing_auth_domains`, and each call reads and stores up to
50 missing ones from their originals, five at a time, since mail decided before
such a rule is not routed again), and `invalid_metadata` or `evaluation_error`
stored metadata the router refuses (dispatch holds such mail). Classifier
outcomes come from `routing_classifications.result_json`, grouped by state,
outcome, category and evidence code, one row per message and policy. Dispatch
states come from `routing_dispatch_jobs` and the outbox lanes.

Bounds. Raw keys are `ingest/<UTC receipt day>/<id>/raw.eml` for live and
imported mail, and every table read here has a primary-key or unique index that
starts with `raw_key`. Each source is one descending range scan of that index
from the window's first day, newest day first, with no sort. `window_days` is 1
to 90 (default 30) whole UTC days ending today. `max_decisions` caps the rows
each scan returns at 1 to 2,000 (default 2,000); one extra row is read to detect
truncation. The mail scan reads, and skips, the window's historical and imported
sources, so the rows it reads grow with those, never past the window. Each
scanned mail costs one router evaluation, at most 48 bounded predicates
([CEL implementation and bounds](#cel-implementation-and-bounds)). Within one
UTC day the index orders rows by ID, not by time. When `truncated` is true, the
counts cover only the scanned rows, `oldest_scanned_received_at` says how far
they reach (rows of that oldest day may be left out), and
`unmatched_covers_window` is `false`: an unmatched rule then had no match among
the scanned mail, not necessarily in the whole window. It is also `false` while
any mail counts as `extraction_pending` or `auth_domain_unread`, since that mail
may match a rule later. A test checks `EXPLAIN QUERY PLAN` for every scan.

Explanation. Since migration 0035 (2026-12-11) dispatch stores the rule that
decided a source: on the job for an outcome without a notification, on the
`action` lane for one with it. `explain_routing` reports such a decision as
`rule` with that ID, and lists each lane's `rule_id`, `attempts` and, for an
owner lane, the `manifest_version` of its offer. `revision` is the id of the
rule set the decision was made under; `list_routing_rules` with that
`rule_set_id` shows that set's rules, for sets stored since ADR 0020 (rule set
10 on). A static-rule decision without a stored rule, made before migration
0035, is `rule_or_default` with a `null` rule ID: the rules are not evaluated
again for it. A handled owner lane reports `plugin`, a `model_*` evidence code
reports `classifier`, and other held states report `unresolved` with their fixed
reason. Mail without a dispatch job is `not_evaluated`. From an outbox payload
only the symbolic classification is read, never granted mail input. The mail
lookup by ID is the same as `read_email`'s. An SMS is looked up in
`sms_messages`; it is always `live`.

Trust boundary. Inputs are a rule set id, bounded integers and a `mail_` or
`sms_` ID. Mail content and model output cannot widen what is returned: stored
classification JSON is parsed with a closed schema, and a value outside it is
reported as unreadable rather than passed through; stored mail metadata is only
evaluated, never returned.

## Changing candidate rules over MCP

Replaced on 2026-12-12 by
[ADR 0020](adr/0020-live-routing-configuration-in-d1.md): the rule tools write
the live rule set in D1
([changing rules over MCP](routing-dispatch.md#changing-rules-over-mcp)). From
2026-11-22 ([#145](https://github.com/risu729/fumi/issues/145) item 2) until
then they wrote only the candidate artifact, with an R2 conditional write and a
revision record per change; the candidate was never present in production, so
they returned `configuration_absent`.
