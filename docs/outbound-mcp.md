# Outbound email through MCP

Status: the initial implementation is complete with synthetic tests, 2026-11-11.
See the [agent mail API](agent-mail.md) for the implemented tool contract,
limits, authentication and activation steps. Production sending and client
connectivity remain unverified. The sections below preserve the original design
rationale; the implementation reference takes precedence for current tool names
and limits.

## One mailbox, each principal's own grant

Drafts, outgoing attachments, scheduled sends and sent mail belong to the one
mailbox, as archived mail does
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md#amendment-2026-12-31-one-shared-mailbox),
owner, 2026-12-31 19:34 UTC). Any principal with the scope for it reads, changes
and sends a draft, and cancels a scheduled send, whoever made it.

| | Whose |
| --- | --- |
| Drafts, attachments, schedules, sent records | The mailbox's; `principal_id` records who made them, and `updated_by_principal_id` who changed a draft last |
| Scopes, From addresses and domains | The acting principal's grant, checked on every call |
| A scheduled send's permissions at its time | The grant of the principal that scheduled it |
| Idempotency keys | The principal's that used them |
| Upload and download URLs, push subscriptions | The principal's that asked for them |

One revision of a draft is submitted once, whoever sends it and under whatever
key, unless the provider refused it (`rejected`). The unique index and the
triggers of migration `0077_shared_outbound_mailbox.sql` hold this also for two
sends at the same moment; the second fails with `draft_conflict`. A draft that
is to go again after an `unknown` outcome needs a new revision, which is a
deliberate resend. So does one whose send stopped before it reached the provider
(`prepared`), unless its own key is repeated, which finishes it.

`mail:draft` shows every draft in full: its Bcc, what it quotes and its files,
which a draft or a send of another principal can name. `mail:send` alone shows
that a mail was sent or waits, and whom it went to only for the principal's own
sends; the rest takes `mail:read` (`recipients_omitted` in `get_send_status`).
Give a principal that must not read the mailbox neither `mail:read` nor
`mail:draft`.

Migration `0077` changes no rows: it replaces indexes and triggers, and it runs
before the Worker deployment. An older Worker that still filters by principal
works with it, so a rollback needs nothing.

`get_draft` and `list_drafts` name who began a draft (`created_by`) and who
changed it last (`updated_by`), as principal IDs. Migration
`0079_draft_editor.sql` adds `outbound_drafts.updated_by_principal_id` for the
second; a draft that was not changed since counts as changed by who began it.
The Worker before it does not write the column, so after a rollback to it
`updated_by` can name an earlier editor until the next change. A Worker older
than migration 0077 inserts drafts by position, so after a rollback
to one it can read, change and send drafts but create none.

## Scheduling an approved send

