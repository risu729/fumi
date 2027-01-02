# ADR 0032: Give side effects one plugin registry

Status: accepted by the owner, as recorded in
[#806](https://github.com/risu729/fumi/issues/806) ("Approval gate: Approved by
owner"). The details marked below are an agent's. Implemented in steps: the
registry, the shared table, Web Push and the external observers are in it; the
notification webhook still is not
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
   `long`: the times of ADR 0031. The five-minute pass makes the retries until
   the `fumi-mail-tasks` queue does
   ([#775](https://github.com/risu729/fumi/issues/775)).
9. **Built-in IDs are reserved.** A manifest that uses one is refused, because
   rows and logs name a plugin by its ID alone.
10. **Each row holds as little as its plugin needs.** A body is stored only
    while it may be sent again; Web Push stores none, so no code or sender is in
    the table, only the hash that recognizes a copy of the same message.

## Consequences

- A new integration is one file and one line in the registry, or one adoption.
- A failure of any observer has the same log line, `plugin_delivery`, and the
  same row.
- Migration 0085 copies the two old tables and, until a later migration drops
  them ([#902](https://github.com/risu729/fumi/issues/902)), writes each side's
  rows to the other. A Worker from before this change therefore neither repeats
  nor loses a delivery, and can be rolled back to.

## Alternatives

- **Everything external.** A Worker, a binding and a manifest for a push that
  has to leave within seconds and already has all it needs here.
- **Observers' rows in the owners' outbox.** Refused in ADR 0031, decision 9:
  whatever reads the outbox to learn what was decided would have to leave them
  out.
