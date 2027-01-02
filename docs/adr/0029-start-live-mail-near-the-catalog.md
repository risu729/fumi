# ADR 0029: Start live mail near the catalog, before its Workflow

Status: accepted by the owner at 2026-12-24 11:32 UTC, who chose "go ahead" on a
design that an independent subagent had reviewed. The owner had asked at 11:10
UTC to cut the time until a mail is processed, and at 11:11 UTC said which mail:
"one-time codes and the like: the mail I want to see at once is what arrives
after I did something, so having to wait here is stressful". Implemented by
`src/receipt-runner.ts`. Amends
[ADR 0011](0011-verification-codes-in-the-web-client.md) (where the code is
extracted and pushed) and
[ADR 0012](0012-offer-exclusive-owners-at-ingress.md) (where owners are
offered). [ADR 0022](0022-process-live-mail-in-the-receipt-workflow.md) stands:
the Workflow still does all of a mail's work, and this only starts part of it
earlier. The numbered conditions under Decision are agent choices, not confirmed
by the owner one by one. Amended the same day: the object
[prepares while the mail is stored](#amendment-prepare-while-the-mail-is-stored).

Date: 2026-12-24

## Context

Eight live mails with a code or sign-in link that were pushed from 2026-12-22 to
2026-12-24 reached these stages, in median seconds after receipt:

| Stage                                                   | Seconds |
| ------------------------------------------------------- | ------- |
| The email handler requested processing                  | 2.1     |
| MIME extraction complete                                | 7.9     |
| Code extracted                                          | 8.2     |
| Push claimed (5.8 to 10.0), sent 0.5 to 1 second later  | 8.4     |

- About 4 seconds are the wait for the Workflow: about 1.2 to create it and 2.7
  until it starts. Cloudflare offers no way to start one sooner.
- The email handler often runs in a US data center (114 of 200 mails took over
  1.3 seconds to request processing). A round trip to the catalog's D1 primary
  in Hong Kong takes about 65 to 110 ms from Japan and 190 to 280 ms from the
  US, and the handler made about twenty in sequence.
- The push step read D1 about eight times in sequence, about 1.2 seconds. That
  was shortened separately
  ([PR #662](https://github.com/risu729/fumi/pull/662)).
- Neither Pateat nor the rules cause the wait. Pateat declines in 0.3 to 0.7
  seconds beside the extraction, and evaluating 35 rules takes about 0.05 ms.

## Decision

- `email()` stores the original and the receipt as before, then hands a live
  mail of at most 256 KiB to a Durable Object, `ReceiptRunner`, near the catalog
  (`locationHint: "apac-ne"`, four fixed names). Larger mail, and mail whose
  original or receipt was not stored, goes to the Workflow alone.
- The object runs the functions the Workflow's steps call: the catalog commit,
  the exclusive owner's offer (ADR 0012), the MIME extraction, the preview and
  code, the sign-in link, and one push. It adds no processing of its own.
- **The Workflow is created for every mail, under the same ID, and repeats what
  the object did not finish.** It alone completes or fails the job, routes the
  mail, asks the classifier and notifies.
- The object stores nothing. The mail's bytes travel by RPC within the same
  Worker, to no new destination.

Conditions that keep the two from disturbing each other:

1. An attempt that already has a complete extraction of the catalogued original
   returns it and leaves the row as it is, also when two runs of the attempt
   overlap. Written again, its `updated_at` would
   change and routing would take the mail for one to route again.
2. The object marks the job `running`, which the extraction requires, and
   nothing else: a job with a dispatch time gets no Workflow, and a completed
   one is skipped by it. A running job whose Workflow could not be created for
   24 hours expires as a pending one does.
3. The object does not record a blocked extraction, which could replace the
   complete one of a Workflow that has caught up. Only the Workflow records it.
4. The object pushes only when the preview and the sign-in link steps both
   ended without an error, and after the owner's offer: a push without its code
   would spend the only one the mail gets. An owner that has not answered leaves
   the push to the Workflow, which waits for it as before.
5. The object requests the Workflow once its catalog commit has ended or was
   given up after 5 seconds. The Workflow's own commit is tried again at once
   when another came between, not after a step's 10 seconds.
6. The RPC answers when the object has written the job row, and the work goes on
   in the object's lifetime. Before that row, only the
   [event of its receipt](../archive-catalog.md#archive-events) would find the
   mail of an object that stops. When the answer is an error or takes over 3
   seconds, the handler requests only the Workflow: the object may be running
   after all.
7. Errors are logged as fixed states, never with their text.

## Consequences

- Expected from receipt to push: 3 to 5 seconds instead of about 9. The first
  code mail in production took 4.7
  ([times](../processing-workflows.md#head-start)). The list, the
  preview and the mail page are ready earlier by the same amount.
- An owner is offered from the object, beside the extraction. Every mail the
  object takes is catalogued there, not only one that an owner rule matches.
- When the object stops after it requested the Workflow, the Workflow does the
  work at today's speed. When it stops in the second or two before that, for
  example because a deploy or a runtime update resets it, the event of its
  receipt requests the Workflow about a minute later (the five-minute repair
  before 2027-01-02). A push that was claimed but not sent is lost, as it
  already was in the Workflow.
- A Workflow that fails before its extraction can leave a mail that is already
  extracted and pushed. The mail is then readable, and routed or notified as a
  failed one as before.
- When the object cannot be reached, the owner is offered only after the
  extraction, as before ADR 0012. A Cloudflare outage of Durable Objects
  therefore slows owners down, but loses no mail.
- The location is a hint that counts when an object is first made. One made
  elsewhere stays there, and would need a new name.
- Cloudflare does not roll a Worker back past the version that created a Durable
  Object class. To turn the head start off, deploy a change that hands no mail
  over in `email()` (pass `null` to `afterStore`) and keeps the class.
- Large mail stays on the slower path. Mail that carries a code is a few KiB.

## Alternatives

- **Do the same in the email handler's `waitUntil`:** no Durable Object, but
  mail handled in the US keeps its slow round trips, and Cloudflare documents
  that such work can delay the SMTP reply.
- **Drop the Workflow:** its retries, checkpoints and history would have to be
  built again.
- **Queues instead of the Workflow:** still a delivery delay, and no choice of
  location.
- **Place the Worker near the catalog with a Placement setting:** Cloudflare
  documents that it applies to `fetch()` only, not to `email()`.
- **Push without waiting for the owner's answer:** codes that Pateat uses itself
  would alert too.

## Amendment: prepare while the mail is stored

Status: accepted by the owner. At 2026-12-24 13:42 UTC the owner asked how to
get faster still, and at 13:48 UTC answered "let's do that" to
the first of two plans, which changes no outcome. The second, a push that does
not wait for the owner's answer, is not accepted: about a third of the mails
with a code (23 of 70 since 2026-12-14) are handled by an exclusive owner and
would alert too.

The first code mail after the head start was pushed 4.7 seconds after receipt.
About 0.7 seconds went to storing the original and the receipt, 0.7 to waiting
for the exclusive owner once the code was read, and 1.2 to what the push reads
after that. Pateat and Kogane answer in 0.1 to 0.4 seconds (medians); the rest
of the wait was fumi's own sequential D1 round trips, which
[PR #677](https://github.com/risu729/fumi/pull/677) batches.

- `email()` also gives the object the bytes **before** it stores them
  (`prepare`). The object loads the rules and reads the text for the owner's
  offer from them, in memory. It writes nothing, offers nothing and sends
  nothing: every effect still starts at the RPC that follows the stored original
  and receipt, so a mail that could not be stored has none.
- The object extracts from the bytes it was given, not from a second read of R2.
  Their SHA-256 must be the receipt's, and the stored object's checksum must be
  the same before the extraction is recorded.
- While the owner is asked, the object reads what the push needs besides the
  answer: the rules' inputs and the devices. Which owner has the mail is read
  after the answer, and the push is claimed after that, as before. With it the
  object reads which rule set is the newest, and reads the rules again when they
  changed meanwhile. A code or link that expired meanwhile is not pushed.
- `prepare` is lost without harm: `accept` brings the bytes again, and reads the
  rules again if they could not be read. What it left
  for a mail that never follows is dropped after 30 seconds.
- Several owners are still asked one after the other (owner's question, 13:48
  UTC). No code mail since 2026-12-14 needed two, and asking both would let two
  owners take one mail.

## Amendment 2027-01-01: one parse, and no repeated stages

Status: accepted by the owner at 2027-01-01 17:53 UTC
([#773](https://github.com/risu729/fumi/issues/773)). How a stage tells that it
is done was chosen by agents.

- The object parsed each message twice, for the owner's offer and for the
  extraction. Now both read one parse, started in `prepare` or later. It stays
  in memory, and the SHA-256 is taken of the very bytes that were parsed. An
  offer and its extraction therefore always hold the same text.
- The Workflow's steps skip what the object finished: each stage checks the
  table it writes (`archive_sources`, `mail_extractions`, `mail_previews`,
  `mail_sign_in_links`, `mail_identity`, `plugin_deliveries`) and answers
  whether it changed anything. There is no separate column for the stage a mail
  has reached, because the object and the Workflow could both write it.
- A notice to the open lists follows only a stage that changed something. When
  the object or a step stops between a write and its notice, the next stage's
  notice brings the list up to date, or at the latest its own read every 60
  seconds.
