# Mail tasks

Fumi's own work that is done later or tried again, such as a second look at a
send, is a message of the Queue `fumi-mail-tasks`. Before 2027-01-02 the
five-minute cron looked for such work in D1, so it began up to five minutes late
and every run read the tables although nothing waited
([#775](https://github.com/risu729/fumi/issues/775)).

## The two Queues

| Queue                                                      | Who sends                                       | What a message says                                 | Who creates it          |
| ---------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------- | ----------------------- |
| `fumi-delivery-events` ([setup](mail-activation.md))       | Cloudflare Email Sending, through subscriptions | What happened to a mail that fumi sent              | The operator            |
| `fumi-mail-tasks`, binding `MAIL_TASKS`                    | Only fumi's Worker                              | What fumi is to look at                             | `risu729/infra`         |

They never share messages. A delivery event is proof from the provider and
changes what fumi says about a send. A task proves nothing. The `queue` handler
in `src/index.ts` picks the consumer by the name of the Queue, and each consumer
refuses what belongs to the other. A later source of messages, such as R2 event
notifications, gets a Queue of its own for the same reason.

Each has a dead letter queue named after it with `-dlq`, which has no consumer.

## A message

`src/shared/mail-tasks.ts` has the list of tasks and checks every message
against it. A message names a task and at most the ID of a row: no mail content,
no address and nothing to write. The consumer reads the row in D1 to see what is
still to be done, so a message that comes twice or late does no harm. Queues
delivers at least once and keeps no order.

| Task                | Sent                                                                                                                                         | What it does                                                                                                                                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settle_send`       | When a send is handed to Cloudflare, for 60 seconds later                                                                                    | Stores the acceptance from its receipt in R2, gives it delivery events that came before its provider ID was stored, indexes its body, and pushes if it was refused. While its result is unknown it looks again at 5 and 30 minutes |
| `push_failed_sends` | When a scheduled send is held, also by an edit of its draft; when the push after a send or a batch of delivery events failed; and by a pass that left work or must wait five minutes | [Pushes about mail that could not be delivered](web-client.md#notifications)                                                                                                                                                     |

`settle_send` never sends mail. It is queued beside the call to Cloudflare, not
after it, so a request that stops right after the call has its task.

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

The cron `41 * * * *` does once an hour what a lost or given up message left
undone: `outbound_reconcile`, `send_failure_push` and `sent_body_search`. While
a [bulk import](bulk-imports.md) is configured, it also starts that import. A
stage that fails holds no other, and the run is then reported failed. The sweep
is only this safety net: work that waits for it every time is missing its task.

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

[risu729/infra](https://github.com/risu729/infra) creates both queues with the
default settings. A deploy of fumi does not create them, and fails when one is
missing. The binding, the consumer (batches of at most 5 messages, 5 retries)
and the hourly cron are in `cloudflare.config.ts`.
