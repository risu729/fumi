# Bounded routing shadow foundation

Status: bounded routing library and scheduled shadow persistence adapter. No
notification, model call, plugin handler call, manifest fetch, or dispatch is enabled.
Absent administrator configuration disables the adapter. No production configuration
or private rules are included.

## Administrator and owner boundary

`compileShadowRouter(configJson, published)` validates administrator-owned JSON and
owner manifest snapshots. Configuration and manifests must never come from mail,
retrieved documents, or model output. A snapshot is `{json}`: the manifest bytes exactly
as the owner's deploy-time binding returned them
([ADR 0015](adr/0015-name-owners-once-and-trust-their-manifests.md)). The binding, not
the bytes, authenticates the owner. This module performs no network request.

The strict manifest v1 contract contains `schemaVersion: 1`, `pluginId`, `version`,
`protocol: "fumi-offer-v1"`, `mode`, `inputFields`, optional `offerInputFields`,
`capabilities: ["offer"]`, and a CEL `match` expression. `inputFields` name at most five
of `subject`, `from`, `to`, `hasAttachments` and `channel`; a manifest is evaluated for
an SMS only when it lists `channel`
([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md)), and must then also
request `channel` as an offer field. For an SMS, `from` is the number the phone
reported, which anyone can choose; a manifest that reads `channel` guards its mail-only
clauses with `channel == "mail" && ...`. Owners publish and maintain these exact bytes.

