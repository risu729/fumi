# ADR 0026: Tell open lists about changes over a WebSocket

Status: accepted by the owner at 2026-12-23 19:17 UTC, who chose
"notify over a WebSocket" over a 10-second poll and over no change, knowing that
it adds fumi's first Durable Object and a notice at every place that writes.
Implemented by `src/mail-live.ts` and `web/live.ts`. No other ADR is amended or
replaced. The design below is an agent choice within that decision.

Date: 2026-12-23

## Context

An open [mail list](../web-client.md#mail-list) reads its newest page again
every 60 seconds, so mail that arrives after a quiet minute waits 30 seconds on
average for its row ([issue 485](https://github.com/risu729/fumi/issues/485)).
Worker invocations share no memory: the one that stores a mail cannot reach the
one that holds a page's connection. The [evaluation](../live-inbox.md) compares
the transports and their cost.

## Decision

- One Durable Object holds the WebSockets of the open lists, using the WebSocket
  Hibernation API. A page opens one while it is visible and shows the newest
  mail.
- The object sends only a fixed "changed" notice. It carries no mail content, no
  ID and no reason; the page then reads its newest page as it does today, under
  the same checks.
- Whatever writes something the list shows sends a notice after its write. A
  notice that fails or is slow never fails or holds up the write: it is a hint,
  and the poll is what guarantees the update.
- Keep polling every 60 seconds while connected, and at today's interval while
  not. Keep "Update now" and the pull. A search is not live.
- Opening a connection needs the Access JWT, `mail:read` and an `Origin` header
  that names fumi. The object closes a connection when its JWT expires.

## Consequences

- A change should show about a second after its write. The code, the preview and
  the outcome still follow the arrival by their own processing time, about 20
  seconds.
- A new writer has to send the notice too. One that forgets it shows its change
  at the next poll, up to 60 seconds later, with no error.
- The scheduled repairs (every five minutes, every hour since 2027-01-02) send
  no notice (agent): they write minutes late in any case, and the poll shows
  their work.
- A grant removed from `MAIL_GRANTS` or a session revoked in Access does not
  close a connection that is open, which goes on receiving content-free notices
  until the JWT expires. Each read it causes is checked as usual.
- The object keeps no record, so losing it loses only connections, which the
  pages open again.

## Alternatives

- **Poll every 10 seconds:** a change of a few lines, and what the evaluation
  recommended; up to 10 seconds of delay.
- **Server-sent events or long polling from the Worker:** no Durable Object, but
  a change counter that every writer raises and a query every second for each
  open page.
- **Send the changed rows:** the server would have to match them against each
  page's filters and order later changes, and mail content would take a new
  path.
