# ADR 0025: Schedule an approved email or draft revision

Status: accepted by the owner at 2026-12-21 14:34 UTC after independent review.
The owner removed the proposed limit on simultaneous schedules and accepted the
30-day horizon and the rest of the proposal
("do not add strict limits such as 10 at a time on your own. I think 30 days is
fine. The rest is fine"). Implemented in the Worker and MCP with synthetic mail.
No other ADR is amended or replaced. Storage, tool names, error codes and the
implementation details below are agent choices, not confirmed separately by the
owner. Amended on 2027-01-01: a
[Durable Object alarm](#amendment-2027-01-01-send-at-the-time-by-an-alarm)
replaces the five-minute cron as what sends. Amended on 2027-01-02: a
[Queue message](#amendment-2027-01-02-the-push-of-a-held-send) brings the push
of a held send.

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

## Amendment 2027-01-01: send at the time, by an alarm

Status: accepted. The owner approved
[#772](https://github.com/risu729/fumi/issues/772) on 2027-01-01 at 17:53 UTC
("go with that for 1 to 3 and 5"; it was item 2), knowing that Cloudflare's
rollback cannot return to a version before this release. The details below are
agent choices.

### Context

The five-minute cron runs its stages one after another, so a send went up to
five minutes and the time of the stages before it late. The web client's send
by hand, which waits ten seconds so that it can be taken back
([ADR 0030](0030-redesign-the-web-client.md)), was sent by the request that
asked for it. That request had to be done within 30 seconds of its answer, and
left the send to the cron when it was not under way after 13.

### Decision

- One SQLite-backed Durable Object, `OutboundScheduler`
  (`src/outbound/outbound-scheduler.ts`), sends both. Its alarm is set for the
  earliest `next_attempt_at` of the `scheduled` rows. It runs the same dispatch
  as the cron did, then sets the alarm for the next row. Everything decided
  above holds: never early, held when more than 15 minutes late, the current
  grant and conversation checked again, one claim in D1 before the provider is
  called.
- D1 stays the only record of what is to be sent. The object stores nothing but
  its alarm, so losing the alarm loses no send.
- Storing the row and setting the alarm are two steps, and the second can fail.
  The Worker tries it three times after its answer, and again when the same key
  is used again. The five-minute cron asks for the alarm of the earliest row
  each time, before its other stages, and submits by itself what is more than
  two minutes late. A send
  whose alarm was lost goes within about seven minutes, inside the 15.
- A send that meets a transient failure is tried again after 5 seconds, then at
  doubling pauses up to a minute, until it is held as `too_late`. When a whole
  wake fails, for example because D1 cannot be read, the object sets its next
  alarm itself with the same pauses: the runtime drops an alarm that has thrown
  on six retries.
- The alarm and the cron can meet on one row. The claim in D1 lets one of them
  send it, as it did for two overlapping cron runs.

### Consequences

- A send goes at its time, usually within a second or two, and no longer waits
  for the other stages of the cron. The cron keeps a repair, which only
  reads indexes when nothing waits.
- **Rollback:** Cloudflare cannot roll back past the release that added the
  class
  ([ADR 0002](0002-continuous-deployment.md#amendment-2026-12-23-one-full-deployment)).
  To stop the alarm, release a version that keeps the class and its binding,
  with an empty `alarm()`, and in which `repairScheduledSends` calls only
  `dispatchScheduledSends` without a delay. The cron then sends everything.
  That includes a send by hand in the web client, which then goes up to five
  minutes after its ten seconds, because its request no longer sends it. The
  rows need no change in either direction. Single sends can always
  be stopped with `cancel_scheduled_send`.
- The push that tells of a held send still comes from the cron, within five
  minutes.

### Alternatives

- A Durable Object or a Workflow (`sleepUntil`) for each send: more to cancel
  and to keep in step with D1, for a mailbox with a few sends waiting.
- A Queue message with a delay: a delay ends at 24 hours, and an approval
  reaches 30 days ahead.
- No cron at all: a lost call would then hold an approved send without anyone
  knowing.

## Amendment 2027-01-02: the push of a held send

Since [#775](https://github.com/risu729/fumi/issues/775) the push that tells of
a held send no longer waits for the five-minute cron. The pass that holds a send
queues a [mail task](../mail-tasks.md), which pushes within seconds, and the
hourly sweep finds one whose message was lost. Sending itself is unchanged: the
alarm sends, and the five-minute cron repairs a lost alarm.
