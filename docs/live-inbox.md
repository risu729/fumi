# Live inbox updates

Evaluation of 2026-12-23 for
[issue 485](https://github.com/risu729/fumi/issues/485): how an open mail list
could show changes without a reload. Read from the code and the linked
documentation; nothing was built or measured for it.

**Decision:** the owner chose option 3 below, a WebSocket held by one
hibernating Durable Object with polling as its fallback, at 2026-12-23 19:17
UTC. [ADR 0026](adr/0026-notify-open-lists-over-a-websocket.md) holds the
decision and its design; it is not implemented yet. The evaluation had
recommended option 1, a shorter poll, as the smaller change.

## What happens today

- The [mail list](web-client.md#mail-list) reads its newest page again 60
  seconds after the last read, or 5 seconds after it while the newest row is
  less than a minute old. It reads only while it is visible, and at once when
  the window comes back to the front.
- The 60 seconds are the delay to improve: mail that arrives after a quiet
  minute waits up to 60 seconds for its row, 30 on average. Its preview, code
  and outcome follow the arrival by about 20 seconds (median 21), whichever
  transport carries them.
- Only the list and its Status, Outcome and `is:spam` filters do this, and only
  once the rows reach the newest mail. Results of a search (words, From, To,
  Date, Files) are not read again by themselves, because header searches read
  about a hundred catalog rows for each row.
- Each device with [notifications](web-client.md#notifications) on already gets
  a [Web Push](verification-codes.md#push) for mail that a push rule matches,
  today codes and sign-in links, whether or not the list is open. SMS and the
  classifier's alerts are not pushed.
- Every other page reads once, when it opens.

## Transports

"Delay" is what the design should give from the write in D1 to the list's own
read of it, without the time of that read. None was measured.

| | Delay | New parts | Ends when |
| --- | --- | --- | --- |
| Polling every 10 s | Up to 10 s | None | Never; each read is separate |
| Long polling | Up to the server's check interval, such as 1 s | A change counter in D1 and a waiting route | Each answer, then asked again |
| Server-sent events from the Worker | The same | The same counter and a streaming route | Runtime update, network change, D1's 1,000 queries per invocation (about 17 minutes) |
| WebSocket from a hibernating Durable Object | About 1 s or less | A Durable Object, a call to it from every writer, reconnection in the client | Runtime update, forced code update, network change, idle timeout |

### Durable Object

Worker invocations share no memory, so the invocation that stores a mail cannot
reach the one that holds a page's connection. Either the holder asks D1 again
and again (long polling and server-sent events above), or both meet in a Durable
Object. One object is enough for one owner.

- With the
  [WebSocket Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
  the object leaves memory while its sockets stay connected.
- Server-sent events have no such mode. An object that holds an open stream
  stays in memory, so it gives up the reason to use one.
- Fumi deploys on every merge. Hibernated sockets survive a normal deploy; a
  forced code update closes them.

### Cost

Prices are of
[Workers](https://developers.cloudflare.com/workers/platform/pricing/) and
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)
on Workers Paid. Cost does not decide between the options for one owner.

- **Polling:** one page visible all day at 10 seconds makes 8,640 requests a
  day, about 260,000 a month, of the 10 million included. D1 includes 25 billion
  rows read a month, so each of those reads could scan about 95,000 rows before
  anything is charged. A page of the unfiltered list reads about 400 (synthetic
  data, 2026-12-11). A filter that few mails match, such as `is:spam`, can read
  every live mail, a few thousand rows with a few index lookups each. Check
  `rows_read` of that case before changing the constant.
- **Long polling and server-sent events from the Worker:** Workers bill CPU time
  and not duration, so waiting is free. A check every second is 86,400 small D1
  queries a day for a page visible all day.
- **Hibernating WebSocket:** a connection is one request and messages to the
  page are free. Fumi would send a few notices per mail, far below the 1 million
  requests included. Duration counts only while a handler runs.
- **WebSocket without hibernation, or a stream held by an object:** billed for
  the whole time it is open. At 128 MB one object in memory all month is about
  324,000 GB-s, of 400,000 included.

### Access and origin

- A same-origin WebSocket or `EventSource` request carries the Access cookie, so
  [`src/http.ts`](../src/http.ts) can check the JWT and the origin before it
  hands the connection on, as for any request. A WebSocket route must also
  require the `Origin` header: browsers do not apply the same-origin policy to
  WebSockets, and today a request without the header passes. A same-origin
  `EventSource` request sends no `Origin`, so its route cannot require one.
- Access is asked only when a connection opens. The server must therefore close
  it when the JWT expires. Otherwise a page keeps receiving notices after the
  sign-in ends: Cloudflare's
  [design guide](https://developers.cloudflare.com/reference-architecture/design-guides/identity-gated-edge/)
  says not to assume that ending the access closes an open connection.
- After the sign-in ended, Access answers a new connection with a redirect to
  its login page. Neither API tells the page so: a WebSocket reports only that
  it closed, and `EventSource` either
  [stops or keeps retrying](https://html.spec.whatwg.org/multipage/server-sent-events.html),
  depending on how the browser treats the redirect. The page finds out from its
  next ordinary read, which already shows "Could not update" and a reload.

### Reconnection and lost connections

- `EventSource` reconnects by itself after a network error; a WebSocket needs
  its own reconnection with a growing, randomized wait. Long polling and polling
  need neither.
- A phone that changes network can leave a connection that looks open and
  carries nothing. A ping from the page every 30 seconds or so finds it, and
  also keeps Cloudflare from closing an
  [idle WebSocket](https://developers.cloudflare.com/network/websockets/). The
  object can answer pings without waking (`setWebSocketAutoResponse`).
- Notices sent while a page was disconnected are lost. One ordinary read after
  each connection covers all of them, so no replay or event ID is needed.
- The page should close its connection while it is hidden and open it again when
  it is visible, as polling stops today.
- Over HTTP/1.1 a browser allows six connections to a host, and an event stream
  in each tab uses one. HTTP/2 and WebSockets do not have that limit in
  practice.

## What to send

Send only "something changed", and let the page read its newest page as it does
now.

- **The full list** repeats 50 rows for each change and would have to be built
  for each page's own search and filter.
- **The changed row** needs the same: the server has to decide whether the row
  matches the query, and what left the list. The page would also need the
  preview, code and outcome as later changes, in order. A notice carries no mail
  content, so nothing private passes through a new path.
- **A notice** can come at each step (stored, extracted, decided, state changed,
  SMS stored). The page joins notices that arrive within a second or so into one
  read, and one read at a time already holds.

Its weak point is the writers. Mail receipt, MIME extraction, the preview, code,
sign-in link and logo steps, routing, mail state, SMS and the Cron repairs each
write something the list shows, and each would have to notify after its write. A
forgotten one shows its change only at the fallback poll.

## Fallback and manual update

Keep both, whatever the transport.

- **Polling** at 60 seconds while connected covers a lost or forgotten notice.
  While disconnected, use the interval without push.
- **Pull to update** and "Update now" cost nothing, and they are how the owner
  checks whether the list is current.

## Which views

| View | Worth updating | Why |
| --- | --- | --- |
| Mail list, with its Status, Outcome and spam filters | Yes | New mail, SMS, codes and outcomes |
| Results of a search | No | Someone searching looks for mail already there, and each read is expensive; "Update now" stays |
| Mail page, opened within a minute of arrival, such as from a notification | Perhaps | The code, sign-in link or outcome can still be missing. A few reads of its own in the first minute are enough; no transport is needed |
| Sent mail | Not live | Delivery results arrive later. Reading again when the window comes back to the front, which it does not do today, would be enough |
| SMS page | No | Its text never changes; only its outcome can follow |

## Options

Codes gain least, because their own processing takes about 21 seconds. For a
mail that arrives after a quiet minute, a code would show about 34 seconds after
the arrival on average today, 24 with option 1 and 22 with option 3 (calculated,
not measured).

1. **Poll every 10 seconds**, recommended by the evaluation. `REFRESH_MS`
   becomes 10,000. Keep the 5-second turn after an arrival, and the minute's
   wait while reads fail, which needs its own constant then. A visible phone
   page makes six times the requests it makes now; the effect on its battery was
   not measured.
2. **Also read when a push arrives.** The service worker (`public/sw.js`) can
   tell open pages that a push came, and they read at once. This needs no new
   server part and suits codes, but covers only pushed mail and only devices
   with notifications on. It adds to option 1.
3. **WebSocket and Durable Object**, chosen by the owner. Changes appear in
   about a second. It adds the first Durable Object, a call in every writer, the
   expiry of open connections and reconnection, each with tests. Choose it if 10
   seconds is too slow in use.

Long polling or server-sent events from the Worker come close to option 3
without a Durable Object, but need a counter that every writer raises (or D1
triggers) and a query every second for each open page. They save little over
option 3 and are not recommended.
