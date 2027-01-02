# ADR 0032: Give side effects one plugin registry

Status: accepted by the owner, as recorded in
[#806](https://github.com/risu729/fumi/issues/806) ("Approval gate: Approved by
owner"). The details marked below are an agent's. Implemented in steps: the
registry, the shared table, Web Push, the external observers and the
notification webhook are in it; the columns and tables that only an older Worker
reads are still there
([roadmap](../roadmap.md#phase-2b-routing-and-selective-model-use-parallel-with-2a)).

Date: 2027-01-02

## Context

Three things act on a message without changing what fumi decides about it, and
each was built apart from the others:

- the notification webhook to tayori
  ([ADR 0003](0003-signed-notification-webhooks.md)): columns on every rule set,
  a lane in the owners' outbox, and a fence of its own;
- copies for external observers
  ([ADR 0031](0031-give-observers-a-copy-of-mail.md)): `mail_observer_copies`,
  its own retries and its own hourly scan;
- Web Push ([ADR 0011](0011-verification-codes-in-the-web-client.md),
  [ADR 0017](0017-track-what-is-still-owed-on-each-mail.md)): `mail_pushes`, and
  a second reading of the owners' answers that had to agree with routing's.

A fourth would have needed a fourth table, or a Worker of its own only to speak
the offer protocol.

## Decision

Asked for in the issue:

1. **Two roles.** An _exclusive_ plugin may take a message and end its routing.
   An _observer_ only acts on it: its failure changes neither the outcome nor
   the mail's state, and is reported to Workers Logs and Workers Issues. Routing
   knows no other kind of destination.
2. **One contract**, `RoutingPlugin` (`src/plugins/plugin.ts`): `id`, `mode`,
   `stage` (`fast`, which does not wait for the classifier, or `post-routing`),
   `source` (`builtin` or `rpc`), `retry`, a trigger and `deliver`.
3. **Built-in plugins are code in this Worker**, registered in
   `src/plugins/registry.ts`: no RPC, no manifest and no second deployment. An
   external plugin is adopted in the rule set and called over its Service
   Binding, as before
   ([ADR 0015](0015-name-owners-once-and-trust-their-manifests.md)).
4. **One table**, `plugin_deliveries`, for what every observer is given.
5. **New notifications, pushes and integrations are plugins.** No new
   destination columns and no new delivery table.

Added by an agent and not confirmed by the owner:

6. **One reading of the owners.** `src/routing/owner-standing.ts` says whether
   an exclusive owner has a mail, may still take it, or has passed. Web Push and
   the observers both ask it. Web Push therefore no longer waits for an owner
   once routing has decided the mail without it,
   nor for an answer that was given up as lost.
7. **Exclusive plugins stay with routing.** Routing calls them and waits for
   their answer, so they are not in `src/plugins/`, and their offers stay in
   `routing_dispatch_outbox`. None is built in today.
8. **Retries are policies with a name.** `none`: the row is claimed as it is
   inserted, and a try that did not end is recorded as lost, never repeated.
   `short`: the times the notification webhook already had (1, 4, 16 and 60
   minutes).
   `long`: the times of ADR 0031. The five-minute pass makes the retries until
   the `fumi-mail-tasks` queue does
   ([#775](https://github.com/risu729/fumi/issues/775)).
9. **Built-in IDs are reserved.** A manifest that uses one is refused, because
   rows and logs name a plugin by its ID alone.
10. **Each row holds as little as its plugin needs.** A body is stored only
    while it may be sent again; Web Push stores none, so no code or sender is in
    the table, only the hash that recognizes a copy of the same message.
11. **The notification is added with the decision.** Routing and
    `plugin_deliveries` change in one transaction, so no source is decided
    `notify` without a delivery. From then on the job is complete: a
    notification that is refused, given up or still waiting is the plugin's,
    and the job no longer waits for it or ends `dead`.
12. **An untried notification still belongs to the decision**, and goes with it
    when the source is decided again. One that left fumi at least once is not
    decided again, except when an owner, a copy or the cutoff settles the
    message first.
13. **No separate check before a notification.** The gate that asked whether the
    original had changed is now part of the statements that add and claim the
    delivery.
14. **The receiver of notifications is a constant**, as a built-in plugin is
    code: its URL, the name of its secret and its time limit. The rule set keeps
    `notify_received_after`, and null there turns notifications off. With no
    receiver to hand over, a new generation no longer closes dispatch until
    every offer is settled, and dispatch is fenced by the ID of the rule set
    instead of a digest. The signing secret's identity is in no fence, so its
    rotation needs no new rule set. (Since 2027-01-02 the receiver is a Service
    Binding without a URL or a secret:
    [ADR 0003](0003-signed-notification-webhooks.md).)

## Consequences

- A new integration is one file and one line in the registry, or one adoption.
- A failure of any observer has the same log line, `plugin_delivery`, and the
  same row.
- Migration 0085 copies the two old tables and, until a later migration drops
  them ([#902](https://github.com/risu729/fumi/issues/902)), writes each side's
  rows to the other. A Worker from before this change therefore neither repeats
  nor loses a delivery, and can be rolled back to.
- Migration 0086 copies the notifications that left fumi, and a trigger keeps
  copying what a Worker from before it writes while the new one takes over. The
  other way is not covered: after a rollback the older Worker does not see what
  this one sent. It would route only mail it has no decision for, and tayori
  drops a second notification with the same `webhook-id` for 7 days. It also
  sends none that still waits for a try, and ends those as `retry_expired` a day
  after they were made. After a rollback, go forward again within a day, or
  notify the owner of what is pending in another way.
- Migration 0087 deletes the notifications' old outbox rows. It may apply only
  once the Worker of migration 0086 is deployed, not in the same run: an older
  one still sends from those rows. New rule sets still
  carry the receiver and the digest that the Worker before it checks, so a
  rollback by one version finds its configuration valid. That Worker is `stale`,
  and sends and offers nothing, in two cases: notifications were turned off
  since (turn them on before the rollback), or the signing secret was replaced
  since (insert a rule set with a higher generation)
  ([#902](https://github.com/risu729/fumi/issues/902) ends that).
- `explain_routing` and `routing_rule_usage` show what plugins were given apart
  from the owners' offers.

## Alternatives

- **Everything external.** A Worker, a binding and a manifest for a push that
  has to leave within seconds and already has all it needs here.
- **Observers' rows in the owners' outbox.** Refused in ADR 0031, decision 9:
  whatever reads the outbox to learn what was decided would have to leave them
  out.