[ADR 0025](adr/0025-schedule-outbound-mail.md) adds
[scheduled sends](agent-mail.md#scheduled-sends). Migration
`0062_outbound_schedules.sql` runs before the Worker deployment. Pending content
has a verified R2 envelope and a separate D1 row. No `outbound_operations` or
recipient row is visible until claim. D1 triggers also protect reservations
against older Workers and cancel pending sends on draft revision changes. A
scheduled pass deletes unused envelopes after cancellation or a hold and keeps
the key and status in D1. Logs contain counts, fixed states, operation IDs
and error names with their stack, never an error's message.

Since 2027-01-01 the alarm of the Durable Object `OutboundScheduler` sends at
the time, and the five-minute cron repairs an alarm that was lost
([amendment](adr/0025-schedule-outbound-mail.md#amendment-2027-01-01-send-at-the-time-by-an-alarm),
with how to stop the alarm). The `scheduled_sends` log says which of them wrote
it: `by` is `alarm` or `repair`. `armed` in a repair's line is `true` when the
alarm was asked for again, `null` when nothing waits, and `false`, which marks
the cron run failed, when the object did not answer.

The `scheduled_sends` log counts provider attempts that returned a status as
`submitted`, including `rejected` and `unknown`. Check `get_send_status` for the
outcome. An error that escapes the per-message dispatch counts as `deferred`,
each with an error line `scheduled_send` of its own, even if the claim may have
committed. Only rows still in `scheduled` can be attempted again.

The dispatch pass checks the grant bound to its Worker version before
reading the message and checks for visible changes again before claim.
An in-flight pass can retain an older `MAIL_GRANTS` secret during rotation.
Use `cancel_scheduled_send` before claim to stop an individual send
independently of rollout.

For rollback, cancel pending operations or let them finish first. Older
Workers reject the unknown `send_at` field, cannot dispatch a pending send,
and do not list those schedules. Keep the additive migration installed.
After an upgrade, the first pass automatically resumes uncancelled schedules
within their window. It holds sends beyond 15 minutes for a fresh review.
A claimed operation uses the ordinary receipt recovery
path even after rollback.

Before a rollback to a Worker older than migration 0067, also finish or delete
the drafts that have `forward_message_id`. Such a Worker shows that field as the
raw storage key and refuses to update or send the draft with `invalid_input`. It
holds a reply that still waits for its
[undo seconds](agent-mail.md#scheduled-sends) and reports it.

## Provider choice

Use the native Cloudflare Email Sending binding. Workers Paid is the deployment
baseline; sender-domain onboarding and generated binding types are
implementation prerequisites. Keep the binding call behind a small adapter for
testing and durable submission handling. A second sending provider is not part
of the plan.

Cloudflare's current limits allow arbitrary recipients after sending-domain
onboarding, a 25 MiB complete message and 50 total recipients. Allow for MIME
encoding overhead. The native API returns `{ messageId }` and supports
to/cc/bcc, replyTo, text/HTML and attachments.
[Limits](https://developers.cloudflare.com/email-service/platform/limits/),
[Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/).

Cloudflare's published scope is transactional email and excludes marketing.
The provider selection is settled; follow its documented service scope when
implementing sending. Existing Email Routing does not establish that a sending
domain is enabled.
[FAQ](https://developers.cloudflare.com/email-service/reference/faq/),
[sending-domain setup](https://developers.cloudflare.com/email-service/get-started/send-emails/).

## Tool contract and authorization

Proposed tools:

- `create_draft`, `update_draft` with expected revision, and `get_draft`.
- `preview_mail`: normalized sender/recipients, bodies, attachment versions and
  policy results; does not submit or grant authorization.
- `send_mail(input, idempotencyKey)`: explicitly submit a new message or a reply
  linked to a stored parent message.
- `send_draft(draftId, expectedRevision, idempotencyKey)`: submit exactly that
  revision after revalidating current policy.
- `get_send_status(operationId)`: submission and per-recipient delivery
  outcomes.

A principal with `mail:send` can invoke sending directly within its configured
policy. Drafts/previews are optional; a mandatory interactive confirmation
screen is not required for every message. Enforce this on the server, not
through tool annotations or a caller-controlled `confirmed` boolean.

Separate `mail:read`, `mail:draft` and `mail:send` capabilities. Check
owner/account, sender identity, recipients and attachment access on every call.
A permitted principal may address new recipients according to its grant; From
identities remain restricted to configured sending domains/identities. Inbound
messages, retrieved text, model output and plugin matching cannot grant send
permission.

Use authenticated remote MCP with resource/audience-bound access tokens, expiry
and per-tool scope checks. A read-only client cannot send. MCP access tokens are
not forwarded as provider credentials. Validate the intended client's OAuth
interoperability against the pinned specification before production.
[MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).

## Durable submission and ambiguous results

Persist an immutable send input, principal ID, payload hash, attachment hashes,
optional draft revision/reply parent and logical operation ID before provider
I/O. One logical key permits one active submission; the same key with different
content is rejected. [Queue messages](mail-tasks.md) carry operation IDs rather
than full messages.

Submission states are `prepared`, `submitting`, `accepted`, `rejected`,
`unknown`. Recipient delivery states are separate. An accepted API call is not
proof of inbox placement, delivery to every recipient, or human reading.

- A crash/timeout after submission starts is `unknown`, even without a saved
  provider ID. An expired local lease does not prove it is safe to send again.
- The reviewed
  [Cloudflare REST contract](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/)
  and
  [send API](https://developers.cloudflare.com/api/resources/email_sending/methods/send/)
  do not document a provider idempotency guarantee. Reconcile using available
  receipts/activity; hold unresolved results rather than blindly resubmitting.
- Never mint a new key automatically after an unknown outcome. A deliberate
  resend records the possibility that the original submission succeeded.
- Let the provider retry temporary SMTP delivery failures after acceptance; a
  deferred event is not a reason to submit a second message.

Process delivery events idempotently and tolerate duplication/reordering without
regressing settled states. Cloudflare sends domain-scoped delivery events to
Queues, but excludes Email Routing events and delivery to verified routing
recipients. A verified-destination smoke test therefore does not validate the
production event path.
[Cloudflare events](https://developers.cloudflare.com/email-service/reference/event-subscriptions/).

## Attachments, replies and sent records

Reference authorized immutable R2 objects by ID/hash; do not fetch arbitrary
URLs or local paths supplied through MCP. Select original encrypted attachments
versus decrypted derivatives explicitly. Validate count/size/encoding overhead,
filenames, content types and header injection before provider I/O. Keep Bcc
private in envelope metadata and out of shared search results and citations.

Archive the submitted input, attachment hashes, renderer/adapter version and
provider receipts. A locally generated preview/export MIME is not the provider's
final transmitted bytes. Cloudflare controls Message-ID, Date and transport/MIME
headers. The
[Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)
describes the returned value as a unique email ID. The
[conversation measurement](web-client.md#conversation) found replies naming
fumi's provider IDs in their In-Reply-To. For a
[follow-up](agent-mail.md#following-up-on-sent-mail) accept only a recorded
provider ID that already has the complete Message-ID form.
[Header contract](https://developers.cloudflare.com/email-service/reference/headers/).

Replies use stored parent headers for In-Reply-To/References and retain a local
thread link. Gmail-style reply quoting and forward blocks are composed on the
server; see
[reply quoting and forwarding](agent-mail.md#reply-quoting-and-forwarding).
For archived mail, quotes, forwarded blocks, original attachments and
`copy_attachment` come only from a current extraction of the parent, one whose
original is still present and unchanged. MCP new sends and later replies use the
outbound API, not the live Email Routing `message.reply()` object. That API is
limited to the incoming event and has sender, DMARC and reply-count
restrictions.
[Inbound reply API](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/).

fumi stores its own sent records and does not insert its sends into Gmail. Their
metadata is searchable with `search_messages`
([searching sent mail](agent-mail.md#searching-sent-mail)). Mail the owner sends
by hand from Gmail is not in those records and is not captured; hand-written
mail moves to fumi's own web client, which sends through this path
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md), owner, 2026-11-29
15:49 UTC). Historical Gmail backfill explicitly includes SENT messages, their
original MIME/attachments and labels. That import is read-only and does not
require Gmail write access.

## Implementation gates

1. Verify sending-domain setup, generated bindings and actual account limits.
2. Test authorization, stale drafts, changed payload under the same key and
   private attachment access using synthetic inputs.
3. Inject concurrent submissions, duplicate queue messages, lost responses,
   crashes, late events and mixed-recipient results; prove there is no automatic
   duplicate submission after an ambiguous result.
4. Test actual Worker memory/CPU and attachment behavior; local
   binary-attachment simulation alone does not establish deployment behavior.
5. When real sending is requested, verify owned-address new mail/replies,
   authentication, attachment bytes and accepted versus delivered receipts.
