# Live inbox updates

An open [mail list](web-client.md#mail-list) hears of a change over a WebSocket
and reads its newest page again
([ADR 0026](adr/0026-notify-open-lists-over-a-websocket.md), owner, 2026-12-23
19:17 UTC). The [evaluation](#evaluation) below was written before that
decision.

## How it works

1. **A page connects.** While it is on screen and reaches the newest mail, the
   list opens a WebSocket to `/api/web/live` (`web/live.ts`). `src/http/http.ts`
   checks the origin and the Access JWT as for every request, and for this route
   also requires the `Origin` header and `mail:read`. `openMailLive`
   (`src/mail/mail-live.ts`) hands the connection to the Durable Object
   `MailLive`, one object for all pages, with the JWT's expiry.
2. **Something the list shows is written.** The writer then calls
   `notifyMailLive`, or `notifyMailLiveLater` where an API answer should not
   wait for it. The writers are the
   [head start](processing-workflows.md#head-start) of a new mail, the
   [processing Workflow's](processing-workflows.md) steps, the state functions
   of the web client and of MCP, the routing administration, and SMS ingest.
3. **The object sends `changed`** to every connection: always that one word,
   with no ID, reason or content.
4. **The page reads its newest page** as it does for a pull, under the
   same checks. It starts at most one read a second for notices, and one that
   comes during a read leads to another after it.

- **A new writer** of anything the list shows calls `notifyMailLive` after its
  write; in a Workflow, inside the step. A stage that wrote nothing answers
  `changed: false` and sends none, most often a Workflow step whose work the
  head start had done ([#773](https://github.com/risu729/fumi/issues/773)). So
  does a BIMI check that found no logo, which is all the list shows of it
  ([#777](https://github.com/risu729/fumi/issues/777)). `notifyMailLive` never
  throws and gives up after 2 seconds, logging
  `{"event":"mail_live","status":"not_notified"}`. The scheduled repairs send
  nothing, nor does a `set_mail_state` call that fails after some of its
  changes.
- **Without a notice** the list still reads every 60 seconds. While it has no
  connection, it reads every 5 seconds as long as its newest row is less than a
  minute old, as before ADR 0026.
- **Reconnecting.** The page pings every 30 seconds and gives the connection up
  when no answer comes within 10. It connects again after 1 second, then twice
  as long after each failure up to a minute, less a random part of up to half.
  Only an answered ping ends a series of failures.
  It reads once after each connection, for the notices it missed. A hidden page
  closes its connection.
- **When the sign-in ends** the object closes the connection with code 4401, by
  an alarm set to the earliest expiry. The page tries to connect again and
  fails; its next read says "Could not update".

The object stores only that alarm. Pings are answered without waking it.

### Production check

Checked on 2026-12-23 with real mail, after the deployment of
[PR 639](https://github.com/risu729/fumi/pull/639):

- A browser connected through Access received each notice fumi sent, the first
  about 0.4 seconds after the mail's processing job was created (the browser's
  clock against the server's).
- A list that was on screen asked for its newest page again about 0.1 seconds
  after a notice, when none of its timers was due (from the Worker's telemetry).
- Not observed: the new row appearing on the screen. `test/web-screens.mjs`
  covers it in Chromium with synthetic mail.

### How many notices a mail causes

Measured for [#777](https://github.com/risu729/fumi/issues/777) from the
Worker's telemetry, with the few notices of other writers counted too. The reads
are those that one list open all the time would make, calculated from the times
of the notices with the one-second limit above.

| Per live mail | 2027-01-01, 68 mails | 2027-01-02 05:20 to 08:53 UTC, 13 mails |
| --- | --- | --- |
| Notices | 11.9 | 6.8 |
| Reads of an open list | 7.1 | 4.7 |

- [#773](https://github.com/risu729/fumi/issues/773) came between the two. The
  notices left come at receipt, about 5 seconds later (routing) and about 12
  seconds later (BIMI). 55% of the 541 BIMI checks since 2026-12-26 found no
  logo; such a check now sends no notice.
- Most notices reach nobody, because no list is open: 0, 26 and 21 messages went
  out on 2026-12-30, 2026-12-31 and 2027-01-01, for about 800 calls of the
  object a day.
- Not done, as chosen by the owner at 2027-01-02 08:56 UTC: gathering notices in
  the object for half a second, which would leave 4.0 of the 4.7 reads and save
  no call, and a word for the kind of change. Both would change ADR 0026.

## Evaluation

Written on 2026-12-23 for
[issue 485](https://github.com/risu729/fumi/issues/485), before anything was
built: how an open mail list could show changes without a reload. Read from the
code and the linked documentation; nothing was measured for it. It recommended
option 1, a shorter poll, as the smaller change; the owner chose option 3.

### The list before

- The [mail list](web-client.md#mail-list) reads its newest page again 60
  seconds after the last read, or 5 seconds after it while the newest row is
  less than a minute old. It reads only while it is visible, and at once when
  the window comes back to the front.
- The 60 seconds are the delay to improve: mail that arrives after a quiet
  minute waits up to 60 seconds for its row, 30 on average. Its preview, code
  and outcome follow the arrival by about 20 seconds (median 21), whichever
  transport carries them.
- Only the list and its State and Handling filters do this, and only
  once the rows reach the newest mail. Results of a search (words, From, To,
  Date, Files) are not read again by themselves, because header searches read
  about a hundred catalog rows for each row.
- Each device with [notifications](web-client.md#notifications) on already gets
  a [Web Push](verification-codes.md#push) for mail that a push rule matches,
  today codes and sign-in links, whether or not the list is open. SMS and the
  classifier's alerts are not pushed.
- Every other page reads once, when it opens.

### Transports

"Delay" is what the design should give from the write in D1 to the list's own
read of it, without the time of that read. None was measured.

| | Delay | New parts | Ends when |
| --- | --- | --- | --- |
| Polling every 10 s | Up to 10 s | None | Never; each read is separate |
| Long polling | Up to the server's check interval, such as 1 s | A change counter in D1 and a waiting route | Each answer, then asked again |
| Server-sent events from the Worker | The same | The same counter and a streaming route | Runtime update, network change, D1's 1,000 queries per invocation (about 17 minutes) |
| WebSocket from a hibernating Durable Object | About 1 s or less | A Durable Object, a call to it from every writer, reconnection in the client | Runtime update, forced code update, network change, idle timeout |

#### Durable Object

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

#### Cost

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

#### Access and origin

- A same-origin WebSocket or `EventSource` request carries the Access cookie, so
  [`src/http/http.ts`](../src/http/http.ts) can check the JWT and the origin
  before it hands the connection on, as for any request. A WebSocket route must
  also require the `Origin` header: browsers do not apply the same-origin policy
  to WebSockets, and today a request without the header passes. A same-origin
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

#### Reconnection and lost connections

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

### What to send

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

### Fallback and manual update

Keep both, whatever the transport.

- **Polling** at 60 seconds while connected covers a lost or forgotten notice.
  While disconnected, use the interval without push.
- **Pull to update** costs nothing, and it is how the owner
  checks whether the list is current.

### Which views

| View | Worth updating | Why |
| --- | --- | --- |
| Mail list, with its State and Handling filters | Yes | New mail, SMS, codes and outcomes |
| Results of a search | No | Someone searching looks for mail already there, and each read is expensive; a pull reads them again |
| Mail page, opened within a minute of arrival, such as from a notification | Perhaps | The code, sign-in link or outcome can still be missing. A few reads of its own in the first minute are enough; no transport is needed |
| Sent mail | Not live | Delivery results arrive later. Reading again when the window comes back to the front, which it does not do today, would be enough |
| SMS page | No | Its text never changes; only its outcome can follow |

### Options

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
