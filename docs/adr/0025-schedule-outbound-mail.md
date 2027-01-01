# ADR 0025: Schedule an approved email or draft revision

Status: accepted by the owner at 2026-12-21 14:34 UTC after independent review.
The owner removed the proposed limit on simultaneous schedules and accepted the
30-day horizon and the rest of the proposal
("do not add strict limits such as 10 at a time on your own. I think 30 days is
fine. The rest is fine"). Implemented in the Worker and MCP with synthetic mail.
No other ADR is amended or replaced. Storage, tool names, error codes and the
implementation details below are agent choices, not confirmed separately by the
owner.

Date: 2026-12-21

## Context

[Scheduled sending](https://github.com/risu729/fumi/issues/501) lets the owner
approve a specific message and time together. A draft can change, the sender
grant can be revoked, and someone may answer a thread before the chosen time.
Once the email provider has been called, a timeout leaves delivery uncertain.

## Decision

- Allow an explicit future `send_at` on both `send_email` and `send_draft`, up
  to 30 days ahead. Keep immediate submission when it is absent. There is no
  count limit on pending schedules.
- Use the existing five-minute cron. Never send early. More than 15 minutes
  late, stop for review. Send only the approved message. Editing a draft
  cancels its pending send.
- Approval survives logout, Access token expiry and revocation at Access
  alone. Recheck the principal's current fumi grant at dispatch. A revoked
  permission visible to the dispatching Worker or cancellation before claim
  prevents submission.
- Require review if the required permissions or the observed reply
  conversation change. A held message needs a fresh decision to send. A mail's
  headers can stop a send but cannot authorize one.
- Let the principal (since 2026-12-31 every principal with `mail:send`,
  [ADR 0008](0008-owner-web-client-and-gmail-as-backup.md#amendment-2026-12-31-one-shared-mailbox))
  list or cancel pending sends and use the same operation ID
  for status through submission. Once claimed, use the ordinary submission and
  recovery rules.

## Consequences

The client must show the intended recipients, content and time before seeking
approval. Only indexed changes are observable. Late or unprocessed incoming
mail may be missed. A busy or unavailable Worker can miss the window, in
which case the message stays unsent.

Implementation details (agent). The
[tool contract](../agent-mail.md#scheduled-sends) uses RFC 3339 with an explicit
offset. D1 reserves the principal and key while a digest covers the approved R2
envelope. A single D1 batch checks the schedule, draft and conversation, creates
the operation and claims it before the Worker calls the provider. A surviving
claim is uncertain. Retrying a schedule never calls the provider a second time.
An in-flight Worker can retain the grant secret of its deployed version.
Cancellation in D1 can stop a pending send while a secret rotation propagates.

## Alternatives

- A timer per message would add a new runtime dependency for precision the
  approved five-minute pass already supplies.
- Keeping queued mail as an ordinary prepared operation would expose it to
  legacy Sent readers and allow an immediate retry to claim it early.
- Loading the latest draft at dispatch would allow a later edit to change the
  approved content. Keeping a user's Access token would store a credential
  that can expire before the intended time.
