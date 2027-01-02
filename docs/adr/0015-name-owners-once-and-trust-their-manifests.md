# ADR 0015: Name each owner once and trust its manifest

Status: accepted by the owner on 2026-12-11. Seeing that an owner's offer fields
are written three times, the owner said at 09:48 UTC:
"the three copies are a problem; name the owner, and its manifest may be
trusted". The owner kept Service Bindings rather than an external API (11:33 to
11:34 UTC) and asked that fumi learn of a manifest update ("when it is updated,
tell fumi about the update"). After two independent reviews of the proposal
against the code, the owner chose "fumi checks every 5 minutes and applies it
automatically" at 12:29 UTC. Implemented: production uses the new shape
(revision 7), the original shape is removed, and the scheduled pass pins
manifest updates
([owner manifest updates](../routing-dispatch.md#owner-manifest-updates)).
Replaces the adoption record of
[owner plugins](../plugins.md#ownership-and-adoption) and the owner grants of
[ADR 0014](0014-offer-sign-in-codes-and-links-to-pateat.md) ("manifest, adoption
and owner entry grant them"). Amended 2026-12-12: a new revision no longer
routes decided mail again (see
[Amendment 2026-12-12](#amendment-2026-12-12-past-mail-is-not-routed-again)).
Amended 2027-01-02: a new manifest is pinned on the first read (see
[Amendment 2027-01-02](#amendment-2027-01-02-a-manifest-is-pinned-on-the-first-read)),
and the manifests are read
[every hour](#amendment-2027-01-02-manifests-are-read-every-hour).
Since [ADR 0031](0031-give-observers-a-copy-of-mail.md) (2026-12-25) a plugin
with `mode: "observer"` can be adopted in the same shape; decision 3 now refuses
a manifest whose mode differs from the pinned one. Since 2027-01-01
([#799](https://github.com/risu729/fumi/issues/799)) every `ref`, Kogane's
included, names an entry of `FUMI_ROUTING_RPC_OWNERS`; `default` and its
`ROUTING_DISPATCH_RPC` binding are removed. Since
[ADR 0032](0032-give-side-effects-one-plugin-registry.md) (2027-01-02) owners
are the exclusive plugins of one registry, whose built-in plugins have no
adoption and no manifest.

Date: 2026-12-11

## Context

- An exclusive owner is another Worker of the same account, deployed from its
  own repository (Kogane's `kogane-vpoint-collector-poc`, later Pateat's
  `pateat-api`). fumi reaches it only through a Service Binding declared at
  deploy time (`ROUTING_DISPATCH_RPC`, `FUMI_ROUTING_RPC_OWNERS`), and calls its
  `manifest()`, `offer()` and `receipt()`.
- The manifest is the owner's declaration: `pluginId`, `mode`, the CEL `match`,
  the fields it matches on (`inputFields`) and the fields it is offered
  (`offerInputFields`).
- Today the private dispatch artifact holds a pinned copy of the manifest, an
  adoption record (`origin`, `version`, `manifestSha256`, `enabled`, `priority`,
  `inputFields`, `offerInputFields`, `capabilities`, `handlerRef`, `timeoutMs`,
  `onFailure`) and an owner entry (`handlerRef`, `adapter`, `offerFields`). A
  field is offered only when the manifest, the adoption and the owner entry all
  list it. The shadow candidate artifact holds the same adoptions and manifests.
  In production (revision 5) Kogane's three lists are identical:
  `inputFields ["subject"]`, offer fields `["subject","envelope","text"]`.
- Every manifest change needs a new pinned copy, a new hash, the same lists
  edited by hand and a new revision. A new revision drains: the next repair
  closes acceptance and waits until no outbox row is `sending` or `uncertain`,
  then routes past sources again under it.

## Decision

1. **An owner is named once.** The dispatch artifact lists each owner as
   `{"ref": "default", "pluginId": "kogane-vpoint-otp", "priority": 1, "enabled": true}`
   with the manifest bytes exactly as its `manifest()` returned them. `ref`
   picks the deploy-time binding; the Worker and entrypoint never come from a
   manifest. The shadow candidate artifact takes the same shape.
2. **The manifest is the only grant.** `mode`, `match`, `inputFields` and
   `offerInputFields` are used as published. The adoption lists, version and
   hash pins and the owner entry's `offerFields` and `adapter` are removed (an
   RPC owner's timeout is 5,000 ms). fumi still enforces what is not the owner's
   to decide: the fixed field list and limits, `signIn` and
   `authenticatedDomain` never to a notification destination, `channel` for an
   owner that reads SMS, the binding as the only way to reach an owner, and the
   frozen-payload rules.
3. **`pluginId` is pinned.** It names the owner's lane (`owner:<pluginId>`) and
   therefore its operation IDs. A manifest with another `pluginId`, or with
   `mode` other than `exclusive`, is refused and logged; the pinned copy stays.
4. **fumi applies a manifest update by itself.** The 5-minute scheduled pass
   reads each enabled owner's `manifest()` before routing. When a valid manifest
   differs from the pinned copy, fumi writes the next revision of the dispatch
   artifact (and of the shadow candidate, with a revision record), same
   generation and destination, and the next repair moves to it as for any
   revision. An admin endpoint runs the same check at once.
5. **Guards on the automatic update** (all found by the reviews, not chosen by
   the owner):
   - it writes only while dispatch is active and not paused, the stored revision
     is the activated one, and no outbox row is `sending` or `uncertain`;
     otherwise it waits for a later pass, because a drain waits for every
     unknown result;
   - it never activates (that would clear a deliberate pause);
   - it takes a new manifest only after two consecutive reads return the same
     bytes, and never a lower `version`, so a gradual deployment cannot flap;
   - it checks the whole candidate artifact with the configuration loader before
     writing, and writes with an R2 etag condition;
   - an unreadable owner keeps its pinned copy.
6. **Human edits read-modify-write the latest artifact**, so two writers never
   put different bytes under one revision.

Added by agents and not confirmed by the owner: the guards in 5 and 6, the
refusal of a changed `pluginId` or `mode`, and the 5,000 ms timeout. Added while
implementing (2026-12-11): new bytes also need a `version` above the pinned one
(so two deployments cannot take turns), the two reads must be at most 15 minutes
apart, and each owner's new manifest is checked alone, so one owner's refused
bytes never hold another's update.

## Consequences

- One list per owner, in the owner's own repository. Kogane's offers do not
  change: its manifest already equals today's grants.
- An owner can widen what it matches (up to all mail, or SMS by reading
  `channel`) and what it receives (`text`, `signIn`, ...) by deploying a new
  manifest, with no fumi change. The owner accepted this for its own Workers.
  Turning an owner off stays `enabled: false` in a new revision.
- The pinned copy keeps routing independent of the owner being up; an update
  takes effect within about 5 minutes, later while unknown results are
  outstanding.
- Each update is a revision: past sources are routed again gradually, and an
  offer already sent whose fields changed is held and then notified as an owner
  failure after 15 minutes
  ([ADR 0014](0014-offer-sign-in-codes-and-links-to-pateat.md) decision 10).
- The Worker now writes its own configuration objects; operators edit them only
  by reading the latest first.

## Alternatives

- **Pinned copy, re-pinned by an agent.** No automatic writer, but every owner
  deploy needs a manual step.
- **The owner's deploy CI notifies fumi.** Needs an Access service token and a
  step in each owner repository; a missed step leaves fumi on the old manifest.
- **A live manifest snapshot outside the revision.** Collides with the
  configuration hash and fences (a changed hash under one revision stops
  dispatch; a hash without it lets an offer decided on an old manifest be sent),
  so it needs a new versioning scheme and a D1 migration.
- **No manifest: match rules and fields in fumi's configuration.** One place
  too, but fumi would hold each owner's domain rules, which change with the
  owner's code.
- **An external HTTPS API instead of bindings.** Adds a public endpoint,
  credentials and network failure modes for Workers of the same account.

## Amendment 2026-12-12: past mail is not routed again

On a decision card on 2026-12-12 at 04:02 UTC, the owner chose that mail which
already has a decided outcome is not routed again after a rule change
([decided mail under a new revision](../routing-dispatch.md#decided-mail-under-a-new-revision)).
This replaces "past sources are routed again gradually" in Consequences and
"then routes past sources again under it" in Context: an update still is a
revision and is still pinned only while no outbox row is `sending` or
`uncertain`, but it offers the owner only new mail and jobs still `waiting` or
`held`. A job that is `ignored`, `complete` or `dead` keeps its outcome, so an
owner that starts matching more mail is not offered past mail.

## Amendment 2027-01-01: a manifest update does not close dispatch

Approved by the owner on 2027-01-01 at 17:53 UTC
([#785](https://github.com/risu729/fumi/issues/785), item 1). A manifest update
keeps the generation and the destination, so its revision becomes active in one
D1 batch and never closes acceptance
([ADR 0020](0020-live-routing-configuration-in-d1.md#amendment-2027-01-01-rule-changes-never-close-dispatch)).
This replaces "A new revision drains" in Context and, in guard 5, the reason "a
drain waits for every unknown result". The guard itself stayed until the
next amendment.

## Amendment 2027-01-02: a manifest is pinned on the first read

Approved by the owner on 2027-01-01 at 17:53 UTC
([#814](https://github.com/risu729/fumi/issues/814)). The owners are Workers of
the same account, so waiting for a second identical read protects nothing, and
it makes the time longer in which Kogane must accept offers made under its
previous manifest.

- fumi pins an owner's new manifest the first time it reads it. This replaces
  the third item of guard 5 (two consecutive reads, never a lower `version`) and
  the reads at most 15 minutes apart. `version` is not compared: an owner that
  is rolled back gets its older manifest pinned again, and a gradual deployment
  can have two manifests pinned in turn until it ends.
- Kept: the refusal of another `pluginId` or `mode`, the loader's check of the
  whole rule set, the fence on the newest rule set, no write while dispatch is
  paused, and the pinned copy of an owner that cannot be read.
- Added by the agent: an update no longer waits for outbox rows that are
  `sending` or `uncertain`, because one owner that never answered held every
  owner's update. This replaces that part of guard 5, of Consequences and of the
  amendment of 2026-12-12.
- Added by the agent: an offer that had no effect is sent again with its frozen
  body while the new manifest still matches the source and asks for every field
  in that body. Until now any change of the fields held it until it ended as an
  owner failure; now only a field taken away does.
- The D1 table `routing_owner_manifest_sightings` (migration 0036) has no reader
  left. [#902](https://github.com/risu729/fumi/issues/902) drops it once the
  Worker before this change is gone.

## Amendment 2027-01-02: an offer has no digests and no expiry

Approved by the owner on 2027-01-01 at 17:53 UTC
([#814](https://github.com/risu729/fumi/issues/814)). A Service Binding between
Workers of the same account never crosses the public network, and the Workers
runtime decides which Worker answers. So fumi no longer sends what protected an
offer on the way:

- **The request digest** (`requestSha256`), in offers, status requests and
  receipts. An owner deduplicates by `operationId` alone. fumi still sends one
  body for one operation ID: it is frozen in D1 before the first attempt.
- **The manifest digest** (`manifestSha256`). `manifestVersion` stays, for
  information only: an owner must not refuse an offer because of it. Kogane
  therefore no longer needs the manifest it had before.
- **The attempt** (`attempt.generation`, `attempt.expiresAt`). An owner that
  limits its own work counts from the offer's arrival. The expiry kept a paused
  old Worker from committing an offer late; the atomic claim by `operationId`
  covers that. What is left is an offer that an owner commits only after fumi
  gave up on it: when its result stayed unknown, the user may also be notified
  of the mail, and when the owner first answered `not_found` and the attempts or
  the 15 minutes were used up, the next owner may also be offered it. No mail is
  lost.

Kept: one atomic claim for each `operationId`, the schema checks on both sides,
the 32 KiB bound and the deadline of each call. The OIDC token of each call
stays until the next amendment.

## Amendment 2027-01-02: a call has no token

Approved by the owner on 2027-01-01 at 17:53 UTC
([#814](https://github.com/risu729/fumi/issues/814)), and again on 2027-01-02 at
05:27 UTC for Pateat and 05:28 UTC for infra's `aikagi`. Since 05:31 UTC that
day the handbook's
[rule on callers](https://github.com/risu729/handbook/blob/main/development/worker-callers.md)
asks only a Worker that returns secrets to check who calls. An owner takes
offers in and returns none. Kogane never read the token.

- fumi no longer asks for an OIDC token before each offer and status request,
  and passes none. The bindings `ROUTING_OWNER_RPC_TOKEN_<i>` are gone, and so
  is the failure where an offer waits because no token was issued.
- An owner can no longer tell fumi from another Worker of the account that is
  bound to the same entrypoint. The owner of the account accepts this, because
  every Worker in it is their own.

## Amendment 2027-01-02: one field catalog for every manifest and rule

Approved by the owner in [#809](https://github.com/risu729/fumi/issues/809).
There were four lists: five fields for a manifest's `match`, eight for a rule,
ten for a push-only rule and nine for an offer. Now there is
[one catalog](../plugins.md#fields), and a manifest's `match` may also read
`authDomain`, `recipient`, `dmarc`, `hasCode`, `hasSignInLink` and
`signInLinkHost`. `schemaVersion` stays 1, because a manifest that fits the old
lists means the same. A Worker from before this change does not pin a manifest
that uses a new field. If one is pinned already, that Worker refuses the whole
rule set and routes nothing, so take the field out before rolling back.

## Amendment 2027-01-02: a manifest may choose its retries

Approved by the owner in [#809](https://github.com/risu729/fumi/issues/809). How
often fumi tries again was fixed by the mode. A manifest may now say
`retry: "none"`, `"short"` or `"long"` ([retries](../plugins.md#retries)). The
waits stay fumi's, and an exclusive owner still has to settle within 15 minutes,
because the rules and the notification wait for it. The key is optional, so
`schemaVersion` stays 1 and no owner has to change. A Worker from before this
change treats a manifest with the key as one with an unknown field: see the
amendment above.

## Amendment 2027-01-02: owners of one priority are asked at once

Decision (owner, 2026-12-31,
[#809](https://github.com/risu729/fumi/issues/809)): `priority` stays for owners
that have to be asked one before the other, and exclusive owners of the same
`priority` are asked at once. Every exclusive owner has to check for a waiting
challenge or session of its own before it claims a single-use code or link, and
answers `not_applicable` when it has none
([plugins: owners of one priority](../plugins.md#owners-of-one-priority)).

The agent chose the rest: `handled` by any of them wins; while the answer of one
is unknown nobody else is asked, as for owners in turn
([ADR 0014](0014-offer-sign-in-codes-and-links-to-pateat.md), amendment of
2026-12-31); and the priorities in use, which all differed on this day, stay as
they are.

## Amendment 2027-01-02: manifests are read every hour

With [#778](https://github.com/risu729/fumi/issues/778) the five-minute cron
only repairs the alarm of a scheduled send. The hourly cron, at minute 41, now
reads the manifests, so a new one is pinned up to an hour after the owner's
deployment instead of five minutes (agent). Until then an owner has to accept
offers made under its previous manifest.
