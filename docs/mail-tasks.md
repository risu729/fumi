# Mail tasks

Fumi's own work that is done later or tried again, such as a second look at a
send, is a message of the Queue `fumi-mail-tasks`. Before 2027-01-02 the
five-minute cron looked for such work in D1, so it began up to five minutes late
and every run read the tables although nothing waited
([#775](https://github.com/risu729/fumi/issues/775)).

## The three Queues

| Queue                                                      | Who sends                                       | What a message says                                 | Who creates it          |
| ---------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------- | ----------------------- |
| `fumi-delivery-events` ([setup](mail-activation.md))       | Cloudflare Email Sending, through subscriptions | What happened to a mail that fumi sent              | The operator            |
| `fumi-archive-events` ([archive events](archive-catalog.md#archive-events)) | R2, through event notifications | Which receipt was stored | `risu729/infra` |
| `fumi-mail-tasks`, binding `MAIL_TASKS`                    | Only fumi's Worker                              | What fumi is to look at                             | `risu729/infra`         |

They never share messages. A delivery event is proof from the provider and
changes what fumi says about a send. A task proves nothing. The `queue` handler
in `src/index.ts` picks the consumer by the name of the Queue, and each consumer
refuses what belongs to another. A later source of messages gets a Queue of its
own for the same reason.

Each has a dead letter queue named after it with `-dlq`, which has no consumer.

## A message

`src/shared/mail-tasks.ts` has the list of tasks and checks every message
against it. A message names a task and at most the ID of a row and a time: no
mail content, no address and nothing to write. The consumer reads the row in D1
to see what is still to be done, so a message that comes twice or late does no
harm. Queues delivers at least once and keeps no order.

| Task                | Sent                                                                                                                                         | What it does                                                                                                                                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settle_send`       | When a send is handed to Cloudflare, for 60 seconds later                                                                                    | Stores the acceptance from its receipt in R2, gives it delivery events that came before its provider ID was stored, indexes its body, and pushes if it was refused. While its result is unknown it looks again at 5 and 30 minutes |
| `push_failed_sends` | When a scheduled send is held, also by an edit of its draft; when the push after a send or a batch of delivery events failed; and by a pass that left work or must wait five minutes | [Pushes about mail that could not be delivered](web-client.md#notifications)                                                                                                                                                     |
| `look_at_message` | By the last step of the Workflow of a new mail or SMS, `queue-look-v1`, when something of it is due later, or its routing or its copies for observers failed; a minute after an SMS arrives or when its Workflow cannot start; when a mail's processing is given up; then by each look for the next | [A look at one message](#a-look-at-one-message) |
| `sweep_messages` | When a rule set is stored, dispatch is activated or owners' answers are recorded or asked for; and by a run that left messages | [The sweep of messages](#the-sweep-of-messages) |
| `retry_stage` | When a stage of a mail failed or its row is to be tried again, for when that is due | Does [that stage](#a-stage-of-a-mail) of that mail |
| `fill_stage` | When a run of the hourly sweep left mails that lack a stage, for 15 seconds later | Does that stage for some more of them |
| `audit_archive` | When an operator asks for it; then by each run for the next | Goes on with the [full audit](archive-catalog.md#audits) of the archive |

`settle_send` never sends mail. It is queued beside the call to Cloudflare, not
after it, so a request that stops right after the call has its task.

## A look at one message

`look_at_message` has the raw key of one live message and the time its first
look was queued. A look routes the message again if its job is undecided and due
([routing dispatch](routing-dispatch.md)), and then repeats its plugin
deliveries that are due and gives it to the plugins that have not got it
([deliveries](plugins.md#deliveries)). Both take their own claims in D1, so a
look that comes twice offers and notifies once. As in a sweep, a mail
that is decided keeps its outcome, also after a change of the rules.

The next look is for when the first of these is due, read from D1 by the raw
key:

- a delivery of a plugin that is tried again. A push is not: it has one try
- an owner's offer to repeat, or one whose result is unknown and can be asked
  for
- a routing job that waits, when no offer of it is open
- a held routing job, for example while the classifier fails
- a code or a link offered to a plugin that still has it in D1 15 minutes later
  ([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md) decision 9).
  Each look first removes the ones that are that old, also while dispatch is off
  or the rules cannot be read

Limits keep a message from being looked at for nothing:

- Two looks are at least 30 seconds apart, and at least a tenth of the time
  since the first one. For a held job it is at least 5 minutes.
- After 60 minutes looks no longer wait for routing, and after 24 hours, when
  every delivery has been given up, there are none.
- While dispatch is paused, a look only asks about offers that left. While it is
  off, the only look is the one that removes codes and links.

An observer that cannot be given the mail, for example because its original
cannot be read, does not hold the rest: the next look comes after a minute, and
then after as long as the time since the first one. A look that finds no
readable routing configuration fails and is tried again like any task. What is
still open after the last look is left to the
[sweep](#the-sweep-of-messages), as is a message whose look was lost.

## The sweep of messages

`sweep_messages` finds live messages that have something due but no look of
their own: a look was lost, a message is too old for looks, or dispatch did not
run when it arrived. It is queued at once when many messages may wait:

- a new rule set is stored, also one with an owner's new manifest. The sweep
  also moves dispatch to it
- an operator activates dispatch, records an owner's answer or asks
  for the open ones

One run routes up to three messages, repeats up to five deliveries of each kind
and gives up to five mails to the plugins that lack them. While a run is that
full, the next one comes after 15 seconds, for 50 minutes at most; after 5
minutes when none of its messages could be decided. The hourly sweep starts the
same run. What a run offered to a plugin and has no answer yet gets a
[look](#a-look-at-one-message) of its own.

## A stage of a mail

What fumi derives from a stored mail has one table of stages,
`src/processing/mail-stages.ts`: `mail_identity`, `mail_preview`,
`mail_reply_links`, `mail_correspondents`, `content_search`,
`attachment_conversion`, `mail_bimi` and `mail_smime`. The
[Workflows of the mail](processing-workflows.md) do each once. Their last step,
`queue-stages-v1`, queues a `retry_stage` for each that failed, and for each
whose row says that it is to be tried again: an OCR item that the provider still
works on, an attachment whose password may come in a later mail, a BIMI or
S/MIME check that could not reach a host.

- A stage that keeps its failures in D1 (conversion, BIMI and S/MIME) is tried
  again when its row is due, which also limits the tries. The time between two
  tries is at least a minute and a tenth of the time since the first, so a
  finished OCR item is collected within about a minute while it is new. After 24
  hours the hourly sweep takes over.
- Any other stage throws when it fails, so Queues tries its message again and
  then leaves it in the dead letter queue.
- A stage that finds its work done writes nothing.
- Of the messages that arrive together, those for a stage are done one after the
  other, because each may hold a whole mail in memory. A conversion that finds
  another one running comes back a minute or two later.
- A re-extraction drops the attachments' conversions, so its last step always
  queues that stage for a live mail.

The sweep does the same stages for the mails that no message was sent for. One
run does a bounded number of mails. When it leaves others, it queues
`fill_stage`, which goes on every 15 seconds until the next sweep: a new version
of a stage reaches the whole archive that way.

## Retries

- A task that throws is tried again after 30 seconds, doubling, at most five
  times, so for about 15 minutes. Then its message is in the dead letter queue.
  Each message of a batch is acknowledged or tried again alone.
- A task whose row is not due yet is not a failed try. The consumer queues a new
  message with the delay and acknowledges this one. Queues delays a message for
  at most 24 hours. What waits longer, or must come at an exact time, runs from
  a Durable Object alarm
  ([ADR 0025](adr/0025-schedule-outbound-mail.md#amendment-2027-01-01-send-at-the-time-by-an-alarm)).
- D1 and the Queue share no transaction, so a message can be lost: the send to
  the Queue fails, or the Worker stops between the two. `queueMailTask` logs
  `mail_task_send`, waits at most 5 seconds for the Queue and never fails the
  work it belongs to.
- Logs have the name of the task and the error's name and stack: `mail_task` for
  one that failed, `mail_task_send` for one that was not queued.

## The hourly sweep

The cron `41 * * * *` first removes offered codes and links that are older than
15 minutes (`sign_in_offers`), compares the last days of the archive with the
catalog (`archive_audit`, [audits](archive-catalog.md#audits)) and checks the
processing jobs that did not end (`processing_repair`,
[processing Workflows](processing-workflows.md)). Then it does what a lost or
given up message left undone: `message_sweep`
([the sweep of messages](#the-sweep-of-messages)), `outbound_reconcile`,
`send_failure_push` and the [stages of a mail](#a-stage-of-a-mail). Three stages
have no event to start them: `owner_manifest_repin` reads the owners' manifests
([updates](routing-dispatch.md#owner-manifest-updates)), `mail_sign_in_links`
clears [expired links](sign-in-links.md#in-the-web-client) and `mail_list_items`
computes the list items that no reader has
([the list table](archive-catalog.md#the-list-table)). While a
[bulk import](bulk-imports.md) is configured, it also starts that import. A
stage that fails holds no other, and the run is then reported failed. The sweep
is only this safety net: work that waits for it every time is missing its task.

Two more crons exist. `*/5 * * * *` only asks again for the alarm of a scheduled
send that was lost (`scheduled_sends`), because such a send has 15 minutes
([ADR 0025](adr/0025-schedule-outbound-mail.md#amendment-2027-01-01-send-at-the-time-by-an-alarm)).
`17 3 * * *` removes uploads that no draft took (`attachment_upload_cleanup`).
`test/cron-stages.test.ts` holds the list of every stage. Each logs one line
with its event, its counts and `durationMs`, or `status: "deferred"` with the
name and code of the error.

## Adding a task

1. Add it to the schema in `src/shared/mail-tasks.ts`, with IDs only.
2. Handle it in `runMailTask` in `src/processing/mail-tasks.ts`. Make it safe to
   run twice, and let it throw when it could not read or write.
3. Queue it where the work arises, after the row in D1 is written, with the
   delay until the row is due.
4. Keep the limit on tries in D1 when the work has one: the tries of a message
   only cover a failing D1, R2 or Worker.
5. Let the hourly sweep find rows that are long overdue.

An older Worker, for example after a rollback, does not know a new task. It
tries the message again and then leaves it in the dead letter queue, and the
sweep finds the row.

## Setup

[risu729/infra](https://github.com/risu729/infra) creates this queue and that of
the archive events, with the default settings. A deploy of fumi does not create
them, and fails when one is missing. The binding, the consumer (batches of at
most 5 messages, 5 retries) and the hourly cron are in `cloudflare.config.ts`.
