# ADR 0031: Give observers a copy of new mail

Status: accepted by the owner on 2026-12-25. The Kogane project's agent wrote
the request and the owner allowed it to be sent to fumi (03:30 UTC). It asks for
a mode in which an adopted plugin is given a copy of matching new mail and
decides nothing, with the limits listed under Decision, and leaves the name and
shape to fumi. The details marked below are an agent's. Implemented; no observer
is adopted yet. Extends
[ADR 0015](0015-name-owners-once-and-trust-their-manifests.md), which allowed
only exclusive owners to be adopted. Amended 2027-01-02 by
[ADR 0032](0032-give-side-effects-one-plugin-registry.md): an observer is an
external plugin of the one registry, and its rows are in `plugin_deliveries`
instead of the table of decision 9.

Date: 2026-12-25

## Context

- A card payment reaches the issuer's statement days after it is made, while the
  issuer's notice of the payment arrives as mail within minutes. Kogane wants to
  keep the notice and show the payment as "notice only" until the statement has
  it.
- Until now a plugin could be adopted only with `mode: "exclusive"`. Its
  `handled` ends fumi's own handling of the mail, and any failure to answer is
  notified as an
  [owner failure](../routing-dispatch.md#owner-failures). The card notices are
  `leave` today: they stay in the inbox for the agents that sweep it, and that
  must not change.
- The manifest format already had `mode: "observer"`, and the router already
  labelled such a candidate, but the loader refused to adopt one.

## Decision

Asked for by the owner:

1. **A plugin whose manifest says `mode: "observer"` can be adopted**, and gets
   a copy of each new mail its manifest matches. Existing adoptions stay
   exclusive.
2. **An observer decides nothing.** Its answer, its delay and its failure change
   neither the outcome, the mail state, a notification nor the offer to an
   exclusive owner, and hold none of them up. There is no `owner_failed`
   notification for it.
3. **Answers.** `handled` means saved, `not_applicable` means not wanted, and
   `rejected` means a broken contract; none is sent again. `retryable_error`, a
   timeout and a lost connection are sent again with the same operation ID and
   the same body, for a limited time that outlasts a deployment.
4. **Not copied:** SMS, mail from before the adoption, and mail that an
   exclusive owner handled.
5. **Within a minute is enough**, and after the MIME processing is fine.

Added by an agent and not confirmed by the owner:

6. **The adoption record is unchanged** (`{pluginId, ref, priority, enabled}`).
   The mode comes from the pinned manifest. fumi's own
   [manifest update](../routing-dispatch.md#owner-manifest-updates) refuses a
   manifest whose mode differs from the pinned one, so an observer never becomes
   an owner by a deployment of its own, nor the reverse.
7. **The request is an owner's offer** (`fumi-offer-v1`, `kind: "owner"`), over
   the same kind of binding with the same five-second limit, so a plugin needs
   no second protocol. `receipt()` is never called: a copy sent again with the
   same operation ID needs no lookup first.
8. **An observer may not read `channel` nor ask for `signIn`.** The first would
   match SMS. The second would hand verification codes and sign-in links to a
   second reader; they stay with the exclusive owners. A code inside a granted
   `text` is not removed.
9. **A table of its own**, `mail_observer_copies` (migration 0069), not the
   outbox of owners and notifications. Routing, the push, the mail state and the
   drain before a new rule set read the outbox, so an observer's row there would
   have to be excluded in each.
10. **Sent again** 1 minute, 5 minutes, 15 minutes, 1 hour and then every 3
    hours after a try without an answer, by the five-minute pass, and given up
    24 hours after the copy was made. The copy's text leaves D1 as soon as it is
    answered or given up.
11. **Turning it off** (the adoption, or dispatch as a whole) stops copies at
    once, those waiting to be sent again included.
12. **Lost answers of an owner.** Mail whose exclusive owner never told whether
    it handled it is not copied either. It is notified as an owner failure
    today. (Since 2026-12-31 it goes to the rules and the classifier instead:
    [ADR 0014](0014-offer-sign-in-codes-and-links-to-pateat.md), last
    amendment.)

## Consequences

- Kogane can show a payment minutes after it is made, and the inbox works as
  before.
- A receiver must save by operation ID: an answer that is lost after the plugin
  saved the copy brings the same copy again.
- An observer that fails for a day misses those mails and nobody is notified.
  The Worker's log has each try, and the table has a `dead` row for each copy
  that was made.
- An observer is a wider disclosure than an owner in one way: it reads mail that
  other plugins and the owner's agents also read. The manifest's `match` and
  `offerInputFields` bound it, as for an owner.
- A Worker from before this change refuses a rule set that adopts an observer,
  and then routes nothing. Store a rule set without the
  adoption, not only with it disabled, before rolling back past this change.

## Alternatives

- **An exclusive owner that saves the notice and answers `not_applicable`.**
  Works today without a change to fumi, but a plugin that is down holds the mail
  and turns it into an owner failure notification.
- **Kogane reads the mail through MCP on a schedule.** Needs a credential that
  can read the whole mailbox, for two kinds of mail.
- **A second webhook.** The webhook carries identifiers only
  ([ADR 0003](0003-signed-notification-webhooks.md)), so the receiver would need
  the same credential.
- **A lane in the owners' outbox.** See decision 9.

## Amendment 2027-01-02: an observer may ask for what an owner may (owner)

Approved by the owner in [#809](https://github.com/risu729/fumi/issues/809). The
`match` of an observer may read every field of the
[one catalog](../plugins.md#fields), such as `authDomain` and `hasCode`. A mail
whose fields cannot be read yet is looked at again later, as one whose text
cannot be read is.

- **Decision 8 ends**, and with it "not copied: SMS" in decision 4. A manifest
  that reads `channel` is given SMS too, and one may ask for `signIn`. An
  observer could already ask for the whole `text`, which holds any code.
- **A code stays with the owners first.** An observer is still given a message
  only once no owner can take it, so a code that an owner handled never reaches
  one. What [ADR 0014](0014-offer-sign-in-codes-and-links-to-pateat.md) says of
  an owner's `signIn` holds for its copy: only in the first 15 minutes after
  receipt, and out of D1 15 minutes after the copy was made (agent).
- **Decision 10** is now the policy `long`, which an observer has unless its
  manifest says `retry: "none"` or `"short"`
  ([retries](../plugins.md#retries)).