An adoption names its owner once: `{pluginId, ref, priority, enabled}` and nothing
else. `ref` names the deploy-time RPC binding (`default` or a named RPC owner, see
[routing dispatch](routing-dispatch.md#private-administrator-artifact)); a manifest or a
message never selects it, and no two adoptions share one. The manifest is the only
grant: the version, SHA-256, `inputFields` and offer fields come from the pinned
snapshot, and no second list repeats them. An adopted manifest must have `mode:
"exclusive"`. Every adoption needs its manifest, even while disabled. The configuration
fingerprint covers `[pluginId, manifestSha256]` of each adopted owner, so new manifest
bytes are a new configuration. Duplicate plugin IDs, references, rule IDs and field
lists are rejected. A disabled adoption is never evaluated. Revocation requires
replacing the compiled snapshot in the eventual caller; an old snapshot is not a live
grant store. Invalid configuration rejects the whole compilation with a generic error
and cannot become an empty set of successful matches. Error text excludes private
expressions, addresses and configuration values.

Administrator configuration also contains `schemaVersion: 1`, `rules`, and `fallback`.
Each ordinary rule has `id`, `priority`, `match`, and `outcome`. Symbolic outcomes are
`notify`, `leave`, `ignore`, and `unresolved`
([routing dispatch: outcomes](routing-dispatch.md#outcomes)); a stored `review`, the
name before ADR 0017, is read as `notify` and evaluates as `notify`. None names an
external account or destination.
Lower numeric priority wins; equal priorities use binary ID order. Specialist
candidates are ordered independently before ordinary fallback. The router still
labels an observer candidate, which never consumes the exclusive lane, but no observer
manifest can be adopted.

## CEL implementation and bounds

The evaluator is pinned to `@bufbuild/cel@0.6.2` and its locked dependencies. Buf's
[CEL-ES](https://github.com/bufbuild/cel-es) is an independent ECMAScript CEL
implementation, currently beta, rather than a Google-maintained JavaScript runtime.
The [CEL language](https://cel.dev/overview/cel-overview) uses parse/check/evaluate
phases. fumi parses at configuration compilation, validates the supported AST and
types itself, and uses Buf's reusable evaluation plan. This does not claim support
for the full CEL specification or for arbitrary upstream CEL programs.

Supported inputs are flat `subject`, `from`, `to` strings and `hasAttachments` boolean.
They describe normalized message metadata, not verified sender identity. A subject
or address match cannot establish an active OTP request or authorize an action.
No body, attachment bytes, headers, object references, secrets, tools or host
functions are exposed. Owner activations contain only explicitly granted fields.

The supported CEL subset is booleans, double-quoted string literals, declared field
identifiers, parentheses, `!`, `&&`, `||`, `==`, `!=`, and string `contains`,
`startsWith`, `endsWith`. AST validation enforces operand types and boolean results.
Macros, collections, indexing, property selection, regex, arithmetic, conversions,
timestamps, optional types and arbitrary functions are rejected. Double unary
negation, comments, single-quoted, triple-quoted and raw strings are outside this
deliberately narrow contract. String escapes are limited to `\"`, `\\`, `\b`, `\f`,
`\n`, `\r`, `\t` and `\uXXXX`, which mean the same in JSON and CEL; JSON's `\/` is
rejected because the CEL parser keeps it as two characters. The CEL parser also
rejects `\uD800` to `\uDFFF`, including a JSON surrogate pair, so a character outside
the Basic Multilingual Plane is written directly. A string literal directly
followed by `"` is rejected, so the token check and the CEL parser always split
string literals the same way.

Before parsing, a token allowlist limits expression UTF-8 bytes to 2048, nesting to
16 and tokens to 384. AST checking then limits nodes to 128 and depth to 16. This
prevents using rejected macros to expand arbitrary programs during parsing.
Configuration is at most 64 KiB; each manifest at most 8 KiB; there are at most
16 plugins and 32 ordinary rules. Each mail string is at most 4096 UTF-8 bytes.
With no loops, regex or string construction in the subset, each decision has a fixed
upper bound of 48 predicates with at most 128 AST nodes each over bounded strings.
This is a structural operation/input bound, not a hard millisecond deadline or a
promise about elapsed time under platform contention. A promise race cannot cancel
synchronous CEL execution; the library does not pretend to impose such a timeout.
`timeoutMs` is an adoption contract for a future asynchronous owner adapter only.

Synthetic tests run this exact package inside local workerd, including Japanese
text, malformed input, forbidden constructs, parser/AST/aggregate bounds and
repeated maximum-sized fields. Worker runtime tests establish local compatibility;
they do not establish deployed routing activation or production delivery.

## Shadow output and claim semantics

`router.evaluate(metadata, provenance)` returns `configurationSha256`, evaluator
version, ordered matching candidates with manifest version/digest, and the first
ordinary rule outcome or default fallback. The configuration hash covers the
evaluator version and validated administrator snapshot, including owner digests.
Config whitespace is immaterial; owner manifest whitespace changes its exact pin.
The result contains no message fields or handler endpoints and always has
`dispatchAllowed: false`. Callers may store this private result with their own
trusted event identity. The scheduled adapter persists private, rebuildable results
in the migration-defined `routing_shadow_decisions` table.

Provenance is a separate trusted argument from archive/source metadata, never a
header or model inference. `historical` returns `historical_suppressed` before rule
evaluation, with no candidate or selected ordinary rule. Invalid metadata and
evaluation failures are explicit nonactionable statuses, never successful claims.

`shadowClaimState` is a pure protocol simulator for exclusive candidates, not a
receipt verifier or owner handler. A match starts at `awaiting_claim`. A durable
`handled` receipt stops the lane. Only `not_applicable` advances to the next owner
and eventually ordinary fallback. `retryable_error` and `rejected` hold the lane;
timeout, connection loss or malformed reply must be supplied as `uncertain` and
never cause fallback. Results in a different owner order hold the lane. Observers
cannot claim the exclusive lane. Every path remains shadow-only.

Future activation still needs authenticated adapters, atomic owner claims and
receipt lookup, stable event/operation identities, bounded retries, a durable
outbox, and the active-destination generation fence. Gmail forwarding and raw
archival remain separate lanes. Private inbox policy, thread/case-state checks,
acknowledgements and urgent escalation are not ported by this foundation.

## Scheduled persistence and private configuration

`repairRoutingShadow(env)` reads only the fixed private R2 object
`config/routing-shadow-v1.json`. Its strict JSON shape is `schemaVersion: 1`,
`configJson` (a string containing administrator configuration), and `manifests` (an
array of `{json}`). Provisioning this object is an explicit administrator action outside
this change. Only the administrator and fumi's owner manifest pass may write that key
(the rule change tools did until 2026-12-12); each manifest comes from the owner's own
binding. When the pass pins an adopted owner's new bytes in the dispatch artifact, or
finds the candidate holding other bytes than the pinned ones the owner still returns, it
replaces that owner's snapshot in the candidate (if the candidate adopts it) with a
revision record whose `operation` is `manifest`, `ruleId` the plugin ID and
`principalId` `system:owner-manifest`, rule times carried forward
([owner manifest updates](routing-dispatch.md#owner-manifest-updates)). The JSON value
itself is not authentication. No HTTP origin fetch or key selected by message content is
permitted.

The artifact is bounded to 256 KiB and read through an exact-size buffer with a
five-second stream deadline. Absent configuration returns `disabled`; malformed or
unsupported configuration returns `invalid_config` before scanning mail. Storage
failure returns `unavailable`. The adapter does not silently substitute permissive
defaults, log private configuration, or emit mail lifecycle events.

Migration `0009_routing_shadow.sql` adds decision rows keyed by raw object key and
configuration digest, plus a per-configuration scan cursor. At most five complete
MIME extractions are selected per invocation. Source metadata must be present in
the private archive catalog. Only `source_kind = email_routing` with trusted
`notify_events = 1` is eligible for live shadow evaluation. Other provenance,
including imported historical sources and pre-notification archive records, is
suppressed. The adapter ignores mail-supplied provenance fields. It reads bounded
MIME metadata, not body or attachment objects. `from` is the parsed header mailbox
address, `to` is a comma-joined list of parsed mailbox addresses, and attachment
presence comes from the extractor's attachment count. Invalid/group address shapes
are explicitly blocked rather than guessed.

Each source/extraction/provenance snapshot is fenced in the final D1 write.
An unchanged record is idempotent. Changed extraction, raw digest, provenance or
catalog identity becomes eligible again; a new configuration produces a separate
decision version. Invalid metadata, evaluation errors and source-identity mismatch
have fixed blocked codes and become eligible after the relevant source changes.
An individual write failure advances the cyclic keyset cursor so later messages
still progress; unwritten work is retried when the cursor wraps. A database outage
returns `unavailable` and leaves source data intact. Concurrent scans may duplicate
pure evaluations; the primary key collapses writes without external actions.

The scheduled mount is the only integration point: call the bounded repair helper
after the other archive maintenance stages. Removing the configuration object
disables further decisions while preserving existing evidence. This library never
creates an outbox entry, sends mail, calls a plugin, or notifies a destination,
regardless of the configured outcome or a message's contents.

## Reading rules and their usage over MCP

Status: implements the read-only part of
[#145](https://github.com/risu729/fumi/issues/145) (items 1, 3 and 4) on 2026-11-22
07:47 UTC, with synthetic workerd tests. Changing rules over MCP (item 2) is
described in [changing candidate rules over MCP](#changing-candidate-rules-over-mcp).
The tool names, the reuse of `mail:routing` and the output schemas were approved by
the owner on 2026-11-22, including returning rule `match` expressions to
`mail:routing` principals.

Three MCP tools read the private configuration and the stored decisions. They
need the `mail:routing` grant, the operator scope of the `/api/admin/routing/*`
routes ([routing dispatch](routing-dispatch.md)). `mail:read`, `mail:send` and
the other mail scopes do not grant them, and the tools are not listed for a
principal without `mail:routing`. All three are read-only and call no plugin,
model or webhook.

| Tool | Returns |
| --- | --- |
| `list_routing_rules` | Candidate and active rules with `id`, `priority`, `match`, `outcome`, `category`, `urgent`, `label`; each configuration's SHA-256 and R2 upload time; the active revision, generation, `enabled` and `activated` |
| `routing_rule_usage` | Per-rule match count, first and last matched receipt time, sample `mail_` IDs and unmatched rules over a window; plugin candidates, classifier outcomes by category and dispatch states |
| `explain_routing` | For one `mail_` ID: the deciding rule, plugin or classifier outcome with the configuration SHA-256 or dispatch revision, and the stored decision rows behind it |

Exposure. `match` expressions can contain private addresses. These tools are the
only path that returns rule bodies, and they return them only to an authenticated
`mail:routing` principal, whose MCP client then holds them in its context. They are
never logged: the tools write no log line, their errors are fixed codes, and the
existing generic configuration errors still exclude expressions. Dispatch
destinations, owner adapters, credentials and owner manifest bodies are not
returned. Give `mail:routing` only to an owner or operator principal; a
notification receiver that reads mail needs `mail:read`, not `mail:routing`.

Configurations. "Candidate" is the shadow artifact `config/routing-shadow-v1.json`.
"Active" is the routing configuration inside the dispatch artifact
`config/routing-dispatch-v1.json`; `activated` is true only when that artifact is
enabled and the `routing_dispatch_control` row has accepted its revision and digest.
`configuration_sha256` is the router hash above, the key of
`routing_shadow_decisions`. Each rule carries `compared_to_other` (`same`, `changed`
or `only_here`) against the other current configuration. Each configuration's
`status` is `configured`, `absent`, `unreadable` or `unavailable`. `unreadable` means
the stored artifact is invalid; a retry returns the same until an administrator
replaces it. `unavailable` means storage failed: R2 could not be reached for the
artifact, or D1 could not be read for the `routing_dispatch_control` row. A later retry
may succeed. Neither returns rules or a SHA-256, and `routing_rule_usage` then counts
nothing.

History. R2 keeps only the current object under each fixed key. When the candidate was
last written by the owner manifest pass (or by the rule change tools before 2026-12-12),
its custom metadata names a revision record, and `history` reports that record
(`revision_id`, `operation`, `rule_id`, `changed_by`, `changed_at`, the previous
revision and SHA-256). Each candidate rule's `added_at` and `changed_at` then come from
that record (a `manifest` record, written when fumi pinned an owner's new manifest,
carries them forward); a time is `null` when the rule was last changed outside these
tools. A candidate written directly to R2 has no record, so `history.available` is
`false` and every time is `null`. Active rules carry times once the configuration lives
in D1 ([rule sets in D1](routing-dispatch.md#rule-sets-in-d1)), from the rule set rows.
`uploaded_at` is the upload time of the whole current artifact.

Usage. Counts come from `routing_shadow_decisions` for the selected configuration's
SHA-256, restricted to live provenance (`email_routing`, `notify_events = 1`).
Historical and imported mail is suppressed and never counted. Matched times are the
messages' `received_at`. A message with no rule match counts as `default_matches`;
blocked and non-shadow rows are listed under `not_evaluated`. Messages that the
scheduled shadow pass has not evaluated yet are not counted, and the active
configuration has rows only while the shadow artifact holds the same configuration.
`not_yet_evaluated` counts the live messages of the window that have no decision
under the selected configuration, at most 1,000 (1,000 means at least that many).
These are messages the shadow repair has not reached yet, including all of them for
an active configuration the shadow artifact does not hold. Messages whose raw object is
not present or whose extraction is blocked are not counted: the repair never evaluates
them and dispatch cannot route them, so they cannot match a rule. A message whose
extraction has not finished yet is counted.
The repair evaluates the oldest raw keys first, so right after a new candidate is
uploaded the most recent mail can lag for days.
Classifier outcomes come from `routing_classifications.result_json`, grouped by
state, outcome, category and evidence code, one row per message and policy. Dispatch
states come from `routing_dispatch_jobs` and the outbox lanes.

Bounds. Raw keys are `ingest/<UTC receipt day>/<id>/raw.eml` for live and imported mail,
and every table read here has a primary-key or unique index that starts with `raw_key`.
Each source is one descending range scan of that index from the window's first day,
newest day first, with no sort. `window_days` is 1 to 90 (default 30) whole UTC days
ending today. `max_decisions` caps the rows each scan returns at 1 to 2,000 (default
2,000); one extra row is read to detect truncation. The decision scan also reads, and
skips, the window's rows of other configurations and of historical and imported mail, so
the rows it reads grow with those, never past the window. Within one UTC day the index
orders rows by ID, not by time. When `truncated` is true, the counts cover only the
scanned rows, `oldest_scanned_received_at` says how far they reach (rows of that oldest
day may be left out), and `unmatched_covers_window` is `false`: an unmatched rule then
had no match among the scanned decisions, not necessarily in the whole window.
`unmatched_covers_window` is also `false` while `not_yet_evaluated` is above zero, since
a message without a decision might match a rule. The `not_yet_evaluated` count is one
more range scan of the `raw_key` index of `archive_sources` over the window, with a
primary-key lookup of the decision per source, stopped after 1,000 sources without one.
A test checks `EXPLAIN QUERY PLAN` for every scan. No migration is needed.

Explanation. Since migration 0035 (2026-12-11) dispatch stores the rule that decided a
source: on the job for an outcome without a notification, on the `action` lane for one
with it. `explain_routing` reports such a decision as `rule` with that ID, and lists
each lane's `rule_id`, `attempts` and, for an owner lane, the `manifest_version` of its
offer. A rule is edited in place, so a decision under an older revision than the active
one may have used another version of it. For a decision without a stored rule, it
reports it as `rule` or `default` only when a current shadow decision exists under the
active configuration's SHA-256, was evaluated on the same extraction as the dispatch
job, and the job's revision is the active revision; otherwise a static-rule decision is
`rule_or_default` with a `null` rule ID. Since 2026-12-12 a decided job stays at the
revision that decided it
([decided mail under a new revision](routing-dispatch.md#decided-mail-under-a-new-revision)),
so such a decision from before migration 0035 stays `rule_or_default` once the revision
changes. A handled owner lane reports `plugin`, a
`model_*` evidence code reports `classifier`, and other held states report `unresolved`
with their fixed reason. Without a dispatch job, the current shadow decision is reported
(`rule`, `default`, `plugin_offer`, `suppressed` or `blocked`). From an outbox payload
only the symbolic classification is read, never granted mail input. The decisions under
the candidate's and the active configuration's SHA-256 are always returned, whatever
number of later configurations a message was evaluated under, so attribution does not
depend on how many configurations followed. At most 16 decisions of other configurations
are added, newest first, and `shadow_truncated` is `true` when more exist. The message
lookup by ID is the same as `read_email`'s. A shadow decision is `current` when the raw
object is present, its `mime-v1` extraction is complete, and the row has that
extraction's SHA-256 and update time and the source's catalog SHA-256, source kind and
`notify_events`: the shadow repair re-evaluates a row of a present, completely extracted
source exactly when it is not current. A missing or invalid raw object, or one without a
complete extraction, has no current decision; the repair does not re-evaluate it either,
so its old decisions stay and are reported as not current. A complete decision is only
written when the extraction's SHA-256 matches the catalog's, so a current complete
decision meets `read_email`'s current-extraction rule. A replaced raw object is current
only as the `blocked` decision with `source_changed` that the repair records for it.

Trust boundary. Inputs are a closed configuration choice, bounded integers and a
`mail_` ID. Mail content and model output cannot widen what is returned: stored
decision and classification JSON is parsed with closed schemas, and a value outside
them is reported as unreadable rather than passed through.

## Changing candidate rules over MCP

Replaced on 2026-12-12 by [ADR 0020](adr/0020-live-routing-configuration-in-d1.md): the
rule tools write the live rule set in D1
([changing rules over MCP](routing-dispatch.md#changing-rules-over-mcp)). From
2026-11-22 ([#145](https://github.com/risu729/fumi/issues/145) item 2) until then they
wrote only this candidate artifact, with an R2 conditional write and a revision record
`config/routing-shadow-revisions/<uuid>.json` per change; the candidate was never
present in production, so they returned `configuration_absent`. The owner manifest pass
still pins manifests into the candidate with such records (operation `manifest`) until
the candidate and its records are removed.
