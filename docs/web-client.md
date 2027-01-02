# Web client

fumi's own web client for the owner
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md),
[ADR 0013](adr/0013-web-client-server-rendering-and-libraries.md),
[ADR 0030](adr/0030-redesign-the-web-client.md)). This page says what is
implemented. The order of the remaining work is in the
[roadmap](roadmap.md#phase-4-owner-web-client).

## Status

Implemented: the build, [To do](#to-do), the home screen at `/`,
[all mail](#mail-list) and the [search](#search) on one screen at `/mail`, the
[sent list](#sent) at `/sent` with a page for each mail sent through fumi at
`/sent/<id>`, [SMS](#sms) among the lists' rows with a page for each at
`/sms/<id>`, the [mail page](#mail-page) at `/m/<id>` with the mail's HTML in a
frame that runs no scripts (its remote images loaded through fumi, and the
images attached to it), or its text, and its [files](#files-of-a-mail) in a
viewer that shows images and PDFs and downloads every file, the settings screen
at `/settings` ([notifications](#notifications) and the devices that get them,
the signed-in identity and what it may do in words), [writing](#writing) at
`/write` and under a mail, with the [drafts](#drafts) at `/drafts` and mail that
waits for [its time](#scheduled) at `/scheduled`, the web app manifest, the
icons and the service worker.

The redesign of [ADR 0030](adr/0030-redesign-the-web-client.md) is built in
parts: its look, the two-line rows, To do as the home screen and the
[panes](#places-and-panes) of a wide window, and the settings are in.

## Requests

`src/http/http.ts` decides by path. `/mcp`, `/mcp/…`, `/api`, `/api/…` except
`/api/web/…`, and `/.well-known/…` are the API's paths and behave as before.
Every other path belongs to the web client:

1. The request must target the API origin, and an `Origin` header, when present,
   must name it (`403 origin_not_allowed`).
2. The Access JWT must verify and name a principal with a grant
   (`401 authentication_required`, `403 grant_required`). These answers are
   JSON, as for the API: Access signs the owner in before a request reaches the
   Worker.
3. `src/http/http.ts` then imports `src/web/web-app.ts`. The import is dynamic,
   so the email, queue, cron and Workflow handlers never evaluate React or
   TanStack Start; `test/artifact.mjs` checks that the built entry has only a
   dynamic import of that chunk.

`src/web/web-app.ts` answers in this order:

| Request | Answer |
| --- | --- |
| `/api/web/fn/…` | A TanStack Start server function. `GET` or `POST` only (`405 method_not_allowed`). `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Dest: empty` and `X-Requested-With: XMLHttpRequest` are all required, and a `POST` also needs an `Origin` header that names the API origin (`403 cross_site_request`). `Cache-Control: no-store`. |
| `/api/web/mail/<id>/html`, `…/image/<key>`, `…/inline/<index>`, `…/attachment/<index>`, `…/pdf/<index>` | A mail's cleaned HTML for its frame, its remote images, its attached images, its attachments and the bytes of its PDFs for PDF.js: see [Mail HTML](#mail-html) and [Mail page](#mail-page). |
| `/api/web/bimi/<sha256>.png` | A sender's BIMI logo, `GET` or `HEAD`, only for `Sec-Fetch-Dest: image` from the same origin under `mail:read`: see [BIMI logos](bimi.md#showing-it). |
| another `/api/web/…` path | `404 not_found` |
| not `GET` or `HEAD` | `405 method_not_allowed` |
| a file of the build | The file from the `ASSETS` binding. `/assets/…` (named by content): `Cache-Control: private, max-age=31536000, immutable` and `Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'`, the policy of PDF.js's worker, which a worker takes from its own response and not from the page. Other files (`/sw.js`, `/manifest.webmanifest`, the icons): `Cache-Control: no-cache`. |
| anything else | The page, rendered by TanStack Start on the Worker. `Cache-Control: no-store` and the Content Security Policy below. A path with no route is Start's 404 page. A request whose `Accept` header excludes HTML gets Start's `406`. |

Start decodes a path before it looks for a server function, so `/%61pi/web/fn/…`
is a page path in this table and a server function to Start. `web/start.ts`
therefore applies the same method and header check (`web/script-call.ts`) to
everything Start runs as a server function: under such a spelling too, only a
script's call is answered, and any other request gets `403` or `405` from Start.
A spelling that still begins with `/api/`, such as `/api/%77eb/fn/…`, is an API
path: `404 not_found`.

Some spellings are redirected, always to a path on this origin
(`test/artifact.mjs` checks the origin): the `ASSETS` binding answers `//sw.js`
with `307` to `/sw.js`, and Start answers a trailing slash with `307` and a
doubled leading slash with `308` to the plain path. A redirect from the `ASSETS`
binding under `/assets/` gets `Cache-Control: no-cache`, not the long lifetime;
Start's redirects get `no-store`.

Every answer has `X-Content-Type-Options: nosniff` and
`Referrer-Policy: no-referrer`. The Worker runs before the files
(`assets.runWorkerFirst` in `cloudflare.config.ts`), so no file is served
without the JWT check.

A page's policy, with a new nonce for each response:

```text
default-src 'none'; script-src 'nonce-<nonce>' 'strict-dynamic'; style-src 'self';
img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self';
manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self';
frame-ancestors 'none'
```

Cloudflare's edge can add scripts of its own to HTML it proxies, and it gives
them the response's nonce, so this policy does not stop them. On 2026-12-11 at
06:23 UTC the deployed page carried the Web Analytics script
(`static.cloudflareinsights.com/beacon.min.js`). The owner decided at 06:35 UTC
that such features are turned off for personal-use sites in the Cloudflare
configuration (risu729/infra), not with `Cache-Control: no-transform` from the
Worker
([roadmap](roadmap.md#phase-4-owner-web-client)).

## Server code and the principal

The Worker passes `{ principal, nonce, mail, write, push }`
(`src/web/web-context.ts`) to Start for each request. Server functions read it
with `requestContext()` (`web/request-context.ts`); the principal never comes
from the request's own content. `mail`, `write` and `push` are sets of functions
already bound to that principal, not the Worker's bindings: the UI code cannot
name another principal, and the browser's program needs no Workers types.
`web/start.ts` lists Start's own same-origin check for server functions, the
header check above, and adds `X-Requested-With` to the browser's calls.

## Places and panes

The places are To do (`/`), All mail (`/mail`), Sent (`/sent`) and Settings
(`Shell` in `web/shell.tsx`): along the bottom on a phone, where Settings is an
icon at the top of a place instead, and down the left side from 768 px.

From 1,024 px (Tailwind's `lg`) a list and what it opens stand side by side, as
the owner asked for the laptop with the phone (2026-12-24 12:00 UTC: "bring the
PC screens into line together with these"): the places (208 px), the list (360
px, 424 px from 1,280 px) and the mail, SMS or send, each scrolling by itself
(`web/routes/_panes.tsx`). Nothing opened yet, the third says "Choose a mail to
read it here." and lists the [keys](#keyboard-shortcuts).

- **The list stays.** The frame draws the list, not the list's own route, so the
  same list with its rows, its place and its connection stays while one mail
  after another is opened beside it. The open mail's row is marked. A state set
  in the mail shows on its row at once, and one set by a swipe in the mail
  (`web/state-news.ts`).
- **Addresses** are the phone's: `/m/<id>` is the mail, whatever stands beside
  it. A mail opened by its address alone (a notification, a link) has All mail
  beside it, read in the browser after the mail, and a send has Sent. The Worker
  does not know the window's width: its HTML of a mail leaves room for the list
  on a wide window and has none.
- **The list is not read** when that read fails: "The list could not be loaded."
  with Try again, read again also when the window comes back to the front or
  online. Back from Settings, the list beside the mail is the one that was
  there.
- **The keyboard** goes on in the mail that was opened: its pane takes the
  focus, so Tab and the keys that scroll do not go through every row of the list
  first.
- **Back.** The list being there, a wide window has no back arrow. The browser's
  Back goes to the mail opened before, then to the list with nothing opened. On
  a phone the arrow goes back in the app's history when there is one, else to
  `/` (or `/sent`).
- **What scrolls** is the list's pane on a wide window and the page on a phone
  (`web/wide.ts`): the reading of further rows, the kept place and the pull
  below follow it. A list beside a mail stays where it was scrolled to, also
  after Back. A read of the same address puts nothing back to an earlier place
  (`web/router.tsx`).
- **Rows hold their place** (`placeAt` in `web/live-list.tsx`): when rows come
  or go above the screen, the first row on it that stays in its part of the list
  stays where it is. A mail that goes from New up to Kept does not take the
  screen along. So does a list whose first lines, the codes, expire.
- **Print.** Only the mail is printed, not the list beside it.

### Keyboard shortcuts

Single letters, as in other mail apps (`web/shortcuts.ts`), on every width: a
tablet can have a keyboard too.

| Key | What it does |
| --- | --- |
| J, K | The older or the newer mail: the row below or above the one that has the focus, or the mail after or before the open one. With neither, the first row on screen |
| E, S | Done, Keep: on the chosen rows, else on the row that has the focus, else on the open mail, which goes on to the next one as its button does |
| R | Answers the open mail ([writing](#writing)) |
| F | The files of that row or of the open mail, in the [viewer](#files-of-a-mail) |
| X | Chooses that row, or the open mail beside its list ([choosing several](#choosing-several)); with neither, it starts choosing |
| C | Copies the code of that row or of the open mail; with neither, the newest code at the top of To do |
| `/` | Goes to the search box, on All mail if the list on screen has none |
| Escape | Stops choosing; closes what is written and keeps its draft; from an opened mail back to its row in the list, which on a narrow window comes back in its place |

- **The focus decides.** A row that has the focus comes first, then the open
  mail. A mail that is opened takes the focus, so the keys are for it until
  Escape goes to its row. When the open mail's row has left the list, as with
  the last Done on To do, J, K and Escape go on in the list. On To do a row
  whose state is set leaves its heading, and the row after it has the focus at
  once, so E after E works through the list; refused, the row has the focus
  again.
- **A row that leaves by itself** (somebody else decided) gives the focus to the
  one after it, where E and S do nothing for 0.8 s: they were meant for the row
  that left.
- **They rest** while something is typed, with Control, Alt, Command or Shift
  held (but `/` where the keyboard has it on Shift), while an input method is
  picking a word, and under an open sheet or the file viewer. A key held down
  only goes on through rows. E and S do nothing on a mail while another one is
  on its way, and the 0.8 s in which a second tap of Done does nothing hold for
  them as well.
- **In the mail's own text** they work too: the frame runs no script, so the
  page listens on its document.
- **Where they are named**: in the third pane while nothing is open, on Done and
  Keep over the mail on a wide window, and in the arrows' tooltips.

### Choosing several

The states of several rows are set in one go (`web/selection.ts`,
`web/set-several.ts`), on To do, All mail and its search, by a sign-in with
`mail:state`.

- **Starting.** A finger that rests on a row chooses it, when the browser would
  open its own menu for a link (which does not open then), or after 0.45 s
  without moving 8 px; X does with the keyboard; and To do has the button
  "Select several" at its top.
- **While choosing**, every row has a box at its left and is a checkbox: a tap
  anywhere on it, Space or Enter chooses it or takes that back. Nothing swipes,
  and the paperclip opens no files. A bar has a cross that stops, "3 selected",
  Keep and Done: in place of the app's places on a phone, and at the foot of the
  list on a wider window.
- **What becomes of it** is said over the foot of the screen: "Done: 3 mails"
  with an Undo, which gives each mail the state and the note it had. Rows that
  read so already count as done and are not written again. When some could not
  be set it says why: "Done: 2 of 3. Imported mail has no state" (or "Older
  mail", received before the start time), "Someone changed the rest meanwhile.",
  or "Try the rest again.", where the rest stays chosen.
- **It ends** with that, with Escape or the cross, and when another list is
  shown. While the states are being set no row is chosen or taken back, and an
  answer that comes after the list was left changes no choice on another one.

## While something loads

The owner asked for these screens on 2026-12-24 at 11:37 UTC ("design the
screens shown while something loads as well, as some of it takes long";
`web/waiting.tsx`). A screen shows that it waits once its read has taken 200 ms,
so a quick read does not flash, and what waits has the shape of what comes, so
nothing moves when it is there. The gray lines pulse, and stand still for a
browser that asks for less motion. A page opened by its address or reloaded has
none of this: the Worker sends it with its rows or its mail in it.

- **A list** has its own top (To do's name, the search box, "Sent") and gray
  rows down to the end of the screen. A list the owner comes back to shows the
  rows it had instead, while it is read again.
- **A search** says "Searching mail" over the gray rows, with Cancel, which goes
  back to what was on screen before it and gives the search up. A condition
  chosen meanwhile starts another search in its place.
- **Going back** from any of these before it has its answer finds the screen it
  left at its place (`web/places.ts`). A list's answer is kept for six hours, so
  going back to it does not wait at all.
- **Older rows** come where three gray ones stand at the end of the list.
- **A mail, SMS or send** opens with what its row said, in the places its page
  has for them: the subject, the sender with its logo, and the time
  (`web/opening.ts`), and gray lines for its text. The arrows and the way back
  work meanwhile. Opened from anywhere but a list, its head is gray too.
- **The HTML of a mail** is read by its frame after the page, which keeps the
  gray lines over the frame until then. A picture that has not come is a gray
  place, as large as the mail says it is.
- **The text could not be loaded.** The page keeps what the row said and says
  "The text of this mail could not be loaded." with Try again, which loads the
  address anew, so that a sign-in that ended goes through Access again. When
  only the frame failed (offline, or any answer that is not the mail), it is the
  frame alone that is read again, and the page after a second failure.

A file has its own ([files of a mail](#files-of-a-mail)).

## To do

The home screen (`web/todo.tsx`, server function `getToDo`): what is still to
do, as [mail state](mail-state.md#the-web-client) has it.

1. **Codes and links** that still work (`web/live-codes.tsx`), of the mail and
   SMS below, newest first. A code in large type, as the mail wrote it
   (`L-236213`), with a Copy button named "Copy code 236213" after `value`,
   which is what it puts on the clipboard; for two seconds the button says
   "Copied", or "Not copied" when the browser refused. "Expires in 9 min" when
   the mail stated its lifetime, else "Arrived 4 min ago". A sign-in link
   ([sign-in links](sign-in-links.md#in-the-web-client)) as "Opens" and the end
   of its host, where its registrable domain is, so
   `accounts.example.com.evil.example` cannot pass for `accounts.example.com`;
   "From example.com, verified"; and a Sign in button that opens it in a new tab
   (`rel="noopener noreferrer"`). The rest of a line opens the mail. Each leaves
   by itself once it has expired, by the browser's clock.
2. **Kept**: every kept mail and SMS with its note, at most 50, then "See all
   kept mail".
3. **New**: the new ones, newest first, read on downwards and kept up to date as
   [All mail](#mail-list) is. "See done mail" follows the last one.

With neither kept nor new mail it says "Nothing to do". Before a start time is
set, no mail is new.

An address the list had while it was `/` leads to All mail with the same `q`,
`type`, `before` and `page`; `/?show=not-notified` to
`/mail?q=-outcome:notified`; `/?show=todo` is To do, or `/mail?q=is:todo` when
it also has a `type`.

## Mail list

`/mail`, "All mail", lists live mail (`email_routing` originals), newest first,
50 rows a page (`src/web/web-mail.ts`, `web/all-mail.tsx`, `web/live-list.tsx`).
One row per original, so two deliveries of one message to two addresses are two
rows, each with its own dispatch outcome. Imported mail is reached by
[search](#search), on the same screen ([one screen](#one-screen)).

### One screen

The list and the search are one screen, as the owner asked on 2026-12-18 at
15:24 UTC ("did you also fix the mess of having two kinds of search screen?"),
with the design of `fumi-design/web-client/unified-search-proposal.md` (v2,
reviewed). Before, the search was `/search` with a back arrow, its own filters
(Status, Outcome, Spam) and "More results" links, and the list had its own
(`?show=not-notified`, `?show=todo`); a filter picked on the list moved to the
search without a word.

- **The address says what is shown.** `?q=` holds the query, the same text the
  MCP search tools take, and `?type=mail` or `?type=sms` the kind. The box shows
  the query's words, and under it stand its [conditions](#conditions); every one
  is offered whatever is shown.
- **Who reads it.** With nothing in `q`, or only a state (`is:new`, `is:kept`,
  `is:todo`, `is:done`, `is:unmarked`), a result (`outcome:<result>`,
  `-outcome:<result>`, including several choices per operator) and the spam flag
  (`is:spam`), the list reads it itself (`listReads` in `web/search-query.ts`,
  `listFilterSql` in `src/search/query-parser.ts`): live mail and SMS, newest
  first, both ways, kept up to date, with the clauses the search tools use for
  those operators, so `/mail?q=is:done` lists what `search_emails` with
  `is:done` finds (copies included). Anything else (words, From, To, Date,
  Files, `-is:spam`, `subject:`, `in:`) is the [search](#search): live and
  imported mail, no SMS, a line above the rows says "Mail only". With SMS alone,
  the search's conditions are not offered, words typed in the box are a search
  of mail, and an address that has them says "SMS are found by State and
  Handling alone." with a link to search mail.
- **Results.** They scroll on downwards as the list does (the search's own
  position in `?page=`), and a return from a mail finds the rows and the place
  it left. A pull reads the first results again in their place;
  the search is not read again by itself, as header searches read about a
  hundred catalog rows per row.
- **Old addresses.** `/search?q=x` answers with a redirect to `/mail?q=x` (a
  `page` of it is dropped), keeping `type`; [To do](#to-do) has those of `/`. A
  page opened before the change that still sends `show` to the list's server
  function is read the same way.
- **The box** opens what can narrow the list, and lists every operator it takes
  behind "Search operators".

These are the rows the MCP tool `search_emails` returns for
`archive_source: "email_routing"` with `expand_copies: true`, but the list has
its own query (`listItems` in `src/web/mail-queries.ts`). `searchMail` looks
up the copy group of every row before it returns it, which read about 6,000
catalog rows for one page of 50 (measured on synthetic data in the review of the
first version, 2026-12-11); this list is read again once a minute and shows no
copies, so it reads the [list table](archive-catalog.md#the-list-table) in the
order of the page, about 75 rows for a page (about 300 while it joined the
tables behind it).

A row, as the server function returns it:

```json
{
  "id": "mail_<id>",
  "receivedAt": "2026-12-11T06:30:00.000Z",
  "from": "Example Code Host",
  "to": { "address": "codehost@example.invalid", "others": 0 },
  "subject": "[Example] Please verify your device",
  "preview": "Verification code: 482913. This code is valid for 15 minutes.",
  "code": {
    "value": "482913",
    "display": "482913",
    "expiresAt": "2026-12-11T06:45:00.000Z",
    "stated": true,
    "expired": false
  },
  "signInLink": null,
  "outcome": {
    "result": "notified",
    "by": "rule",
    "rule": "synthetic-sign-in",
    "label": "Device sign-in",
    "category": "security",
    "owner": null,
    "reason": null
  },
  "files": 1,
  "state": "kept",
  "note": "Reply by Friday"
}
```

- **Sign-in link.** `signInLink` is the one sign-in link the mail offers, or
  null ([sign-in links](sign-in-links.md#in-the-web-client)), with `url`
  (`https://app.example.com/login/<token>`), `host` (`app.example.com`), the
  verified sender `domain` (`example.com`), `expiresAt`, `stated` and `expired`.
  `stated` says the mail gave the lifetime; otherwise `expiresAt` is receipt
  plus 30 minutes. An expired link shows as expired for 12 hours after
  `expiresAt`, then the row has none (owner, 2026-12-12 05:34 UTC). `url` is
  null once `expired`. The mail page has `signIn` instead: up to three
  `candidates` (`url`, `host`, `label` `sign_in` or `neutral`, warning `words`,
  `offered`), the `crossDevice` word, the verified `domain` or null, `addressed`
  (false when the mail's To does not hold the address it was delivered to),
  `expiresAt`, `stated` and `expired`.
- **Note.** `note` is what an agent or the owner wrote on a `kept` item
  ([mail state](mail-state.md)), and null for any other state: a note of `done`
  says what was done, which the mail's page shows.
- **Fields.** `from` is the sender's display name, else its MIME `From` address,
  else Cloudflare's recorded SMTP `envelope_from` (when non-empty and not the
  null bounce reverse-path `<>`) before falling back to `"Unknown sender"`
  ([#803](https://github.com/risu729/fumi/issues/803)). `to` is the first To
  address of the headers and the number of further ones. `subject`, `from` and
  `to` come from the extraction's metadata, or from the header fields of the
  identity row while there is no extraction (ADR 0007); each is checked for its
  type, and anything else reads as missing. Live mail whose original is present
  but still awaiting MIME extraction (no `mail_extractions` row, no complete
  `mail_identity` row, and no terminal failed `mime-v1` job) is omitted from
  list rows instead of flashing `"Unknown sender"` placeholders; a bounded
  `processingCount` on the newest page drives a subtle processing pill until
  `MailLive` refreshes with the completed row, while terminal extraction
  failures (`blocked` or failed `processing_jobs`) remain visible in the list
  ([#803](https://github.com/risu729/fumi/issues/803)). `preview` is the
  `mail_previews` row of the current extraction
  ([verification codes](verification-codes.md#storage)), so mail from before
  2026-11-11 and mail whose row is not built yet have none. `files` counts the
  extraction's attachments a reader sees as files: not the body's own text
  parts, not a nameless image with a `Content-ID`, which the HTML shows, and not
  the S/MIME signature part fumi checked
  ([S/MIME signatures](smime.md#showing-it)). This is close to, not the same as,
  the mail page's rule (see Files under [Mail page](#mail-page)), which reads
  the HTML: the list does not read each row's HTML. Every text is the sender's:
  the page writes it as text, never as markup.
- **Code.** `code` is the verification code of the same `mail_previews` row, or
  `null`; [To do](#to-do) shows it while it works. A code is shown whatever the
  mail's sender: a phishing mail's code looks like any other
  ([ADR 0011](adr/0011-verification-codes-in-the-web-client.md)), and the
  browser only copies it. `expiresAt` is receipt plus 30 minutes when the mail
  stated no lifetime (`stated` false), and an expired code stays in the answer
  for 12 hours ([verification codes](verification-codes.md#expiry)).
- **Scope.** `mail:read`. Without it the page says "This sign-in may not read
  mail." and reads no table. The outcome needs no `mail:routing` (owner,
  2026-12-09 16:44 UTC): it names a rule by its label or ID and gives the
  classifier's reason code, never a rule's expression or the policy text, which
  stay behind `mail:routing`.
- **Scrolling.** The list reads more rows by itself as the screen nears either
  end (800 px ahead), one page of 50 at a time, so it scrolls through all live
  mail without a page change. The server function's answer carries `older`, the
  position below its last row, and `newer`, the position above its first row
  (null when the answer starts at the newest mail or an upward read reached it;
  a page with nothing below keeps its own position, since the mail above it is
  still there); `newer: true` reads the 50 rows nearest above a position, from
  the same index walked upwards. Rows put above the screen move it back by their
  height, so what was on screen stays there. New mail from a refresh does the
  same, except at the very top of the list, where it comes into view. A read
  that fails turns its end into "Older mail could not be loaded. Try again". The
  owner asked for scrolling both ways on 2026-12-11 at 15:07 UTC
  ("make the list scroll infinitely both up and down").
- **Coming back.** The rows the list has read and its place stay in the
  browser's memory while the app is open, one list (its query, the type and its
  starting position) at a time. A return to it, by the mail page's back arrow,
  the browser's Back, or the place's link, shows those rows at that place and
  brings them up to date with a fresh read. The owner asked for the
  place to be kept on 2026-12-11 at 15:07 UTC. Nothing is kept across a reload,
  and the Worker keeps nothing.
- **Pages.** At the bottom of the rows read so far is a link to
  `/mail?before=<position>`, which works before the page's script runs; the
  script reads the rows instead. At the top of a list opened at an older
  position is "Newer mail", which leads to `/mail` without the script. A
  position is the time and ID of a row, as base64url JSON
  (`["2026-12-11T06:30:00.000Z","mail_<id>"]`), and `before` lists the mail that
  sorts after it. Pages are not a snapshot: mail that arrives meanwhile shows on
  top and moves no row below it. A `before` that is text but no such position
  shows "This part of the list is no longer available." with a link to the
  newest page; a `before` that is not text (`?before=123`) is ignored. A
  position written by hand lists the mail older than it, which the same sign-in
  can read anyway.
- **Rows** ([ADR 0030](adr/0030-redesign-the-web-client.md), `Row` in
  `web/mail-list.tsx`). Two lines, 55 px: the sender with its
  [logo](bimi.md#showing-it) if it has one, a mark for kept or done, and the
  time; then the subject running into the preview, the number of files with a
  paperclip, and the [outcome](#outcome)'s icon. A third line shows a kept
  mail's note, and a result of the [search](#search) shows up to two lines of
  where the words were found in place of the preview. Each part has a level of
  its own ([ADR 0030](adr/0030-redesign-the-web-client.md)): the sender is bold
  on new and kept mail; the subject is in full ink on new mail and muted on any
  other; the preview, the time and "Not notified" are faint; a kept mail's note
  is in the colour of what is owed and takes the preview's place. On done mail
  the sender is muted and the rest faint. Under To do's headings "Kept" and
  "New" a row does not mark that state again. The rows of a day stand under its
  name ("Today", "Yesterday", "22 Dec"), with the time of day alone. The whole
  row is one link; for a screen reader it starts with the sender, the state, the
  files, the full time and the outcome in words.
- **Top.** The search box, a `GET` form to `/mail`, 44 px tall, with the
  [conditions](#conditions) in force under it.
- **Failures.** When the Worker cannot read the list, the screen says "Mail
  could not be loaded." with a "Try again" link that loads the page anew, and
  the log has `web_mail_list_failed` with the error's name. The error itself is
  not thrown to the screen: its message would be sent to the browser, and a
  catalog or parsing error can quote what it read.
- **Refreshing.** Once the rows reach the newest mail, the list reads its newest
  page again while it is on screen: when fumi says over a WebSocket that
  something changed ([live inbox](live-inbox.md)), when the window comes back to
  the front, and a minute after the last read. Without that connection it reads
  5 s after the end of the last read while the newest row arrived less than a
  minute ago, else a minute after it, and a minute while reads fail. A new
  mail's preview, code and outcome follow it by about 20 s (median 21 s,
  measured on live mail), and the owner chose the faster turn on 2026-12-11 at
  16:38 UTC ("you can implement D", proposal D of the pipeline latency thread).
  It is decided by the newest row's time, not by empty fields, which are empty
  for other reasons too. That page is the truth for the rows it spans: new mail
  comes on top, mail that left the list (deleted, or notified in "Not notified")
  leaves, and rows below it stay. When that read fails (offline, or the sign-in
  ended), the rows stay as they are, a line above them says "Could not update.
  This list is from 16:32." with a Reload button, which loads the page anew so
  that an ended sign-in goes through Access again, and the next turn tries
  again. Without a failure nothing says when the list was read.
- **Pull to update.** The list pulled down at its top reads the newest page
  again, as the owner asked on 2026-12-11 at 16:02 UTC (no Refresh button, and
  not the browser's reload). A keyboard has the browser's reload. A finger pulls
  it at half its own way, and letting go past 72 px reads, and a cancelled touch
  reads nothing; a wheel or touchpad turned up at the top reads once it has gone
  the same way, only when the turn started at the top (a fling that reaches the
  top reads nothing) and not with Ctrl (a pinch).
  `overscroll-behavior-y: contain` on the page (`web/app.css`) keeps the
  browser's own pull-to-reload from running. A list opened at an older position
  reads its newer rows instead.
- **Times.** A row shows the time of day for today, the day for this year and
  the day with its year before that, in the time zone Cloudflare derives from
  the request's IP address (`request.cf.timezone`, UTC without it). The Worker
  sends that zone and its clock with the rows and the browser formats with the
  same two values, so the server's HTML and the browser's agree. A browser that
  does not know the zone writes UTC: its text then differs from the server's,
  and React renders the screen again in the browser.

### Outcome

A row ends with one icon for whether the owner was told of the mail, and its
words, with the reason, are its tooltip and part of the link's name for a screen
reader ("Notified · security"). Left and ignored mail have the same icon and
"Not notified" there: the [mail page](#mail-page) says which it was, who decided
and why, in the line below. The owner first asked for the outcome on seeing the
list without it (2026-12-11 08:49 UTC: "wait, I can't tell how it was handled");
the reasons in words left the row for its density
([ADR 0030](adr/0030-redesign-the-web-client.md)).

| On a row | Icon (lucide) |
| --- | --- |
| "Notified" | `bell` |
| "Not notified" (left or ignored) | `bell-off` |
| "Spam", whatever the result | `shield-alert`, amber |
| "Handled by" | `user-check` |
| "Undecided" | `circle-pause`, amber |
| "Pending" | `clock` |
| "Failed" | `triangle-alert`, amber |

On the mail page the line says the result and who decided it: "Notified by rule
"Payment failed" · billing" with the rule's label or its ID in words ("by a
rule" when the ID was not kept) and the category, "Left by the classifier ·
policy exclusion", "Handled by kogane", or the job's code in words. The owner
asked on 2026-12-11 at 16:05 UTC for no policy IDs and the details behind a tap;
a rule's readable label (owner, 2026-12-11 16:15 UTC) takes the place of its ID
when it has one. Its one icon is the result's, as on a row ("Left" is
`bell-off`, "Ignored" `eye-off`). The owner had asked for icons in place of some
of the words (2026-12-11 09:54 UTC: "use icons and so on properly and make the
design easy to read: icons in place of some of the words, not a screen built of
icons"); since [ADR 0030](adr/0030-redesign-the-web-client.md) who decided is in
words again, as the line is a sentence. An icon that stands for a word (`Glyph`
in `web/mail-parts.tsx`) keeps it for a screen reader, and as a tooltip, which a
phone does not show.

It comes with the row from the [list table](archive-catalog.md#the-list-table),
which keeps what the [routing dispatch](routing-dispatch.md)'s own records say:
the mail's row in `routing_dispatch_jobs`, its
[notification](routing-dispatch.md#notifications) in `plugin_deliveries` and an
`owner:<plugin>` lane of `routing_dispatch_outbox` in state `handled`.
`mailOutcome` in `src/mail/mail-outcome.ts` turns them into `outcome`, which the
MCP `read_email`, `batch_read_email` and `read_email_thread` tools also return
as `routing_outcome` in full and metadata. The owner asked, on seeing how the
mail page shows how fumi handled a mail and its DKIM results, for the MCP read
to show them too (2026-12-11 15:33 UTC: "make replies and so on show in the MCP
response too, as related mail? DKIM and the like too"); the read carries the
list's summary, not the `mail:routing` details:

| What is recorded | `result` | Shown as |
| --- | --- | --- |
| the notification is `handled` | `notified` | "Notified", the category, who decided |
| otherwise an owner lane is `handled` | `owner` | "Handled by" and the plugin's ID |
| otherwise the job's [outcome](routing-dispatch.md#outcomes) is `leave` | `left` | "Left", who decided or why |
| the job's outcome is `ignore` | `ignored` | "Ignored", who decided |
| the job's outcome is `unknown` (it is `held`) | `unknown` | "Undecided", who decided or why |
| the notification is `pending` | `pending` | "Pending" (`notification_pending`) |
| the notification is `dead` | `failed` | "Failed" |
| the notification is `not_applicable` (withdrawn, and its job not decided again yet) | `left` | "Left" and why |
| the job is `waiting` or `held` | `pending` | "Pending" and the job's code |
| the job is `dead` (only before migration 0086) | `failed` | "Failed" and the job's code, unless it is `notification_pending` |

Whatever the result, the answer's `spam` is true when the decision marked the
mail as spam (`routing_dispatch_jobs.spam`,
[ADR 0021](adr/0021-flag-and-close-spam.md) decision 4: a spam rule or the
classifier's spam answer), and the line then reads "Spam" in place of the
result, in the colour of a problem, as in "Spam by the classifier".

The notification and the owner lanes are read before the job's state: an answer
settles one at once, and the job of an owner's is restated only on the next
routing pass.

- **Who decided** comes from the evidence code: the
  notification's own (`result_json`), the job's `failure_code` otherwise.
  `static_rule` is a rule (`by: "rule"`), a code starting with `model_` is the
  classifier (`by: "model"`, the rest of the code as `reason`, such as
  `policy_exclusion` or `action_required`), and any other code is shown as the
  reason in words (`received_before_cutoff`, `copy_notified`,
  `notification_not_configured`).
- **The rule.** The dispatch keeps the ID of the static rule that decided
  (migration 0035, from this change on): in the delivery's `result_json` for a
  notification, and on the job
  (`routing_dispatch_jobs.rule_id`) when the rule ended the routing without one.
  "rule" without an ID means the configuration's default decided, or the row was
  written before the ID was kept. A job that is decided again forgets its rule
  unless a rule decides again; a notification that was sent keeps its rule.
- **The rule's name.** The line names the rule by its `label`, a readable name
  the rule may carry in the private configuration ("Payment failed or overdue"),
  else by its ID in words ("security alert a"): the owner chose readable names
  over IDs, drafted by an agent for the owner to approve, with the ID in words
  for a rule without one (2026-12-11 16:15 UTC). The answer carries both (`rule`
  and `label`). The label is the active configuration's at the time of reading
  (`readRuleLabels` in `src/routing/routing-dispatch-config.ts`, one query of
  the newest rule set's labels per list page, search page or mail page, given up
  after 1 s); a rule no longer among the active ones, or rules that cannot be
  read (the log has `rule_labels_read_failed`), name it by its ID in words. The
  [handling details](#handling) name the rule the same way.
- **No outcome** (`outcome: null`, nothing shown): mail without a job (received
  before the dispatch existed, or not routed yet), a job decided for other bytes
  than the catalog holds now, and a `complete` job with neither lane.
- **`by: "model"`** also covers a classifier step that gave no answer:
  "Undecided model budget exhausted".
- **Untrusted values.** The category and the evidence code pass through the
  classifier's answer. Each code, category, rule ID and plugin ID is shown only
  when it is a symbol (`^[a-z][a-z0-9_-]{0,63}$`); of a lane's payload only the
  classification is read.

### Not notified

`/mail?q=-outcome:notified` lists the mail and SMS nobody was told about. The
cross on "Not notified" leads back to all mail (keeping the [type](#sms), if one
is set). The full list shows no such condition: the owner asked for "Not
notified" not to be shown by default (2026-12-11 16:25 UTC); the
[Handling line](#conditions) chooses it. It leaves out the mail whose result is
`notified` (the first row of the table above), the stored result the outcome
line itself shows, so no row it lists says "Notified". Everything else stays:
handled by an owner, left, ignored, undecided, pending and failed mail, and mail
without an outcome. The owner chose on 2026-12-18 at 15:30 UTC that it counts
mail an owner handled too (before, the list left it out), as fumi did not notify
the owner of it.

- **Address.** `q` is kept by "Older mail", "Newest mail" and the once-a-minute
  read. The old `/?show=not-notified` leads here.
- **Pages** work as on the full list: a position is a mail's time and ID, so a
  position from one list is valid in the other.
- **Cost.** The walk of the page order skips the left-out mail, so a page reads
  about one catalog row for each mail it passes, kept or not: about 180 for a
  page with two notified mails between every two rows. A page that fills ends at
  its last row, so older and imported mail adds nothing. A page with fewer than
  51 rows left, which is the last one, reads on to the oldest live mail, in one
  query and without a cap: the notified mail older than the oldest mail that was
  not notified.

### State

`/mail?q=is:todo` (State: To do) lists the live mail and SMS still to do as one
list. A `new` or `kept` row's sender is bold, a `kept` or `done` row has a mark,
and a finger swipes a row left to Done (or back to To do) and right to Keep,
with an Undo for 6 s; a mail or SMS page has Done, Keep and Back to To do in its
[bar](#the-bar-of-an-opened-mail), and a "Status" region.
[Mail state](mail-state.md#the-web-client) describes them, as the owner asked on
2026-12-11 at 16:44 UTC for a state that replaces Gmail's INBOX.

### Conditions

What narrows the list is chosen in one place, the search box, the same whatever
the [one screen](#one-screen) shows (`web/search-top.tsx`, `web/filters.tsx`).
The owner asked on 2026-12-11 at 16:25 UTC for filters on the search screen too
("filters and search overlap, so make the filters selectable on the search
screen too"), rejected the sheet that held them all on 2026-12-24 at 11:08 UTC,
and the row of seven chips that took its place at 14:58 UTC ("the search screen
is awful, where the conditions are chosen. Fix it fundamentally"). At 15:07 UTC
the owner approved the form below ("go with that for now",
[ADR 0030](adr/0030-redesign-the-web-client.md)). A condition is one of the
search's own operators, so a condition and a typed operator are the same thing,
the address says what is shown, and the MCP tools take the same query
(`web/search-query.ts`):

| Line     | Choices                                                            | Operator                                                                                      |
| -------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Who      | From…, To…                                                         | `from:x`, `from:"x y"`, `to:x`                                                                |
| When     | Last 7 days, Last 30 days, Dates…                                  | `after:` and `before:` days                                                                   |
| What     | With files; Mail or SMS                                            | `has:attachment`; none for the kind: `?type=` beside `q`                                      |
| State    | To do, Kept, Done                                                  | `is:todo`, `is:kept`, `is:done`                                                               |
| Handling | Notified, Not notified, By a plugin, Undecided or failed, Spam     | `outcome:notified`, `-outcome:notified`, `outcome:owner`, `outcome:unknown,failed`, `is:spam` |

- **At rest** only the search box stands over the rows. Below it are the
  conditions in force and nothing else, each in words ("From bob", "Last 7
  days") with a cross that takes it off; three or more have a Clear, which
  leaves the words. A tap on the words opens the conditions.
- **Open.** The box, or the button at its end, which raises no phone keyboard,
  opens the lines between the box and the rows. Every choice is in view as a
  plain word and nothing is marked until it is in force, when it is a dark pill.
  A tap applies one at once, another tap takes it off, and one of a line's
  choices takes the place of another (the kind and "With files" are apart). The
  lines stay, so the next choice adds to it over the rows it already shows, also
  while those are still read. The button or Escape closes them, and so do a
  suggestion taken and a mail opened. Opened down the list, they stay under the
  box until a choice starts the list again at its top. A target is 44 px tall.
  Words typed and not searched yet stay in the box when the button opens the
  lines, and are searched with the choice made there; closing the lines leaves
  them out.
- **Suggestions.** Words typed and not searched yet take the place of the lines
  with what they can become: "Text contains x", which Enter takes, "Subject
  contains x", the conditions of that name ("file" gives "With files"), and at
  most four senders, as the owner asked on 2026-12-11 at 16:25 UTC ("from, to
  and the like must show suggestions while typing"). The text of mail is
  searched from three characters, so fewer (a Japanese word is often two) are
  looked for in subjects. A condition or a sender taken so replaces the words
  typed and keeps the ones searched before while the box still starts with them;
  words deleted from the box are gone. A text with an operator in it is
  offered as it is.
- **From and To.** Their choice turns the box into a field for a person: "To
  contains x" for what is typed as it is, and six people at most, with nothing
  typed the ones with the most mails. Then an address, its domain or a word of
  its name that starts with what is typed comes first, then one that holds it,
  each in order of its count of mails. The cross, or Backspace in the empty box,
  leads back to words; Enter in the empty box takes the person off.
- **Keys.** The box is a combobox (`web/suggestions.ts`), not a `<datalist>`,
  which shows neither the names nor this order on every browser: Up and Down
  move in the suggestions and Enter takes the marked one. Keys that pick a word
  of an input method (Japanese) are left to it.
- **What no choice writes.** A query may hold more than the choices offer, such
  as `is:new,unmarked`, `outcome:left` or `-is:spam`. It shows in words after
  the choices of its line ("New, Unmarked", "Left, Not spam") and can be taken
  off. See [searching by state](mail-state.md#searching-by-state) for how
  Unmarked and No result differ from New and Undecided. "Search operators" under
  the lines lists what the box takes as text.
- **The box** shows the query's words and the operators that are no condition.
  The conditions are the first `from:`, `to:`, `subject:`, `after:`, `before:`
  (each a `YYYY-MM-DD` day), `has:attachment`, a state operator, `outcome:` or
  `-outcome:notified`, and `is:spam` or `-is:spam` of the query. An operator
  given more than once (every copy of it), a day not on the calendar, a value
  quoted only in part and `in:` stay in the box as typed. A search or a choice
  writes the box's words followed by the conditions' operators, and starts again
  at the top; one typed in the box (`invoice from:bob`) takes the place of the
  one in force. A value with a space is quoted, and a quote in a value is
  dropped, as the search could not read it.
- **Before the script.** The box is a `GET` form, but it holds the words alone,
  so a search sent before the page's script runs drops the conditions, and
  choosing them needs the script.
- **Days.** The search reads `after:` and `before:` as UTC days, as the MCP
  tools do, so the date fields say "Days start at 00:00 UTC", and "Last 7 days"
  is `after:` the UTC day 7 days ago. "Today" of design E is left out
  until days can start in the owner's time zone: in Tokyo the UTC day starts at
  09:00.
- **Where suggestions come from.** `mail_correspondents` (migration 0039,
  `src/mail/mail-correspondents.ts`) holds one row per address a mail names in
  its From or To header (the first 20 To addresses), lower-cased, with the
  display name it gave, read in SQL from the extraction's header metadata of
  live and imported mail; a group address or a value that is not an address (no
  `@`, a space) is left out. Cc is not read, as `to:` does not search it. The
  mail processing Workflow reads each new mail in a step after its reply links
  (`list-correspondents-v1`); the hourly sweep reads at most 1,000 mails a run,
  oldest source first, between full passes only new sources, and a new
  extraction is read again (`mail_correspondent_sources`). The box reads the
  1,000 senders with the most mails once it opens, and the recipients once To is
  chosen (`getCorrespondents`, under `mail:read`; `web/people.ts`), keeps them
  for five minutes, and filters them in the browser as it is typed in, so a key
  asks the Worker nothing. Each read counts every row of its field, about one
  per mail. A name is the latest-sorting one an address was given. Header values
  are claims by the sender: a suggestion only says what mail named. An address
  that holds a quote, a tab or a line break is left out, so that a picked one is
  one token of the search. Rows of a mail whose original is no longer present
  stay until it is extracted again.
- **Type.** Mail and SMS, Mail, or SMS (`/mail?type=mail`, `/mail?type=sms`),
  kept beside `q` and not an operator, as [SMS](#sms) describes. With SMS, the
  What, State and Handling lines stay. It keeps repeated state and outcome
  operators and negated outcomes in the box, and drops words and mail-only
  conditions including "Not spam" (`-is:spam` also finds imported and sent mail
  in the tools).
- **Later.** "Has: Code" and a "Today" that starts in the owner's time zone. The
  owner chose on 2026-12-18 at 15:30 UTC that "Not notified" is
  `-outcome:notified`, every live mail and SMS fumi did not notify, mail an
  owner handled included, and "Left" is `outcome:left` alone; a `left` row's
  word is "Left" since then, so that "Not notified" names one set of mail.

## SMS

The owner asked on 2026-12-11 at 16:25 UTC to narrow the list to SMS
("make it possible to narrow to SMS, for example"), and approved design E with
its type filter (Mail and SMS, Mail, SMS) at 17:34 UTC. So the list holds the
SMS from the owner's phone ([SMS](sms.md)) among the mail, newest first, for a
sign-in with `mail:read`.

- **Rows.** `listItems` in `src/web/mail-queries.ts` reads mail and SMS with one
  statement over [the list table](archive-catalog.md#the-list-table), the
  outcome and state of each included (an SMS is routed as mail is,
  [routing dispatch](routing-dispatch.md#sms)). A row is a `MailListRow` with
  `sms: { line }` (the owner's number of the line it came to, or null), the
  sender as the phone reported it in `from`, its first 300 characters with runs
  of white space as one space in `preview`, the
  [verification code](verification-codes.md) stored with it, and its outcome; it
  has no subject, To, attachments or sign-in link.
- **Look.** A row like a mail's, with "SMS" beside the time and its text in the
  subject's place. Its link starts with "SMS from", the sender, the state, the
  time and the result for a screen reader.
- **Order and pages.** Newest first by fumi's receive time; where a mail and an
  SMS have the same time, the mail comes first, then by ID (`itemOrder` in
  `src/mail/mail-list-rows.ts`, and `newestFirst` in `src/web/list-order.ts` for
  the browser, which merges a fresh page into the rows on screen). A position
  names a row of either kind (`["<time>", "sms_<uuid>"]`), and a list of one
  kind reads on from a position at the other. `-outcome:notified` leaves out
  notified SMS as it does notified mail.
- **Type.** `?type=sms` lists the SMS alone and `?type=mail` the mail alone
  (`kind` of the list's server function and of `list` in `WebMail`; any other
  value is both). The words of SMS alone say SMS ("No SMS.", "Older SMS",
  "SMS could not be loaded"). "Older mail", "Newest mail", the refresh and "Try
  again" keep `type` beside `q`; the [conditions](#conditions) set it.
- **Page.** `/sms/<id>` (`web/routes/_panes.sms.$id.tsx`, server function
  `getSms`, `readSms` of `WebMail`): the sender, the time, "To" and the line,
  how fumi handled it, the code with its copy button, the whole text as text,
  and the `sms_<uuid>` that `read_sms` takes, with a copy button. A tap on the
  line that says how fumi handled it, or "How fumi handled it" in More, opens
  the [handling](#handling) over the page as a mail's does (owner, 2026-12-28
  06:20 UTC: "let me see the rules applied to an SMS as for mail"). A failure is
  logged as `web_sms_read_failed` with the error's name.
- **Search.** SMS are narrowed by State and Handling (`is:<state>`,
  `outcome:`, `-outcome:`, `is:spam`), read by the list's own query; words and
  the other operators search mail alone, as [one screen](#one-screen) describes.

## Search

`/mail?q=<text>` (`web/all-mail.tsx`, `search` in `src/web/web-mail.ts`), when
the query is not one the list reads itself ([one screen](#one-screen)), finds
live and imported mail. The owner chose it to be the MCP tools' search, words in
bodies and the `from:`, `subject:` and other operators alike (2026-12-11 15:02
UTC). The search box at the top sends its words to it, and the
[conditions](#conditions) write its operators. The box is a `GET` form to
`/mail`, so a search also works before the page's script runs; the script then
moves within the app. The router reads the other values of an address as JSON
where it can; `q` is read and written as the text it is
(`web/search-params.ts`), so `?q=12345678901234567890` and `?q="subject:x y"`
stay as typed.

- The text is split into tokens as the MCP search tools split it. A token that
  starts with `from:`, `to:`, `subject:`, `after:`, `before:`, `has:`, `in:`,
  `is:`, `outcome:` or `rfc822msgid:` and has a value, or that is `-is:spam` or
  `-outcome:` with a value, is an operator ([content search](content-search.md)
  has their meaning); every other token is a word. Quotes group words and are
  not searched for, so `"subject:x y"` is the phrase `subject:x y`.
- With words, the words joined by one space are searched as one phrase, as
  typed, in bodies and text attachments (`searchMailContent`, at least 3
  characters, at most 200), and the operators narrow it. Each row shows the
  mail's first match on the page as an excerpt, with each place that reads the
  words marked, ignoring letter case.
- With operators alone, the headers are searched (`searchMail` with
  `archive_source: "all"`), and each row shows its preview as the list does.
- A row is the list's row ([mail list](#mail-list)), with an archive-box icon
  and the word "Imported" for mail from an import. 30 matches a page, and the
  next page is read as the last row comes near (a "More results" link before the
  script runs); a mail matched by several chunks shows once per page, and copies
  of one message once (ADR 0004), as the live copy when it is among them, so the
  row has its outcome and code. A mail matched again on a later page shows again
  there.
- Mail fumi sent is left out of both searches (`sent: false` of
  `searchMailContent`): a result row opens the mail page, which reads received
  and imported mail only. The [sent list](#sent) shows it. `in:sent` finds
  imported sent mail: Gmail `SENT`, Takeout `Sent` and PST `Sent Items`.
- A search that cannot run says why: fewer than 3 characters of words, too long
  (1,000 characters in all), control characters (only an address can carry
  them), an operator value fumi does not know (`in:trash`, `has:link`), a date
  not written `YYYY-MM-DD`, or nothing to search. A page position that the
  search did not give out, or one of another search, says the results are no
  longer available.

A result, as the server function returns it (`MailSearchResult` in
`src/web/web-context.ts`; the rows have the list's fields and these two):

```json
{
  "status": "ready",
  "words": "invoice 4821",
  "rows": [
    {
      "id": "mail_synthetic-import",
      "receivedAt": "2026-11-01T00:00:00.000Z",
      "from": "records@example.invalid",
      "to": null,
      "subject": "Records",
      "preview": null,
      "code": null,
      "outcome": null,
      "excerpt": "Copy of INVOICE 4821 for your records.",
      "imported": true
    }
  ],
  "older": null,
  "now": 1797000000000,
  "timeZone": "Asia/Tokyo"
}
```

The rows' fields are read in one catalog query for the page's mails
(`readMailRows` in `src/mail/mail-list-rows.ts`); an ID that two sources share
names no mail and is left out.

## Sent

The owner asked on 2026-12-11 at 15:11 UTC to see sent mail in the client, and
chose at 15:32 UTC that the list includes imported sent mail
([searching sent mail](agent-mail.md#searching-sent-mail)). `/sent`, linked as
"Sent" among the places, is the `in:sent` search of the MCP tools, newest first,
30 rows a page with an "Older sent mail" link (`?page=` is the search's own page
token; one that is not valid for this list says the page is no longer
available):

- mail sent through fumi, by the owner or an agent
  ([one mailbox](outbound-mcp.md#one-mailbox-each-principals-own-grant)), as
  `sent_<operation id>`: a To address (the first in address order, as the
  search's recipients come) and how many more, subject, and the first characters
  of the first body chunk of the [content index](sent-body-search.md) once it is
  indexed;
- imported sent mail (Gmail `SENT`, Takeout `Sent`, PST `Sent Items`), as its
  `mail_<id>`, with the "Imported" icon, one row per copy group, opening the
  [mail page](#mail-page).

A row has the two lines and levels of a mail's: the recipient and the time, then
the subject running into the preview.

Under `mail:send` a send's row also shows its delivery at its end, a failed or
unknown one in the colour of a problem, from its recipients'
states first, since a delivery event shows the provider took the mail: "Not
delivered" when any is `bounced`, `rejected`, `suppressed` or `failed`,
"Delivered" (an icon alone) when every one is `delivered` or `complained` (a
complaint follows delivery), else "Outcome unknown" while the submission's own
outcome is unknown, else "Sending". Delivery is not read under `mail:read`
alone.

`/sent/<id>` shows one send as it was composed, read from its
`input.json` checked against its digest (`getSentMail` of
`src/outbound/outbound-sent.ts`): From, To, Cc, Bcc, subject, the text (or the
HTML of an HTML-only send read as text, said so), and attachment names and
sizes. A send's body is at most 256 KiB. The full text is available, with
[quoted replies](#quoted-replies) folded. Under `mail:send` it lists each
recipient's delivery state. An operation that never
started (`prepared`) or was taken back, or an ID that names no send, is "no such
sent mail"; an `input.json` that is missing or fails its digest says the content
is not available. Copy sent mail ID copies just the `sent_` ID to use as
`reply_message_id` for an
[MCP follow-up](agent-mail.md#following-up-on-sent-mail). Attachments cannot be
downloaded there yet.

- **Reply** writes that follow-up here ([writing](#writing)): to whom the mail
  went, with Reply to all behind More when it had a Cc. It is offered when the
  provider gave the send a Message-ID that can be answered.
- **It did not arrive.** When a recipient failed, a line names whom it did not
  reach, over "Fix the address and send again". That makes a draft (`revise` in
  `src/web/web-write.ts`) for those recipients alone, with the text as it went,
  what it quoted or forwarded in it, and the same files; a file taken from
  another mail is copied for it. It still answers what the mail answered.
  Pressed again, it is the same draft, or the mail that was sent from it. When
  more recipients fail later, a draft of their own is for them alone.
- **It has not gone.** The same address shows a mail that the provider refused
  and, under `mail:send`, one that waits or was held. It says when the mail
  goes, or why it did not. "Take it back and edit" cancels the first and opens
  its draft; "Edit and send again" opens the draft of the others. One that an
  agent scheduled without a draft becomes one, kept before the send is
  cancelled. A page that was left open until the mail had gone takes nothing
  back and says so.
- **It was sent since.** A send whose draft went later, or waits to go, names
  that newer send and is not offered again.

### Scheduled

`/scheduled` is the second list of Sent, behind a tab under its name: at most 50
sends that were held, with "Not sent", the last first, then at
most 50 that wait for their time, the next first (`waiting` in
`src/web/web-write.ts`), an agent's over MCP among them. A held one leaves the
list when it is sent again or removed on its page, or when its message is gone.
A row opens the page above. The time is on the clock of the device in hand, as
it was chosen; the other lists use the zone that Cloudflare derives for the
request. The message of a held send is kept for 30 days, so that it can be read
and sent again.

A change to the draft of a mail that waits cancels the send, also when an agent
makes it ([scheduled sends](agent-mail.md#scheduled-sends)): the mail is a draft
again, in Drafts, and no push says so.

### Drafts

`/drafts` is the third list of Sent, behind a tab under its name: the drafts
that were not sent, an agent's over MCP among them, the last
changed first and at most 50 (`drafts` in `src/web/web-write.ts`). A row says
whom it goes to, its subject and the start of its text, when it was changed, and
whether it answers or forwards a mail. A draft is left out while a send of it
waits and once it was sent; written on after that, it is a draft again. A row
opens `/write?draft=<id>`.

## Writing

`web/composer.tsx` writes a new mail, an answer, a forward or a kept draft
([ADR 0030](adr/0030-redesign-the-web-client.md)). It is the drafts and sends of
the MCP tools (`src/web/web-write.ts` over
[`src/outbound/`](../src/outbound/)), so an agent goes on
with what the owner began and the other way round. It needs `mail:read`,
`mail:draft` and `mail:send`.

- **Where.** "Write" stands over the places, on a phone as a pencil at the top
  of To do and of Sent. Reply is in the bar of a mail, Reply to all and Forward
  behind its More. A phone writes on a screen of its own (`/write`, with
  `?reply=`, `?all=`, `?forward=` or `?draft=`); a wide window answers under the
  mail (`/m/<id>?write=reply`, `/sent/<id>?write=reply`), which stays readable
  above it (`web/answering.tsx`).
- **What is filled in.** An answer goes to the Reply-To addresses, else to From;
  Reply to all adds To and Cc without the owner's own addresses; an answer to
  the owner's own mail goes to whom that went. It is sent from the address the
  mail came to when the principal's grant allows it, else from the one this
  sign-in last used. These only fill the fields: what a mail says decides
  nothing without the owner. A mail without a Message-ID cannot be answered, and
  says so before anything is typed.
- **Who wrote it.** A kept draft that somebody else began or changed last says
  so under its text: "Written by an agent.", or "Begun by an agent, last changed
  by you." An agent is a `service:` principal; one that works through the
  owner's own sign-in counts as the owner. Nothing is said of a draft that is
  all one's own, which includes one that was made here from an agent's mail
  ("Edit and send again") or brought back after it was deleted.
- **An answer that was begun** is what Reply opens again, whoever began it.
  Reply to all does so when that one goes to everybody it would.
- **Addresses** are separated by a comma, a semicolon or a new line; one typed
  or pasted as `Name <address>` counts. While one is typed, the people whom mail
  names ([search suggestions](#conditions)) are offered; Enter or Tab takes the
  first one only while what is typed is no whole address. An entry that is no
  address stays in its field, is not in the draft, and is named when Send is
  pressed. An address in two fields counts for the first.
- **The mail itself** follows the text: quoted under an answer, which can be
  turned off, and always in a forward, whose files can be left out. Neither is
  drawn in the text field. The files named are all that would go, also an image
  that the mail's HTML shows. The text is plain; an agent's draft in HTML shows
  as text and keeps its HTML until that text is changed. Where answers go
  (Reply-To), files of the mail and a subject that an agent's draft carries are
  shown too, as they would be sent.
- **Files** are stored as they are added, 10 MB each at most and 16 MB for one
  mail.
- **The draft** is saved 1.5 s after the last change, one save at a time
  (`web/draft-keeper.ts`), and at once when the screen is closed, another mail
  is opened or the app goes to the background. "Draft kept" says that it holds
  everything. A save that did not reach fumi is tried again every 10 s; closing
  meanwhile, or while a file is still being stored, says so once instead. After
  another mail was opened over it, it is tried twice, without a file that is
  still being stored, and a notice says what was not kept. When the draft was
  changed or sent elsewhere, the owner opens the latest or keeps this one as a
  new draft. The browser chooses a new draft's ID, so that a first save whose
  answer was lost makes one draft. Deleting a draft has an Undo, which makes it
  a new draft.
- **Send** (Control or Command and Enter) keeps the draft, then sends exactly
  that revision after ten seconds
  ([scheduled sends](agent-mail.md#scheduled-sends)). The screen closes at once;
  "Sending" stays with an Undo that opens the draft again, on a line of its own
  that Done or Keep does not take, and then says whether it was sent
  (`web/sending.ts`). One that was not sent also sends a [push](#notifications).
- **Send later**, the clock beside Send, offers the next mornings at 08:00 and
  another time within 30 days, on the clock of the device in hand
  (`web/send-times.ts`). The mail goes at that time, under the rules of
  [scheduled sends](agent-mail.md#scheduled-sends): an answer is held when
  another one has come meanwhile, and cannot wait when fumi does not have all of
  its conversation. "Goes Fri 25 Dec, 08:00" has an Undo for ten seconds, and
  [Scheduled](#scheduled) takes it back after that.
- **An address that failed.** When the last mail to a recipient in the draft did
  not arrive, a line says so until the address is changed. It does not stop the
  mail. A mail that the provider refused whole does not count.
- **The list beside it** (Sent, Scheduled or Drafts) is read again when a mail
  is sent, taken back, scheduled, deleted or closed.
- **An answer that is lost** may mean that the send is stored. The fields then
  stay as they are, and Try again repeats the same idempotency key and revision,
  which sends nothing twice.

## Mail page

`/m/<id>` shows one mail (`readMailPage` in `src/web/mail-queries.ts`,
`web/routes/_panes.m.$id.tsx`): its subject, the sender's name (its address when
it has none), the full time, the header's addresses (the sender's address when
its name is shown above and is not the address itself, then the To, Cc and Bcc
addresses, one row per field with its word, the first ten of a field until its
"and N more" is tapped, then "Envelope to", the address fumi received a live
mail at, when no To, Cc or Bcc address is it (a mailing list, a Bcc or an empty
To; never for mail Gmail forwarded, which arrived at fumi's own address; the
owner could not see where a mail with an empty To had arrived, 2026-12-12 17:30
UTC)), the [outcome](#outcome) in one line that opens the [details](#details)
("Notified by rule "Payment failed"", "Left by the classifier · policy
exclusion", "Spam …"; "Sender and delivery" for imported mail, which has none),
the [state](mail-state.md#the-web-client) with its note, the verification code
in a box with a Copy button ("Expires in 9 min" under it when the mail stated
the lifetime; once expired the code struck through and "Code expired", or "Code
likely expired", without the button, for 12 hours), the messages before it when
it is a reply ([conversation](#conversation)), the body (its [HTML](#mail-html)
in a frame, or its text), the attachments' names and sizes, each a link that
downloads it. The window's title is the subject. The page reads any mail ID the
MCP tools read, imported mail too; that mail has no code or outcome.

### The bar of an opened mail

A mail, an SMS and a sent mail open in one frame (`Reading` in
`web/mail-bar.tsx`, [ADR 0030](adr/0030-redesign-the-web-client.md)):

- **What to do with it.** Done, Keep and Back to To do, those that would change
  its state ([mail state](mail-state.md#the-web-client)): at the foot of a
  phone's screen, under the thumb, where the app's places are otherwise, and
  over the mail on a wide window.
- **Done goes on** to the next mail or SMS of the list still marked new or kept,
  or, after the last one, to the nearest before it. With none, or on a phone for
  a mail opened by its address alone, which has no list, the page stays; it also
  stays where the owner went while the change was being written. "Done" with an
  Undo shows for 6 s over the foot of the screen. Undo writes the state and the
  note it had again, and returns to the mail from the one that Done opened; from
  anywhere else, the list too, the owner stays there. A second tap within 0.8 s
  of the next mail coming on screen does nothing: it was meant for the mail
  before.
- **Arrows** at the top right go to the mail before and after it in the list it
  was opened from, as that list was on screen (`web/reading-order.ts`; To do's
  sections one after the other). After its state was set on the page they go on
  from where it was: a mail kept goes up to Kept. They and Done replace the
  page's address, so Back is the list, however many mails were read. Beside the
  list of sent mail there are none. On a wide window the row of the mail they
  open is scrolled into view in its list.
- **Reply** stands beside them ([writing](#writing)).
- **More** holds what is needed seldom: Reply to all and Forward, Sender and
  handling (the [details](#details)), All mail from the sender (the list with
  that From filter), Show as plain text or as the sender wrote it, and Copy mail
  ID; an SMS and a sent mail have their ID there. It opens from the foot of a
  phone's screen and under its button on a wide window (`Sheet` in
  `web/sheet.tsx`), and closes on Escape, a tap outside, a choice and a move to
  another page.
- **Printed**, a mail has none of these.

### What the page shows

- **Sign-in links** (`SignInLinks` in `web/sign-in-link.tsx`), below the code,
  outside the folded details, since opening a link is an action like copying the
  code. A framed region "Sign-in links" with the verified sender ("From
  example.com (verified)"), the time since receipt and "Expires in 12 min" (or
  "No expiry stated"), the mail's warnings ("fumi could not verify who sent this
  mail"; "Not addressed to you"; a word about another device), then up to three
  links, each an Open link to a new tab named
  with its host and a Copy button, with its own warnings (not labelled as a
  sign-in; a warning word near it; characters that change the text's direction).
  The warning words are fumi's own word list, as
  [sign-in links](sign-in-links.md) names them. Once expired, for 12 hours: a
  frame in the colour of a problem and "Expired" (or a plain frame and "Likely
  expired (no expiry stated)"), each host struck through, no Open or Copy. URLs
  are opened only when they start with `https://`.
- **Reservations** (`web/reservations.tsx`), below the sign-in links: the
  flights and events the mail states about itself, with their times and a copy
  button for each booking reference, only for a live mail whose sender is
  authenticated and that is not spam ([reservations](reservations.md)).
- **Mail ID.** The ID the MCP tools take (`mail_<uuid>`) is a line of
  [the More menu](#the-bar-of-an-opened-mail) that copies it, so the owner can
  name the mail to Claude or a bot (owner, 2026-12-11 16:06 UTC: "show the
  mail's ID, with a copy button, so that I can tell Claude or a bot about it or
  report it").
- **Text.** Mail without an HTML part, and any mail after "Show as plain text"
  (in [the More menu](#the-bar-of-an-opened-mail), for mail with an HTML part),
  shows its text: the extraction's text part, or, for mail with only an HTML
  part, that part read as text by `htmlToText` (the reader of the list's
  preview), with the note "Shown as text; the mail is written in HTML." The text
  is the sender's and is written as text, never as markup. Its web addresses are
  links that open in a new tab (`target="_blank"`, `rel="noopener noreferrer"`),
  as the frame's are (owner, 2026-12-12 10:22 UTC: "make the links in Text only
  into links"): `http` and `https` only, none to fumi's own host (a link
  followed from fumi's page counts as same-origin there, as for the frame), an
  address ending at a character a URL does not hold (a space, a double quote,
  `<`, a Japanese word, so a host written in Japanese is not linked), at final
  punctuation and at a `)` or `]` it did not open, and none longer than 2,048
  characters (`web/text-links.ts`). At most 256 KiB of the text part and 512 KiB
  of the HTML part are read (`MAIL_PAGE_LIMITS`), from the start of the stored
  object, and a longer mail says "The mail is longer than what is shown here."
  Mail without a current extraction, or whose stored part is missing, says "The
  body of this mail is not available."
- **Charsets.** The page and the frame read only UTF-8. The MIME extraction
  (`postal-mime`, in the Worker) decodes headers and body parts from their
  declared charset when fumi processes the mail (on arrival, import or repair):
  Japanese legacy charsets (ISO-2022-JP with its NEC characters such as ①,
  Shift_JIS as Windows writes it, EUC-JP) and the single-byte ones. The frame is
  served as `text/html; charset=utf-8`, and the cleaner drops the mail's own
  `<meta charset>`, so the browser never decodes the mail again.
  `test/mime-extraction.test.ts` checks the three Japanese charsets in workerd.
  Parts that declare ISO-2022-JP and stay body text lose an escape sequence that
  another one immediately follows before they are decoded, because the Encoding
  Standard's decoder reads such a pair as U+FFFD where mail clients read none
  ([MIME extraction](mime-extraction.md#iso-2022-jp-escape-pairs)); mail
  extracted before that change keeps its "�" until it is extracted again.
- **Text kept beside the attachments.** A body text part beyond the extractor's
  budget is stored beside the attachments
  (`representation: "mime-body-text-part"`, in its declared charset). The page
  does not list it as an attachment and does not read it: `body.omitted` counts
  such parts, and the page says "The text of this mail is too large to show
  here." (or "Part of the text …" when other text is shown).
- **Files.** The strip over the mail's text and the viewer it opens
  ([files of a mail](#files-of-a-mail)) hold what the mail carries (the S/MIME
  signature part fumi checked is not listed,
  [S/MIME signatures](smime.md#showing-it)). The images the frame shows from the
  mail's own parts are not listed again (owner, 2026-12-11 17:05 UTC: "images
  the body refers to need not be shown as attachments"): for a mail with a part
  the frame can show by `cid:`, the page's loader cleans the HTML as the frame's
  route does and leaves out each part the cleaned document loads from
  `/api/web/mail/<id>/inline/<index>` (`partsShownInFrame` in
  `src/mail/mail-html.ts`). A link to a part, an image in a comment or in a
  dropped element or attribute, and an image part fumi does not serve by its
  recorded type and size stay in the strip. Shown as plain text, such images are
  not shown at all. A part can be shown as an image when it is declared as PNG,
  JPEG (also `image/jpg`, `image/pjpeg`), GIF or WebP, or as
  `application/octet-stream` with a name ending in `.png`, `.jpg`, `.jpeg`,
  `.gif` or `.webp`, is not a body text part, is recorded at most 16 MiB
  (`MAIL_PAGE_LIMITS.inlineBytes`) and belongs to the current extraction. Its
  picture comes from `/api/web/mail/<id>/inline/<index>`, the route of the
  images attached to the mail (see Attached images), which serves it only when
  its first bytes are such an image: otherwise the route answers 404 and the
  file shows its type. Each download links to
  `/api/web/mail/<id>/attachment/<index>`, the part's index in the extraction;
  without a current extraction, or for an entry recorded without an index, a
  file has no download button. The links have no `download` attribute: the
  Worker's headers make the browser save the file and the page stays
  (`src/web/mail-download.ts`).
- **PDFs.** Drawn in the page by [PDF.js](https://mozilla.github.io/pdf.js/)
  (`pdfjs-dist`), as the owner chose on 2026-12-11 at 15:16 UTC over opening the
  browser's own PDF viewer (which would show the sender's PDF as a document at
  fumi's origin without a sandbox) and over images only. A part is drawn when it
  is declared as `application/pdf` or `application/x-pdf`, or as
  `application/octet-stream` with a name ending in `.pdf`, is not a body text
  part, is recorded at most 25 MiB (`MAIL_PAGE_LIMITS.pdfBytes`) and belongs to
  the current extraction. The page loads PDF.js only in the browser and only for
  such a mail (`web/pdf.ts`, `web/pdf-view.tsx`); the Worker does not hold it.
  The page's script reads the bytes from `/api/web/mail/<id>/pdf/<index>` and
  PDF.js parses them in its worker (`/assets/pdf.worker.min-<hash>.mjs`) and
  draws each page on a canvas: the strip says how many pages it has (read for
  that only up to 5 MB, `COUNTED_BYTES` in `web/files.tsx`), and the viewer
  shows the pages one below the other, as wide as the window allows up to 900
  px, each drawn when it comes within 400 px of the viewer's visible area and
  emptied again when it is more than 2,000 px away, at most 100 (`PDF_PAGES`; a
  longer PDF says how many are shown). A page's canvas holds at most 2048 × 2048
  pixels (`MAX_CANVAS_PIXELS` in `web/pdf.ts`): a larger page is drawn less
  sharp, not past the browser's canvas limit. A PDF PDF.js cannot read (not a
  PDF, or one with a password) is shown as a file. PDF.js runs no script of the
  PDF and keeps no links: fumi never loads PDF.js's scripting module
  (`pdf.sandbox.mjs`), its script engine (`quickjs-eval.wasm`) is not copied,
  and nothing but the canvas reaches the page; `test/web-screens.mjs` opens a
  PDF that asks to run script, launch a program and follow a `javascript:` link
  over the whole page, and a tap on it does nothing. Its data files are copied
  by `vite.config.ts` from the package into `/assets/pdfjs-<version>/` (CMaps,
  which Japanese PDFs that name a predefined CMap need, the standard fonts, the
  JPEG 2000, JBIG2 and colour decoders as `.wasm`, and a colour profile, with
  their licences), about 2.4 MB in 196 files, read only when a PDF needs one. A
  PDF is read once for the strip and the viewer, and freed, its read ended, when
  neither shows it any more. The route answers only `GET` (405 otherwise) with
  `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Dest: empty` and
  `X-Requested-With: XMLHttpRequest`, a script's request that a link, frame,
  image, embed or other site cannot send (403), under `mail:read` (403), for
  such a part (404 otherwise). It streams the stored bytes as `application/pdf`
  with `Content-Disposition: attachment`,
  `Content-Security-Policy: default-src 'none'; sandbox`, `nosniff`,
  `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy: no-referrer`
  and `Cache-Control: no-store`, so no browser shows it as a document.
- **Hit targets.** Every link and button of the mail page is at least 44 × 44
  CSS px (the bar's buttons, the outcome line, the code's Copy, the download
  buttons, a sign-in link's Open and Copy), and the screens test checks it at
  phone and laptop size. The owner found the download control too small and many
  hit targets wrong (2026-12-11 15:07 UTC: "the download button is too small, do
  something about it. Many other hit targets are off too"): the attachment rows
  were 28 px tall, and the back arrow and copy button 40 px.
- **Downloads.** The route answers `GET` and `HEAD` (405 otherwise) only to a
  navigation from fumi's own pages: `Sec-Fetch-Site: same-origin`,
  `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest` `document` (a followed link)
  or `empty` (a request started as a download, such as a browser's "save link"),
  so no script, frame, image or other site's link gets the bytes (403). A
  followed link that did not start on fumi's page (`Sec-Fetch-Site` `cross-site`
  or `none`: pasted, or back from an Access sign-in on Cloudflare's site) gets
  `303` to the mail's page instead, where the link works. It needs `mail:read`
  (403) and serves only a part of the current extraction that is not a body text
  part, whose stored object has the recorded size (404 otherwise). The bytes are
  streamed as they are stored, so their hash is not checked (the object's key
  holds it), as `application/octet-stream` with
  `Content-Disposition: attachment` naming the file, `nosniff`,
  `Content-Security-Policy: default-src 'none'; sandbox`,
  `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy: no-referrer`
  and `Cache-Control: no-store`, so the browser saves even an HTML or SVG
  attachment and shows nothing. The name, as the page shows it and the file is
  saved (`cleanFileName`), is the sender's file name with controls, lone
  surrogates, line and paragraph separators, path separators and format
  characters (direction marks, zero-width characters, joiners, also those inside
  emoji, and tag characters) as spaces, without leading dots, and at most 200
  UTF-8 bytes with its extension kept; the saved file is `attachment-<index>`
  when nothing is left. It is written as an ASCII `filename` (other characters
  as `_`) and as UTF-8 `filename*` (RFC 6266). When the stored object is
  missing, the link opens the 404 answer in place of the page; the browser's
  back button returns.
- **Back.** On a phone an arrow at the top, named "Back to the list"
  ([places and panes](#places-and-panes)); a wide window has the list beside the
  mail instead. The place whose list the mail was opened from stays marked, "All
  mail" for a mail opened by its address alone.
- **Failures.** Without `mail:read`: "This sign-in may not read mail." An ID
  that names no mail, is no mail ID, or is shared by two stored mails
  (`message_conflict`, which the MCP tools refuse too): "There is no such mail."
  When the Worker cannot read it, what [its row said](#while-something-loads)
  and that its text could not be loaded, with Try again, and the log has
  `web_mail_read_failed` with the error's name only.

### Files of a mail

The owner asked to see files on opening the mail and to enlarge them by a tap
(2026-12-11 15:07 and 15:17 UTC), and on 2026-12-24 at 11:37 UTC to see them
"straight from the list, not only whether there are any", with a swipe and the
keyboard between several of them
([ADR 0030](adr/0030-redesign-the-web-client.md), `web/files.tsx`).

- **The strip** stands over the mail's text: files side by side, each with the
  picture itself for an image or its type (`PDF`, `XLSX`, `FILE` without an
  extension), its name on one line, its size in decimal units (`48 kB`, and
  `2 pages · 48 kB` for a PDF) and a download button. It moves sideways when
  they do not fit.
- **From a list.** The paperclip and count of a row are a button of 48 × 44 px
  that opens the viewer without the mail; the server function `getMailFiles`
  reads what the mail's page lists. The foot of the viewer names the mail and
  leads to it. Mail marked as spam, undecided or pending has no such button: a
  tap opens the mail, which says so first. While "With files" is in force, a row
  names its first five files on a line of their own (`fileNames` of a search
  row).
- **The viewer** covers the window and is dark in either theme. A swipe, the
  left and right arrow keys, the round arrows of a wide window and the types at
  the foot move between the files; "2 of 3" says where it is, and nothing
  happens past either end (the page's `overscroll-behavior-x` is `none` while it
  is open, or a phone's browser would go back a page). An image is as large as
  it fits and never larger than it is; a PDF scrolls through its pages, with up,
  down and space as well, as the shown file has the focus. Any other type says
  "This type has no preview." and a file whose bytes are not what it says, or a
  PDF with a password, "This file cannot be shown.", both with a download
  button. Two fingers enlarge, as on any page of fumi. Escape, the cross and
  Android's back gesture close it (a modal `<dialog>`).
- **While it is read** a PDF says how much has come ("Loading 12 of 48 kB") over
  a bar. The images beside the shown file are read ahead; a PDF is read once it
  is looked at.

### Details

What the page does not show of a mail opens over it, "Sender and handling", by a
tap on the outcome line or from [the More menu](#the-bar-of-an-opened-mail):
from the foot of a phone's screen, and down the right side of a wide window. The
owner first asked for such details behind a tap rather than on the page, a tap
on the sender showing the signatures, the envelope sender and the real sending
server, and for no policy IDs (2026-12-11 16:05 UTC: "the policy need not be an
ID. Also, details like these could show when an icon is tapped", "tapping the
sender should show the signatures and so on, and also the envelope from and the
actual sending source"), then for all of the mail's metadata, the outcome line
and the owners' results too, folded and opened by a tap, free to move
(2026-12-11 17:13 UTC: "the details such as DKIM shown at the top are in the
way, so make the metadata, owners included, the sender, the policy exclusion and
so on expand when tapped. You may move them"), and then for the basic header
fields and the outcome line at the list's level of detail back on the page,
unfolded (2026-12-12 03:15 UTC: "make the basic information such as from, to, cc
and bcc, and the policy and so on at about the level of detail the list shows,
visible without expanding"). Until the redesign of 2026-12-24
([ADR 0030](adr/0030-redesign-the-web-client.md)) they unfolded in place under
the sender's name. The details (`MailInfo` in `web/mail-details.tsx`) say in one
sentence whether the sending domain is verified (DMARC's result in Cloudflare's
record; nothing for mail Gmail forwarded or without a record), then "How fumi
handled it", and folded below it "Authentication and delivery". They are read
only when first opened, by the server function `getMailDetails` (`mailDetails`
in `src/web/web-mail.ts`), not with the page: the page itself reads no routing
evidence and no original. The answer is
`{ status: "ready", sender, handling, now, timeZone }`, or `not_allowed` (no
`mail:read`), `not_found` or `unavailable` (the log
has `web_mail_details_failed` with the error's name only); a failed read says
"The details could not be loaded." with a "Try again" button, and is tried again
on the next opening too; a second opening reads nothing. The sheets the list
opened from a row's icon and sender until 2026-12-24 are gone
([ADR 0030](adr/0030-redesign-the-web-client.md)): a tap on a row opens the
mail.

- **"Authentication and delivery"** (`readMailSender` in
  `src/web/mail-queries.ts`): one line each, with its icon and word: "Reply-To"
  when the mail has one, "Envelope from" (the SMTP `MAIL FROM` Cloudflare was
  given, from the receipt's `envelope.from`; "none, as a bounce has" for an
  empty one or `<>`), "Envelope to" (the SMTP `RCPT TO` from the receipt's
  `envelope.to`: the address fumi received the mail at, whatever its To says;
  for mail Gmail forwarded, fumi's own address), "Sent by" (the server that
  handed the mail to Cloudflare: its address, then its reverse DNS name when the
  field has one, and the name it called itself in HELO when that differs; see
  [Authentication](#authentication)), then one line per DKIM, SPF, DMARC and ARC
  result: its result word with an icon (a check for `pass`, a mark of alarm for
  `fail`, `softfail` and `permerror`), its domain, and the DMARC policy. A last
  line says whose record it is: "Cloudflare's record at receipt.", or, for mail
  Gmail forwarded, that it is of the delivery Gmail forwarded (the envelope
  sender and the server are then Gmail's). Imported mail has neither envelope
  nor record: "fumi did not receive this mail itself, so it holds no record of
  its delivery." A live mail whose original cannot be read says so instead. At
  most 10 Reply-To addresses show. Below that line, apart from Cloudflare's
  record, fumi's own BIMI check of the sender
  ([BIMI logos](bimi.md#showing-it)), then its S/MIME check of the body's
  signature, for imported mail too ([S/MIME signatures](smime.md#showing-it)).
- **"How fumi handled it"**: the [handling](#handling) lines; on the mail page
  the outcome line itself is above, on the page. Without `mail:routing`, and for
  mail no routing looked at, it says that fumi recorded nothing more, or that
  the sign-in may not see it.

### Handling

The mail page and the [SMS page](#sms) show the routing evidence. The owner
asked for the reasons, rule or classifier policy and owner results on 2026-12-11
at 15:03 UTC and for short explanations of the values
([issue 487](https://github.com/risu729/fumi/issues/487), recorded on 2026-12-13
at 05:56 UTC). `readHandling` reads the evidence behind `explain_routing`
through `routingEvidence`. This requires `mail:routing` because the rule
expressions are private. `getMailDetails` answers for an `sms_<uuid>` with
`sender: null`: an SMS has no sender details beyond its page. The handling is
then all there is, so evidence that cannot be read is `unavailable`, with "Try
again".

| Row | What it explains |
| --- | --- |
| Rule | The deciding rule's label or ID in words, action, category and urgency as of the latest stored version. Open **Match condition** to read its expression. A warning compares that version with the one recorded beside the rule ID. A missing rule and unreadable rules have separate messages. |
| Classifier | The [answer](routing-dispatch.md#outcomes) for each policy, category, urgency and reasons for the answer or hold. Only the newest policy is available for comparison. A matching policy shows its model when known. An earlier one has no model name, and a failed comparison shows "Policy version unknown". Policy hashes stay off screen (owner, 2026-12-11 16:05 UTC). |
| Notification | The bot notification request, its classification, attempts and any failure. HTTP acceptance only confirms that the service accepted the request. Delivery to the bot remains unverified. Device Web Push is separate. |
| Owner | Each plugin considered, the manifest version when known, its response and attempts. "Not sent" explains when fumi lacked a fresh code or link or [could not prepare the input](routing-dispatch.md#grants-a-source-cannot-supply). "Declined by owner" means the plugin itself declined. The panel never reads granted mail fields. |
| Result | The recorded outcome or progress of routing overall. "Routing finished" describes the run. The mail's [Done status](mail-state.md) is independent. |

The owner asked how Owner differs from Result and why some owners have no row
on 2026-12-12 at 03:12 UTC. Matching plugins get their turn in priority order.
A plugin with no row may have failed to match or never been reached.

The number in Result identifies the version of the **whole routing rule set**
used on the last run, which may have been a retry. Result compares that number
with the latest readable version even when no rule decided the mail. A later
run can keep an earlier notification. In that case Rule compares the version
recorded on the notification itself, which a retry can update. A new version
can change only a label or a different rule. It does not prove that
this particular rule changed (owner, 2026-12-12 at 03:13 and 10:10 UTC).
See [rule sets in D1](routing-dispatch.md#rule-sets-in-d1).

`web/mail-handling.tsx` and `web/handling-text.ts` explain the recorded codes
without reading model output or running the rules again. An unfamiliar reason
keeps its code. Update times use the request's time zone. If the evidence cannot
be read, the other details of a mail still appear and `web_mail_handling_failed`
logs only the error's name.

### Authentication

The sender details show the DKIM, SPF, DMARC and ARC results that Cloudflare's
MX recorded when it received a live mail, with the server it received the mail
from. The owner asked for the DKIM results with the rest (2026-12-11 15:03 UTC:
"the results of DKIM and the like too"), and chose Cloudflare's verdict over a
check of fumi's own when offered both (15:19 UTC: "can't we just trust
Cloudflare?"), and asked for the same in the MCP read results (15:33 UTC). No
field is stored: `readMailAuth` (`src/security/mail-auth.ts`) reads the first 64
KiB of the original when the sender details or `read_email` (`full` and
`metadata`, as `authentication`, beside the receipt's `envelope_from`) are read.
Since 2026-12-12 the same field, read the same way, also gives owners'
`authenticatedDomain` and the list's sign-in links
([sender authentication](dkim.md),
[ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md) amendment of
2026-12-12), in place of fumi's own DKIM check; routing rules do not read it
yet. The [BIMI check](bimi.md)
([ADR 0018](adr/0018-show-bimi-logos-verified-by-fumi.md)) reads the same field
on arrival to decide whether a sender's logo shows before the sender's name and
in "How it arrived" ([showing it](bimi.md#showing-it)).

- **Which field.** Cloudflare does not remove an `Authentication-Results` field
  a sender wrote, so the field is taken by position and fails closed: the
  original's first field must be Cloudflare's `Received`
  (`by cloudflare-email.net`), and the unbroken run of Cloudflare's own fields
  after it (`ARC-Seal`, `ARC-Message-Signature`, `ARC-Authentication-Results`,
  `Received-SPF`, `Authentication-Results`, `X-CF-Spamh-Score`) must hold
  exactly one `Authentication-Results`, with the authserv-id
  `mx.cloudflare.net`. A sender's field sits below the run (not read), or joins
  it right after Cloudflare's (two fields: nothing is read), so a sender can
  hide the result but not replace it. The field must not be the run's last
  (Cloudflare writes `X-CF-Spamh-Score` after it): a sender's first line that
  starts with whitespace folds into the field before it. A run the 64 KiB read
  cuts reads nothing, and so does an original that cannot be read (the log has
  `mail_auth_read_failed`). The values inside the field are Cloudflare's own:
  fumi trusts its quoting, as the owner chose to trust its verdict. Anything
  else says "This mail holds no result from Cloudflare." (`found: false`).
- **What is kept.** The value is read as RFC 8601: folded lines joined, comments
  (nested, with `;` and `=` inside) dropped, quoted values unquoted. Only the
  `dkim`, `spf`, `dmarc` and `arc` results are kept, at most 16, each with its
  result word and only these properties as lowercased domains: `header.d` and
  the domain of `header.i` (DKIM; Cloudflare sometimes writes only `header.i`,
  and the details then show it), the domain of `smtp.mailfrom` and `smtp.helo`
  (SPF), `header.from` and `policy.dmarc` (DMARC). No signature, selector or
  address is kept. The details leave out an SPF result of the HELO name beside
  one of the envelope sender.
- **The sending server.** Once the field is found, Cloudflare's own `Received`
  (the first field) gives `server`. Live mail has it as
  `from <helo> (<address>) by cloudflare-email.net (cloudflare) id …` (seen on
  six live mails, 2026-12-11 17:35 UTC), so `host` is null; the common
  `from <helo> (<reverse DNS name> [<address>]) by cloudflare-email.net` form is
  read too. The address is the connection's, as Cloudflare saw it. A reverse DNS
  name is the address's PTR record, which whoever holds the address sets, so the
  details show it below the address as "reverse DNS"; a name of one label
  (`unknown`) is none, and without one the details say nothing of it. The HELO
  name is the server's own claim, kept only as a domain of more than one label
  or an address literal. Since the HELO name is the sender's text, the
  parenthesis must end right before Cloudflare's `by cloudflare-email.net`,
  which must occur once, and no name may hold a parenthesis or bracket:
  otherwise no `server`. No address: no `server`.
- **Gmail forwarding.** For mail Gmail forwarded to fumi
  (`provenance.via: gmail_forwarding`, the receipt's `gmail_relay`), Cloudflare
  judged Gmail's delivery: SPF is Gmail's, DMARC can rest on Google's ARC
  result, and the envelope sender and the server are Gmail's. The details say
  so.
- **Other mail.** Gmail imports and mailbox exports carry headers other hosts
  wrote: no line (`auth: null`, `authentication: null`), as for a missing
  original.

### Quoted replies

The owner asked to fold quoted replies as Gmail does
([issue 483](https://github.com/risu729/fumi/issues/483), recorded on 2026-12-13
at 05:58 UTC). **Show quoted text** reveals the quote in place and **Hide
quoted text** folds it again. Printing shows the quote in either state. The
button works by keyboard and names what it controls. Attachments and the
conversation stay outside the fold.

- For complete plain text on the mail and sent pages,
  [quotedTextAt](../web/quoted-reply.ts) looks for a reply followed by a short
  attribution and then only `>` lines or blank lines through the end. It
  recognizes a sender address (including wrapped addresses and Japanese
  Gmail dates), fumi's `<unknown sender> wrote:` fallback and short forms
  such as `On Tuesday, Alex wrote:`. Prose such as "On balance, this is what
  I wrote" stays visible. The split keeps the original lines and the same
  link rules. Truncated text, omitted parts and text converted from HTML
  stay open.
- For [mail HTML](#mail-html), [quotedHtml](../web/frame-quote.ts) checks the
  cleaned document inside the frame. Both replies and forwards from
  [fumi's composer](../src/outbound/outbound-compose.ts) use `gmail_quote`. The
  reader requires a trailing attribution and `blockquote` with Gmail or
  Thunderbird markers and a visible reply before them. The button lives outside
  the sandbox. It toggles the two elements in place and refits the frame. No
  mail markup crosses into the page.

A lone separator such as `-----Original Message-----` gives no boundary for
later answers. Bare quotations, forward headers and answers between or below
quoted blocks stay visible. Recognition uses the displayed mail alone. Matching
repeated text would require reading earlier mail, and signatures repeat too.
Folding leaves stored bodies, excerpts and search unchanged.

### Mail HTML

A mail with an HTML part in its current extraction (`html: true`) shows that
part in an `<iframe>` from `/api/web/mail/<id>/html`, as decided in
[ADR 0013](adr/0013-web-client-server-rendering-and-libraries.md)
(`src/mail/mail-html.ts`, `readMailHtml` in `src/mail/mail-resources.ts`). Mail
HTML is never part of the page's own HTML.

- **Frame.**
  `sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"`: no
  scripts, no forms, no navigation of the page; links open in a new window. The
  frame shares fumi's origin so the page can fit its height to the mail, up to
  20,000 px, past which the frame scrolls. The page recolours, fits and shows
  the mail as soon as the browser has read its HTML, without waiting for its
  images (owner, 2026-12-24 11:30 UTC). It looks for that at every animation
  frame, since no event reports it to the page. It fits the mail again at the
  frame's load event and whenever the body or an image changes size, so an image
  without a size of its own moves the text below it when it arrives. The frame's
  load event, which the page waited for before, comes only after the images near
  the window: on 2026-12-24, with six openings each of production mail with
  images in a phone-sized window, the median time from the tap to the mail was
  1.34 s with that wait and 0.91 s without it. The height is set by script,
  because the page's policy refuses inline `style` attributes in its HTML. The
  frame is inset by 20 px on every side, as the text is, so the mail is no wider
  than the text and its lines start under the subject (owner, 2026-12-12 03:29
  UTC: "HTML spans the full width; limit it properly, as the text is"). The mail
  never scrolls sideways in its frame (owner, 2026-12-12 04:43 UTC: "for HTML,
  rather than width 100%, make it so that no sideways scrolling is needed";
  `web/mail-fit.ts`). Before each of the first fit and the one at the load
  event, an element it keeps on one line (`white-space: pre` or `nowrap`) that
  is wider than the frame is let wrap, and text with a run of 30 or more
  characters without a space in an element wider than 320 px (a 440-character
  token widened one mail to 4,100 px) gets `overflow-wrap: anywhere`, which
  breaks a word only where it would not fit a line; both are set inline with
  `!important`, where the mail's style sheet cannot undo them. A mail still
  wider than the frame, such as a 600 px newsletter table on a phone, is scaled
  down to the frame's width with CSS `zoom` on its root, as mail apps do. Mail
  that names a fixed width for its layout is laid out at that width and scaled
  down, as Gmail shows it, rather than squeezed into a phone's width (owner,
  2026-12-12 09:57 UTC: "fix it to look like Gmail", with screenshots of a 600
  px mail that fumi had squeezed to the phone's width): the widest `width` up to
  800 px that a shown table, cell, `div` or `center` names in its attribute or
  in px in its own `style` sets the root's `min-width` when the frame is
  narrower. Mail written to reflow is left as it is: one with a media query on
  the width that the frame matches (its phone layout; `screen` or a dark scheme
  says nothing of that), and a width that the element's own style makes fluid
  (`100%`, `auto`), or that it or a box around it caps with a `max-width` no
  wider (or in %), does not count. Images do not count (the frame's style fits
  each to its box), and a width over 800 px is taken for a page-wide box. Text
  is shown as Gmail shows it where the mail does not set it: in Arial, Helvetica
  or the system's sans-serif rather than the browser's default serif (on the
  root, so any font rule of the mail wins), at `small` (13 px) rather than 16 px
  (on the body: a size the mail sets on its root alone is not kept; `rem` stays
  16 px). Both are in the preface of the mail's document
  (`src/mail/mail-html.ts`). The scale is measured again whenever the frame or
  the mail changes size, at the next frame, with the frame's own scroll bar
  hidden (it shows only for a mail taller than 20,000 px, which is then also cut
  off at the right). What scaling cannot bring in, because it grows with the
  frame or the window (a `width: 100%` box with padding beside it, also in a
  body that scrolls by itself), is cut off at the frame's edge, and when nothing
  else would stick out the mail is not scaled. In the dark colour scheme the
  page's script recolours the frame's document as mail apps do (owner,
  2026-12-11 15:10 UTC: "HTML first is fine, but I want the background colour to
  follow the theme"; `web/mail-dark.ts`). It reads each element's colours as the
  browser computed them for the mail as written, all before writing any, then
  sets with `!important`: each background lighter than a relative luminance of
  0.4 made dark, keeping its hue and transparency (white becomes
  `rgb(18 18 18)`, a yellow highlight a dark olive); each text colour whose
  contrast with the background it ends up on is under 4.5:1 made light, keeping
  its hue, when that reads better; light borders made dark and dark borders
  under a contrast of 1.5:1 with their background made light. Dark backgrounds
  (a brand's header) and text that reads well on them stay. Images, and an
  element drawn on a picture (a gradient, or a background image that repeats or
  is sized to cover or fit; not a small icon placed once) with everything in it,
  are left as written, its text colour pinned so it does not take the lighter
  colour of its parent. The frame's ground is the app's surface (`#17191c`), and
  the frame stays hidden until it is recoloured, so no white page flashes first,
  or for at most 2 s should the page's script not run (`reveal` in
  `web/app.css`). A change of the system's scheme reloads the frame. In the
  light scheme the frame shows the mail as written on white.

- **Route.** Only for `GET`/`HEAD` with `Sec-Fetch-Dest: iframe` and
  `Sec-Fetch-Site: same-origin`, which a navigation, a script, an image or
  another site cannot send (403 otherwise), under `mail:read` (403), for a mail
  ID of the form `mail_[A-Za-z0-9-]{1,128}` with a current HTML part (404
  otherwise). It reads at most 4 MiB (`MAIL_PAGE_LIMITS.frameBytes`, what the
  extractor keeps of a body part).

- **Headers.** `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, and this policy:

  ```text
  default-src 'none'; style-src 'unsafe-inline';
  img-src data: https://<fumi's origin>/api/web/mail/<id>/image/
    https://<fumi's origin>/api/web/mail/<id>/inline/;
  form-action 'none'; base-uri 'none'; frame-ancestors 'self';
  sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox
  ```

  `img-src` also names each image the frame loads from its sender (see "Images
  whose sender refuses fumi" below).

- **Cleaner.** `HTMLRewriter` with two lists. Elements whose content a parser
  does not read as markup or that hold a page, object or form control of their
  own (`script`, `noscript`, `template`, `xmp`, `plaintext`, `textarea`,
  `title`, frames, `object`, `embed`, `select`, `audio`, `video`, `canvas`,
  `dialog`), and anything outside the HTML namespace (`svg`, `math`), are
  removed with their content: unwrapping them would turn their text into markup
  past the cleaner. Elements on the allow-list (text, tables, lists, `style` and
  the like) are kept. Any other element, also one fumi does not know (`o:p`,
  `form`, `button`, `marquee`, `custom-element`), is unwrapped: its tags go and
  its content stays, cleaned the same way; `meta`, `link` and `base` have no
  content and so disappear. Kept elements keep only attributes that name no URL
  and run nothing (`class`, `style`, `align`, `width`, `name`, `role`, `aria-*`,
  `data-*` and the like), plus a link's `href` when it is `mailto:`, `tel:`, a
  place in the mail (`#top`) or absolute `http(s)` on another host than fumi's
  own, and an image's `src` when it is a PNG, JPEG, GIF or WebP `data:` URL, a
  remote image (see Images) or an image attached to the mail (see Attached
  images). Every link but one to a place in the mail gets
  `target="_blank" rel="noopener noreferrer"`. A link's `href` is checked after
  its character references are decoded, as a browser reads it
  (`https://fumi.example&sol;x` names fumi's own host), and written back with
  `&` escaped; a host with a root dot (`fumi.example.`) is the same host.
  Comments are removed. Every `<` that HTMLRewriter reads as text is written as
  `&lt;`: it passes such text through as it is, so in `<<!---->img …>` removing
  the comment would otherwise join the two into a tag no handler saw (found in
  review, 2026-12-11). The mail's CSS is kept, so remote images its style sheet
  names are refused by the policy. The document starts with fumi's own doctype,
  `<meta charset="utf-8">` and a white page.

- **Strictness.** The owner asked on 2026-12-11 at 11:30 UTC to loosen the first
  version within what is safe, since many mails would break
  ("it is too strict, so loosen it within what is safe; as it is now, many mails
  would probably break"): unknown elements are unwrapped instead of removed with
  their content, more attributes stay, and phone and in-mail links stay. On
  remote images the owner chose at 11:44 UTC to show them automatically through
  fumi, as Gmail does, and to block the ones that are plainly for tracking, such
  as 1 px images ("block the ones plainly for tracking, such as 1 px ones; the
  rest as proposed"), recorded in
  [ADR 0016](adr/0016-remote-mail-images-through-fumi.md).

- **Images.** As decided in ADR 0016 (`src/mail/mail-image.ts`). The cleaner
  points an image's `src`, the `background` attribute of `body`, `table`, `tr`,
  `td` and `th`, and each `url(…)` in an inline `style` at
  `/api/web/mail/<id>/image/<key>`, where `<key>` is the first 128 bits of the
  address's SHA-256 in hex, for an absolute `http(s)` address (`//host/x` is
  read as https) that has no user name, is not fumi's own host and passes the
  image policy (`checkImageUrl`, `src/extraction/link-policy.ts`: no private or
  reserved host, fumi's zone, `workers.dev` or port). Words that stop a link,
  such as `login` or `confirm`, stop no image since 2026-12-24
  ([ADR 0016 amendment](adr/0016-remote-mail-images-through-fumi.md#amendment-2026-12-24)).
  Other addresses go (`none` in CSS). A remote image gets `loading="lazy"`. Of
  two attributes with one name, the first is read and kept, as a browser does.
  The route serves the first 100 remote addresses the cleaned document names
  (`MAIL_IMAGE_LIMITS.perMail`); later ones are not served. Before that the
  cleaner removes an image that is plainly there to report the opening: every
  size its `width` and `height` attributes state is at most 2 px; it has
  `hidden`; or it has no `class` or `id` (by which a style sheet could show or
  size it, as mails do with images for phones only) and its sizes with its
  inline style winning are all at most 2 px or one is 0, or its inline style
  hides it (`display:none`, `visibility:hidden` or `collapse`, `opacity` of 0 or
  less, `max-width` or `max-height` at most 2 px); or its path is `/wf/open`,
  `/track/open`, `/tracking/open`, `/trk/open`, `open.gif`, or a file named
  `pixel` or `beacon` `.gif` or `.png`. Such a path is also refused in a
  `background` attribute or an inline style's `url(…)` (`none` in CSS). Images
  written into the mail (`data:`), attached to it (`cid:`) or with no `src` stay
  whatever their size, but when the rules above take one for a tracking image,
  its inline style's images other than `data:` become `none`; a
  `width="600" height="1"` divider loads.

  The route answers `GET` and `HEAD` only with `Sec-Fetch-Dest: image` and
  `Sec-Fetch-Site: same-origin` (403), under `mail:read` (403). It reads the
  mail's row on every request (404 when the mail does not exist, has no current
  extraction or no HTML part) and takes the address of the matching key from the
  cleaned map of that HTML part (404 when there is none, also for a mail shown
  as text, a stored HTML part that is missing and an image inside a removed
  element such as `object`), so the address is never in a request path, where
  Workers Logs would keep it, and only addresses a readable mail names can be
  fetched. The map is the one the frame route made, kept in the isolate's memory
  under the mail, the HTML part's object key and the host (16 entries, least
  recently used first out); when the isolate has none, the image requests share
  one read and clean, which is then kept, instead of cleaning once each
  ([ADR 0019](adr/0019-prefetch-remote-mail-images-at-receipt.md) decision 1, so
  a mail with 22 images no longer queues 22 cleans: 3.9 s measured on
  2026-12-11). The Worker fetches it with `src/extraction/link-fetch.ts`:
  `Accept` for the image types below,
  `User-Agent: fumi-image/1 (+https://github.com/risu729/fumi)` and no cookie,
  referrer or other request header, at most 5 redirects, each checked by the
  policy, 10 s and 4 MiB (`MAIL_IMAGE_LIMITS`). It serves the image only when
  its first bytes are PNG, JPEG, GIF, WebP or AVIF (never SVG), typed by them,
  with `Content-Disposition: attachment`, `nosniff`,
  `Content-Security-Policy: default-src 'none'; sandbox`,
  `Cross-Origin-Resource-Policy: same-origin` and
  `Cache-Control: private, max-age=86400`, so opening the mail again on the same
  device does not ask the sender ([timings](remote-image-timings.md)). Anything
  else is 502, and the log has `web_mail_image_unavailable` with the outcome
  (`http_404`, `not_an_image`, `too_large`…), never the address. Image hosts see
  Cloudflare's address and the `CF-Worker` header Cloudflare adds, which names
  fumi's zone. Known limit: the mail's style sheet can name one of the mail's
  own image paths relative to the frame (`url(image/<key>)`, a sender can
  compute the key) and so load an image the mail already shows on a condition
  such as `:hover` ([ADR 0016](adr/0016-remote-mail-images-through-fumi.md)).
  The size and hiding rules look at `img` only: a 1 px `div` with a background
  image loads through fumi.

- **Images whose sender refuses fumi.** Some hosts answer 403 to every Worker.
  For an image with that outcome in `mail_remote_images` (from the fetch at
  receipt, or recorded by the image route at an earlier opening), the frame
  names the sender's address itself and its `img-src` allows that exact address,
  so the owner's browser asks for it, without a referrer, when the address does
  not look like tracking (owner, 2026-12-24 09:28 UTC,
  [ADR 0016 amendment](adr/0016-remote-mail-images-through-fumi.md#amendment-2026-12-24)):
  `directImage` (`src/mail/mail-image.ts`) wants `https`, a file's name at the
  end, at most 200 characters, no query, only plain words in the host and path,
  no open-tracking path and no action or login word, and a frame names at most
  40. The others stay with fumi's route, which answers 502. Mail treated as spam
  never does this, also after "Show images".

- **Images fetched at receipt.** A live mail's remote images are fetched once,
  after routing by the
  [enrichment Workflow](processing-workflows.md#enrichment), and kept in R2
  (owner, 2026-12-12 04:52 UTC,
  [ADR 0019](adr/0019-prefetch-remote-mail-images-at-receipt.md) decisions 2-4,
  `src/processing/mail-image-prefetch.ts`): only by the first processing within
  30 minutes of receipt, never for imported mail or a mail that may not load
  remote images by itself. The step runs after routing and asks
  `mayFetchAtReceipt` (`src/mail/remote-image-gate.ts`), so a mail routing
  marked as spam, or has not decided yet, is not fetched: fetching spam's images
  would tell its sender the address is live. The age and the gate are checked
  again by every fetch step. A plan step cleans the HTML as the frame does and
  returns the image keys still to fetch (never addresses); each fetch step takes
  8 keys, 4 at a time, with the fetcher and limits above, stores a served image
  at `mail-images/<raw key>/<image key>` and records every outcome in
  `mail_remote_images` (`stored`, the fetch outcome, or `mail_cap` past 16 MiB
  of stored images per mail), so a retried step skips what it did. The image
  route, after its checks and with the key still in the current cleaned map,
  serves the stored bytes (typed again by their first bytes), answers 502
  without asking the sender when the fetch at receipt failed or the stored bytes
  no longer pass as an image (asking now would report the opening), and fetches
  as before when nothing was fetched at receipt. Mail that routing ignored is
  not fetched at receipt either since 2027-01-02, and loads its images when it
  is opened.

- **Images no longer stored.** R2 deletes a stored image 180 days after it was
  fetched, by a lifecycle rule on `mail-images/` in `risu729/infra` (owner,
  2026-12-31,
  [ADR 0019 amendment](adr/0019-prefetch-remote-mail-images-at-receipt.md#amendment-2027-01-02)).
  Its row in `mail_remote_images` stays. From that age on
  (`storedImagesExpired`, `STORED_IMAGE_DAYS` in
  `src/mail/remote-image-gate.ts`) the mail's frame names no remote image, like
  that of held mail below, and the page says "Images are no longer stored." with
  a "Load from sender" button. The button loads the frame with `?images=shown`,
  and the image route then fetches each image through fumi. Without `?shown` it
  answers 502 for an image whose row says `stored` and whose object is gone, so
  nothing asks the sender by itself. A sender that answers 403 then is recorded
  in place of `stored` (the row keeps its size and time, so the mail still asks
  nobody by itself), and after the next "Load from sender" the frame names
  that address itself, as above. Images loaded this way are not stored again.

- **Held images (spam).** A mail treated as spam loads no remote image until the
  owner asks (owner, 2026-12-12 04:51 UTC,
  [ADR 0019](adr/0019-prefetch-remote-mail-images-at-receipt.md) decision 5).
  `mayLoadRemoteImages` (`src/mail/remote-image-gate.ts`) decides it for the
  frame route, the image route and the mail page, from the routing job of the
  mail's current bytes ([ADR 0021](adr/0021-flag-and-close-spam.md) decision 6):
  held when the decision has `spam` 1, and while routing has not decided (no
  job, a job for other bytes, a job `waiting` without an outcome, or `held` with
  outcome `unknown`); loaded once a decision is stored without the flag, for
  imported mail and for a live capture that does not notify. For a held mail the
  cleaner gives remote images no path (`none` in CSS), the frame's policy is
  `img-src data:` plus the mail's own `inline/` path, and the image route
  answers 403 `images_held`. The mail page (`remoteImagesHeld` is `spam`) says
  "Images are held back." above the mail with a "Show images" button; it loads
  the frame again from `/api/web/mail/<id>/html?images=shown`, whose image paths
  end in `?shown`, the only image requests the route serves for that mail. The
  choice lasts for that viewing: opening the mail again, or another mail, starts
  held. Images attached to the mail (`cid:`) still show, since they reach no
  sender.

- **Attached images.** As decided in ADR 0013, with the path changed to name the
  part by its index (see the note in ADR 0013's status). A `cid:` address in an
  image's `src`, a `background` attribute or an inline style's `url(…)` names a
  part of the mail by its `Content-ID` (RFC 2392). Each spelling mail uses is
  tried: percent-decoded and as written, with or without angle brackets, first
  exactly, then ignoring case. The cleaner points it at
  `/api/web/mail/<id>/inline/<index>`, the part's index in the extraction, when
  the part has a `Content-ID`, is declared as PNG, JPEG (also `image/jpg`,
  `image/pjpeg`), GIF or WebP, is not a text part of the body and is recorded at
  most 16 MiB (`MAIL_PAGE_LIMITS.inlineBytes`). A `Content-ID` names the first
  part that has it, shown only when that part qualifies. Otherwise the address
  goes (`none` in CSS). A `cid:` in the mail's style sheet is not rewritten, so
  the frame's policy refuses it. A part of the mail tells nobody that it was
  opened, so the tracking rules only keep a hidden one from loading remote
  images of its style (see Images). The same route serves the pictures of the
  files of a mail (see Files), so it serves any part that can be shown as
  an image, with or without a `Content-ID`; a mail's style sheet can name such a
  part relative to the frame (`url(inline/3)`), which shows the mail's own part
  and tells nobody. The route answers like the image route (`GET`/`HEAD`,
  `Sec-Fetch-Dest: image`, `Sec-Fetch-Site: same-origin`, `mail:read`), reads
  the part from the current extraction only, only when the stored bytes have the
  recorded size and SHA-256 and are read within 5 s once R2 answers (the log has
  `web_mail_inline_unavailable` with `source_missing`, `source_size`,
  `source_changed` or `read_failed` otherwise), and serves them only when their
  first bytes are PNG, JPEG, GIF or WebP, typed by them (mail often declares one
  as another), with the image route's headers but `Cache-Control: no-store` (404
  otherwise). The path holds a number, never the sender's `Content-ID`.

- **Failures.** When `HTMLRewriter` cannot parse the document, the frame shows
  the mail's text (the text part, or the HTML read as text) as escaped text, and
  the log has `web_mail_html_unclean` with the error's name.

A mail, as the server function returns it:

```json
{
  "id": "mail_<id>",
  "receivedAt": "2026-12-11T06:30:00.000Z",
  "from": { "name": "Example Code Host", "address": "noreply@example.invalid" },
  "to": ["codehost@example.invalid"],
  "cc": [],
  "subject": "[Example] Please verify your device",
  "code": { "value": "482913", "display": "G-482913" },
  "outcome": { "result": "notified", "by": "rule", "rule": "synthetic-sign-in",
    "label": "Device sign-in", "category": "security", "owner": null, "reason": null },
  "body": { "text": "Hey synthetic-user! …", "from": "text", "truncated": false,
    "omitted": 0 },
  "html": false,
  "attachments": [{ "name": "report.pdf", "type": "application/pdf", "size": 48213,
    "download": "/api/web/mail/mail_<id>/attachment/0", "image": null,
    "pdf": "/api/web/mail/mail_<id>/pdf/0" }]
}
```

### Conversation

The owner asked on 2026-12-11 at 15:11 UTC to see sent mail in the client and,
on the mail page, the earlier mail of a thread and its replies. After a
subagent-reviewed measurement of production mail, the owner decided at 15:27 UTC
("for replies you can go ahead with that"): related mail is found by the
Message-IDs in the In-Reply-To and References headers, fumi-sent mail included,
plus the Gmail thread ID of imported mail. Subjects are not matched.

Why not subjects (production, 2026-12-11): of 362 live mails with In-Reply-To,
267 (74%) name an earlier mail that fumi has, 194 of them a fumi-sent mail; the
95 others name IDs of support desks and notification senders that never reached
the mailbox. Only 16 live mails have a `Re:` subject without reply headers,
while subjects such as a sign-in notice repeat on more than a hundred unrelated
mails.

Implemented so far, the links (migration `0037_mail_reply_links.sql`,
`src/mail/mail-reply-links.ts`, the IDs by `src/shared/message-ids.ts`):

- `mail_reply_links`: one row per Message-ID a mail names, parsed ID by ID from
  its current `mime-v1` extraction: every In-Reply-To ID, then the References
  root and the newest IDs, at most 21, without the mail's own ID. 46 of the 362
  live replies name two IDs in In-Reply-To (a support desk's reply to a
  fumi-sent mail names the sent mail and its own ticket), so the expression
  index of migration 0020, which holds the header as one string, cannot find
  them from either parent. `mail_reply_link_sources` keeps the extraction each
  mail was parsed from, also for mail that names nothing.
- The mail processing Workflow parses each new mail in a step after its preview
  (`link-replies-v1`). The [hourly sweep](mail-tasks.md#the-hourly-sweep) parses
  at most 500 mails a run, oldest source first; between full passes it reads
  only sources added since the last clean pass, and a new extraction is parsed
  again. A write is kept only while its extraction is still current. Rows stay
  when a source goes missing or is extracted again: a reader uses a mail's links
  only while `mail_reply_link_sources.manifest_key` names its current
  extraction.
- `outbound_operations.reply_parent_message_id`: the In-Reply-To of a fumi-sent
  reply, `''` for any other send, written with each new send. A scheduled step,
  removed since, filled the rows stored without it from the verified
  `input.json`, and gave `''` to one whose input was missing or altered.
  `reply_message_id` in
  `input.json` holds the parent's archive key for a `mail_` reply or its
  `sent_` ID for a follow-up. The header links the reply to the parent's
  Message-ID across copies.

Header values are claims by the sender: a link never grants access or proves who
wrote a mail. `mail_reply_links` has no principal: a reader shows linked mail
only under `mail:read`, and fumi-sent mail only in the sent states. When
anything else is linked, the pages of a mail and of a send show the
conversation:

- a mail that answers another (it has an In-Reply-To, `answers`) has "Earlier
  messages" above its text, the last two until "Show n earlier" is tapped, with
  the place of one kept while they are read, and "Later messages" under it;
- any other mail, and a send, has "This conversation" under it, all of it with
  the open one marked.

It is read by `src/mail/mail-conversation.ts` for `web/conversation.tsx` (server
function `getConversation`). Members, oldest first:

- From the anchor's own Message-ID and the IDs it names (In-Reply-To, then the
  References root and newest, as the links keep them), each round looks up by
  index: the mails whose links name an ID (`mail_reply_links`, only while
  `mail_reply_link_sources` names the manifest of the mail's extraction) and
  the sends whose `reply_parent_message_id` is one, for replies;
  and the mails whose Message-ID header (the expression index of migration 0020)
  or sends whose `provider_message_id` is one, for the mail named. Each round
  then looks for replies to what it found, and for the mail that what it found
  names: a mail's In-Reply-To and References (so a chain of In-Reply-To alone is
  followed up from its newest mail) and a send's answered mail (a support desk's
  reply names the owner's send, and the send names the mail it answered). Four
  rounds at most.
- An imported Gmail mail adds its account's Gmail thread, as `read_email_thread`
  does.
- Mail is one row per copy group (ADR 0004), the anchor's own copy for its
  group. A send is never merged with an archived mail of the same Message-ID:
  anyone who received it knows that ID. A copy of a send that came back to the
  mailbox shows beside the send.
- Each lookup reads at most 100 rows (in index order, not by time) and at most
  200 mails are gathered; the section shows the 50 members nearest the open one
  in time among them. It says that only part may be shown when a lookup or the
  gathering was cut, rows were left out, or the fourth round still found mail
  whose answers were not looked for.
- A row shows the sender (a send: "To" and its first To address in address
  order, with the send icon), the time, the subject where it differs from the
  page's, the preview and the Imported icon, and opens that mail's or send's
  page.

A Message-ID header stored with more than the ID (a comment, spaces) is not
found by its own ID, as for `read_email_thread`; a reply naming it is still
found by its links. A mail with no Message-ID, or whose extraction is not done,
walks from the IDs it names and its Gmail thread only. The conversation is read
beside the mail on the Worker; a failed request for it leaves the page with the
mail alone. The mail page does not wait for it: the mail shows first and the
conversation is added when it arrives (owner, 2026-12-24 11:30 UTC). When the
page is read again, as after Done, the section shown stays until the new answer
arrives. The page of a send still waits for both. MCP `read_email` returns the
same members
([agent mail: conversation](agent-mail.md#conversation)).

## Notifications

Web Push to the owner's browsers (ADR 0013). Implemented: subscribing a browser,
listing and removing devices, sending a device a test, and pushing a new mail a
routing rule asks for, such as the owner's push-only rule for verification codes
and sign-in links ([verification codes: push](verification-codes.md#push), ADR
0017 item 15).

- **Scope.** The server functions (state, store a subscription, check it, remove
  a device, send a test) need `mail:read`, because notifications will carry mail
  content. A principal without it sees "This sign-in may not use notifications."
  and gets neither the public key nor the devices; storing, removing and sending
  do nothing for it.
- **Keys.** The optional secret `WEB_PUSH_VAPID` holds one VAPID key pair as
  JSON: `{"publicKey":"B…","privateKey":"…"}`, the public key as an uncompressed
  P-256 point (87 base64url characters) and the private scalar (43). The page
  gives the public key to the browser; the Worker signs each push request with
  the private key, with the API origin as the VAPID subject. Without the secret,
  or with one that is not such a pair, the page says "Notifications are not set
  up on the server." and reads no table. To make a pair, generate an ECDSA P-256
  key with Web Crypto, export the public key as `raw` and take `d` from the
  private key's JWK, both base64url without padding; set the JSON as the secret
  in the GitHub `production` environment
  ([Worker secrets](repository-conventions.md#worker-secrets)) and keep the
  private key nowhere else. A browser's subscription is
  bound to the public key it was made with, so replacing the pair invalidates
  every stored subscription: the push service refuses them (403 by RFC 8292,
  which keeps the row), and each browser has to allow notifications again (the
  page replaces its old subscription, under a new endpoint). Delete the rows of
  `web_push_subscriptions` when replacing the pair, or the old ones count toward
  the limit.
- **Subscriptions.** The switch "Notify this device" asks the browser for
  permission, subscribes through the service worker and stores what the browser
  returns in D1 `web_push_subscriptions` (migration 0034): the push service's
  endpoint URL and the browser's two keys, under the signed-in principal. Only
  an endpoint on `https://fcm.googleapis.com/` is stored (Chrome on Android and
  on desktop; any path on that host), and the host is checked again before each
  request, so a row cannot make the Worker call another host. The keys are
  checked for their shape only. A principal has at most 10 subscriptions; the
  same browser subscribing again replaces its row. An endpoint belongs to one
  principal: if the same browser subscribes while signed in as another
  principal, the row moves to that principal. The endpoint URL is the secret
  that allows this, and fumi shows it to no one.
- **Staying subscribed.** Each time the app opens in a browser that has allowed
  notifications, the page asks whether fumi stores its subscription (a fourth
  server function, `mail:read` too). When no row has its endpoint, because the
  push service answered 404 or 410 and the row was deleted, or the browser holds
  no subscription, the page drops the old subscription, subscribes again and
  stores the new one, unless the principal already has 10 devices. A row of
  another principal is left alone: only the switch in that browser
  moves it. Tabs take turns (a Web Lock), so one tab's unsubscribe does not end
  what another stored. Chrome does not fire the service worker's
  `pushsubscriptionchange`, so the page does this. Added after the first real
  push on 2026-12-12 at 09:49 UTC got 410 for the owner's only device, which was
  deleted, so later pushes reached no device until the owner allowed
  notifications again.
- **Devices.** The settings list each browser that gets the notifications, the
  one in hand first, by the name it gave when it subscribed (its model or
  system, and the browser: "Pixel 8, Chrome") and the day it last did. A row of
  before migration 0068 has no name until that browser opens fumi again. The
  page knows a device by the SHA-256 of its endpoint, not by the endpoint.
- **Turning a device off.** The switch ends this browser's subscription, and a
  row's trash button, after a second question, removes another device. Its row
  is deleted and its hash is kept in `web_push_removed`. Without that, a browser
  whose permission still stands would subscribe again as it next opens
  ("Staying subscribed"); it is told that it was removed, unsubscribes and
  remembers in its own storage to stay off (`web/push-switch.ts`). Only the
  switch in that browser turns it on again. fumi cannot know a browser whose
  site data was cleared while its permission stayed, or that dropped its
  subscription after it was removed elsewhere: such a one is new, subscribes as
  it opens and is in the list again.
- **Test notification.** "Send a test" beside a device pushes
  `{"title":"fumi","body":"Test notification","path":"/"}` to that one,
  encrypted to its keys (`aes128gcm`, RFC 8291), with a lifetime of 300 seconds
  at the push service, and says whether the push service took it, or that the
  device takes none any more and is off the list. The service worker shows it; a
  tap opens `/`.
- **Gone devices.** When the push service answers 404 or 410 for a subscription
  (the browser unsubscribed or the subscription expired), its row is deleted, so
  stale rows do not fill the limit. Any other refusal or failure keeps the row:
  it may be fumi's own fault or an outage.
- **Failures.** If the devices cannot be read, the page still renders and
  this section says "Notifications could not be loaded. Reload to try again."
  (`web_push_state_failed` in the logs). The list comes from the screen's
  loader, so opening the screen and every action on it update it. If the loader
  itself fails in the browser, the page shows "The page could not be loaded."
  with "Try again", which loads the address anew.
- **Logs** (`web_push_refused` with the status, `web_push_failed` with the
  error's name) name no endpoint: its path is the device's push address.
- **Code and sign-in-link mail.** A new live mail with a code or a sign-in link
  the list shows pushes
  `{"title":"<From address>","body":"Code 482 913","path":"/m/mail_<id>?copy=code"}`
  with `"copy":"code"` and `"tag":"from:<From address>"` (or
  `"body":"Sign-in link · <host>"`, without `copy` and `?copy=code`; `tag` is
  the From address in lower case, only for a sender whose domain Cloudflare
  authenticated) to the devices of every principal whose grant still includes
  `mail:read`, once, unless an owner handled it or an `ignore` rule decides it
  ([verification codes: push](verification-codes.md#push)). A tap opens the mail
  page.
- **Copying a code.** A service worker of a web page has no
  `navigator.clipboard` (Chromium gives it to extension service workers only),
  so a notification cannot copy by itself (owner's ask, 2026-12-18 14:44 UTC). A
  code's notification has a "Copy code" button; it and a tap both open
  `/m/mail_<id>?copy=code`. That page copies the code once as it opens, unless
  it has expired, and its Copy button says "Copied" for a moment as after a
  click. Chrome writes the clipboard without a click but only for a focused
  page, so when the page is not focused yet it copies on the window's first
  `focus`. After the attempt (copied, or "Not copied" when the browser refused)
  it replaces its address with the one without `copy` (the mail is not read
  again), so a reload or a step back copies nothing. When no attempt ran (the
  code expired, or the window never got focus) the address keeps `copy=code`,
  and a reload copies a code that is still valid.
- **Same sender.** The `tag` makes a newer code or link from the same
  authenticated sender replace the older notification and alert again
  (`renotify`), so spent codes do not stack up
  ([verification codes: push](verification-codes.md#push)).
- **Icons.** `public/sw.js` carries the notification's `icon` and `badge` as
  `data:` URLs of `icon-192.png` and `badge-96.png` (test/web-screens.mjs checks
  they match). When the notification named the files, Cloudflare Access answered
  every fetch of them by Chrome on Android with 401 (2026-12-18 07:09 to 14:06
  UTC), and Android drew a grey "F" in place of the icon.
- **Rules.** A routing rule with `push: true` pushes the new mail it decides,
  with the subject as the text when the mail has no code or link
  ([verification codes: push](verification-codes.md#push)).
- **Mail that could not be delivered**
  ([ADR 0030](adr/0030-redesign-the-web-client.md), owner 2026-12-24 11:49 UTC).
  When a recipient of a sent mail ends as bounced, failed, rejected or
  suppressed, the devices of every principal whose grant still includes
  `mail:read` get "Mail not delivered" with the recipient, how many more failed
  and the subject; a tap opens the mail's Sent page. Mail an agent sent pushes
  too, also under a service principal: it is the mailbox's mail. Mail the
  provider refused as it was handed over pushes "Mail not sent", and so does a
  send by hand that fumi held while it could still be taken back; any other
  scheduled send that it held pushes "Scheduled mail not sent". Both give the
  reason, and a tap opens its [page](#sent), where it can be sent again. A
  complaint pushes nothing (the mail arrived), and neither does a submission
  whose outcome is unknown: it may have been sent, and Sent says so.
  `src/push/send-push.ts` looks for failures after each batch of delivery
  events, after each send and when a scheduled one is held
  ([mail tasks](mail-tasks.md)), and in the hourly sweep. D1
  `send_failure_pushes` (migration 0066) holds how many failed recipients were
  pushed, written before the request leaves: a send pushes once, and again in
  place of the older notification (`tag`) when more of its recipients have
  failed, at most every five minutes. The push service keeps it for 24 hours. A
  push it does not accept is not repeated. The text names a recipient and the
  subject, which is why it goes only to those who may read mail.

A real subscription and delivery through Chrome's push service cannot be checked
from the cloud; the owner did it on the phone on 2026-12-11 at 07:57 UTC
([roadmap](roadmap.md#phase-4-owner-web-client)).

## Files

| Path | What |
| --- | --- |
| `web/` | Browser and server-rendered UI code: `router.tsx`, `routes/`, `start.ts`, `app.css`, `mail-parts.tsx` (what a row and the mail page share), `mail-details.tsx` (the [details](#details) a tap opens), `mail-handling.tsx` (their [handling](#handling) lines), `mail-bar.tsx`, `sheet.tsx`, `notice.tsx`, `reading-order.ts` (the [frame of an opened mail](#the-bar-of-an-opened-mail)), `sent-parts.tsx` (a send's delivery), `conversation.tsx` (the [conversation](#conversation) under a mail), `composer.tsx`, `address-field.tsx`, `draft-keeper.ts`, `sending.ts`, `send-later.tsx`, `answering.tsx`, `drafts-list.tsx`, `scheduled-list.tsx` ([writing](#writing)), `notifications.tsx`, `push-device.ts`, `push-switch.ts` (this browser's [notifications](#notifications)), `size.ts`. `routeTree.gen.ts` is written by the build and committed. |
| `public/` | Files served as they are: `manifest.webmanifest`, `sw.js`, the icons. |
| `src/web/web-app.ts`, `src/web/web-context.ts`, `src/web/web-mail.ts`, `src/web/web-write.ts`, `src/mail/mail-conversation.ts`, `src/web/mail-handling.ts`, `src/push/web-push.ts` | The Worker's side. |

`public/sw.js` handles `push` (shows a notification from a JSON body with
`title`, `body`, `path` and the optional `tag` and `copy`, with the
[icons](#icons) `icon-192.png` and `badge-96.png` written into it) and
`notificationclick` (opens that path if the URL parser places it on fumi's own
origin, otherwise `/`; in a window the worker controls when there is one, one
on screen first, otherwise in a new one). It focuses that window and then
navigates the client `focus` returns: a client is its document, so after
`navigate` the old one is gone and its `focus` rejects. Chrome lets a tap focus
or open one window, once, within 10 s; `navigate` needs no such permission, so
when `navigate` fails the focused window stays on its page, and when `focus`
fails nothing opens. The earlier order (navigate, then focus the old client)
left a tap on a code's notification showing nothing on the owner's phone
(2026-12-21 04:08 UTC). The new order is checked with stand-in clients in
`test/web-screens.mjs`, and the owner confirmed it on the phone (2026-12-24
03:20 UTC). It has no `fetch` handler and stores nothing.

The text is English. Colours follow the system's light or dark setting
(`prefers-color-scheme`); there is no switch. They are named in `web/app.css`:
ink in three levels (`text`, `muted`, `faint`, each at least 4.5 to 1 on its
grounds), hairlines and one hover ground, `owed` for what is still owed on a
kept mail, and `warn` for problems alone
([ADR 0030](adr/0030-redesign-the-web-client.md)). Text is in IBM Plex Sans and
codes in IBM Plex Mono, two Latin files the build takes from their packages and
fumi serves; Japanese is in the device's own font.

### Icons

The icon is a mizuhiki cord knot (a trefoil with a gap at each crossing),
in one colour. The owner chose it on 2026-12-11 at 16:26 UTC from sixteen
one-colour ideas, after ruling out the kanji 文 as it is (16:10 UTC). One colour
because Android draws a notification's status bar icon from the alpha alone.

| File | What |
| --- | --- |
| `public/icon.svg` | The favicon and the source of the others: the knot alone on a 24 × 24 grid, stroke 2.2, `#1b1d1f`, or `#e8eaed` under `prefers-color-scheme: dark`. |
| `public/icon-192.png`, `public/icon-512.png` | The manifest's `any` icons: the knot in `#e8eaed`, its 24 × 24 grid at 62% of the side (the knot itself about 49%), on a `#111315` square with corners of 22% of the side, transparent outside. |
| `public/icon-maskable-512.png` | The manifest's `maskable` icon: the same knot, its grid at 56% of the side, on a full `#111315` square; its farthest pixel is 26% of the side from the centre, inside the safe circle of 40%. |
| `public/badge-96.png` | The notification `badge` in `public/sw.js` (as a `data:` URL): the knot in white, its grid at 92% of the side, on transparent. |

The PNG files are Chromium screenshots of SVG files built from `icon.svg`'s
paths at those sizes; nothing in the build generates them.

## Checks

- hk's `tsc` step (in `mise run check`) checks two programs: the Worker's
  (`tsconfig.json`) and the browser's (`web/tsconfig.json`, with the DOM
  library). The DOM library changes the types of Workers APIs that `src/` uses,
  so one program cannot hold both.
- `test/web-app.test.ts` (in `mise run test`) renders the screens inside the
  Workers runtime with synthetic Access tokens: the JWT and origin checks, the
  nonce policy, escaping of the identity text and of a mail's sender, subject,
  recipient, preview and code, each row's icon, colour and words, the search box
  at the top, the "Not notified" condition only on the narrowed list, the link
  of each row to its mail page, To do's order (live codes, kept mail with its
  note, new mail) and where the list's old addresses lead, the mail page's
  escaping, time, the outcome line that opens the details, the addresses (Bcc
  too) and the outcome line on the page and the sender's details not until it is
  tapped, attachments and their download links, frame for HTML, and marked
  place, and its answers for no such mail, no scope and a failed read, the mail
  HTML route (its headers, the cleaned body, `HEAD`, the refused `Sec-Fetch-*`
  combinations, methods, scope and sign-in, IDs that name no mail or no HTML,
  encoded spellings, and the text it sends when the cleaner fails), cache
  headers, the server function's header checks, also under encoded spellings of
  its path, and no redirect to another host; the image route (the frame naming
  an image by its key only, the image fetched by the Worker, `HEAD`, refused
  `Sec-Fetch-*` combinations, method, scope, sign-in, and 404 for a tracker's
  key, an address the mail does not name, another mail, an encoded path and the
  address in a query); and the attached-image route (the frame naming the part
  by its index, its headers, `HEAD`, a part declared as another image type
  served as its own, refused `Sec-Fetch-*` combinations, method, scope, sign-in,
  and 404 for bytes that are no image, a part without `Content-ID`, an unknown
  part, a mail that does not exist and an encoded path); and the download route
  (the page's links, the bytes and headers, a file without a name, `HEAD`,
  refused `Sec-Fetch-*` combinations, the `303` for a link followed from
  elsewhere, method, scope, sign-in, and 404 for a body text part, an unknown
  part, `00`, a mail that does not exist and an encoded path).
- `test/mail-download.test.ts` checks the saved file's name (separators,
  controls, direction marks, lone surrogates, joiners, leading dots, empty
  names, the length in bytes, the extension, and the longest name the extractor
  keeps), its `Content-Disposition` in ASCII and UTF-8, which `Sec-Fetch-*`
  combinations and methods are refused, the response headers and the route's one
  spelling of an index.
- `test/mail-image.test.ts` checks which addresses fumi may fetch (also fumi's
  own host where the link policy would allow it), keys, the tracking rules (also
  images that stay: dividers, images with a class, paths that only start like
  one), CSS `url(…)` rewriting, and the fetch: headers, types by first bytes
  (also AVIF with a generic major brand), the only request header it sends, and
  its 502s (HTML, SVG, a video, 404, redirects to a private host or fumi's zone,
  size, network) with logs that name no address; and which part each spelling of
  a `cid:` address names, and which first bytes an attached image is served for
  (not SVG, HTML or AVIF).
- `test/mail-html.test.ts` cleans the hostile mail of `test/hostile-mail.mjs`
  and reads the result back with `HTMLRewriter`: removed elements, the one
  `meta`, no handler or URL attribute, which links keep their target, which
  images go through fumi under which key (and that the cleaner reports exactly
  those addresses), which tracking images are gone, that images in removed
  elements get no key, the cap of 100, `loading="lazy"`, inline CSS images, the
  first of two attributes, `cid:` images (also at 1 px, and one the mail does
  not have; in the hostile mail written with a character reference,
  percent-encoded brackets, as an SVG part and hidden), no remote style image
  for a tracking image that stays, tracking paths in styles and `background`,
  what text stays, and the preface, the text document and the policy. That is
  not a browser's parser: the browser check is in `mise run test:screens` below.
- `test/web-mail.test.ts` checks the list's rows and order, that imported mail
  is left out, that a preview and a code come only from the current extraction
  of the live original, the outcome of every recorded state (also a lane settled
  before its job, a job for other bytes, an import sharing the ID, and
  classifier's words and IDs that are no symbols), which of those the "Not
  notified" list keeps, its pages and the catalog rows it reads, the mail page's
  fields, whether it has HTML, the HTML read for the frame (with its text, its
  limit, missing parts and scope), the image parts a frame can show and their
  reads (type, `image/jpg`, `Content-ID`, the first part of a `Content-ID`, text
  parts, both size limits, a missing object, bytes of another hash, scope, an
  extraction that is no longer current), body (text part, HTML part read as
  text, the cuts at both limits, empty and missing parts, text parts kept beside
  the attachments, no current extraction) and attachments (their download paths,
  none without a current extraction or an index, names without direction marks),
  an attachment's download read (the bytes, `HEAD`, a body text part, a size
  other than recorded, a missing object, scope, a mail that does not exist, an
  extraction that is no longer current), its answers for imported mail and IDs
  that name no mail, the header fields of a mail without an extraction, one row
  per original, metadata of unexpected shapes, paging (also across mail of equal
  or missing times), refused positions, that the catalog rows read for a page do
  not grow with the catalog or with the page's depth, the `mail:read` check, a
  failed catalog read, the request's time zone and the text of times.
- `test/web-mail.test.ts` also checks reading upwards from the last page to the
  newest (equal times across a page boundary, mail without a time, the narrowed
  list, a position above the newest row, a refused position) and the files a row
  counts.
- `test/web-mail.test.ts` also checks search: the split into words and
  operators, words found in a body and a text attachment of live and imported
  mail with one row per mail and its excerpt, operators narrowing words, a
  search of headers alone and its pages, each reason a search cannot run,
  refused positions (another search's, a headers search's position for words,
  too long), the one read of the rows' fields (two sources sharing an ID, an
  unknown ID), the scope and a failed read. `test/sent-body-search.test.ts`
  checks that `sent: false` leaves sent mail out on every page.
- `test/web-write.test.ts` checks whom an answer goes to and from which address,
  the answer that was begun, a save whose answer was lost against a real
  conflict, the files, a send that waits, is taken back or goes out, the list of
  drafts, a mail that waits for its time or was held, one sent again to those it
  did not reach, and a follow-up. `test/send-times.test.ts` checks the times
  that are offered. `test/writing.test.ts` checks the addresses typed in a field
  and when a draft is saved. `test/web-screens.mjs` writes, takes back,
  forwards, deletes, sends, sends later and again, and follows up at both sizes.
- `test/web-push.test.ts` checks which subscriptions are stored, that principals
  do not see each other's, that `mail:read` is needed, and a sent test
  notification: the VAPID signature verifies with the public key, the body opens
  with the subscribing browser's keys and no other, the logs name no endpoint,
  rows the push service reports as gone are deleted, and a removed device is
  told so. No list names a push address.
- `test/artifact.mjs` (in `mise run test:artifact`) runs the production build:
  the screens and files need the JWT, the built list query shows a synthetic
  mail from D1, every file the page names is in the build, the built server
  function answers only a script's call under each spelling of its path, a POST
  to any server function is refused unless it names this origin, and redirects
  stay on the origin.
- `mise run test:screens` opens the production build in Chromium at 412 × 915
  and 1440 × 900, light and dark, and writes screenshots to
  `.cloudflare/screens/`. Chromium reaches the build over local HTTPS through a
  stand-in for Access, so it sends its real `Sec-Fetch-*` headers and registers
  the service worker. On the list it checks 50 rows of 57, the icon and its
  words on nine rows, a row's height, a pull at the top by a wheel and by a
  finger reading the list again, on To do that the copy button puts the code on
  the clipboard and says so, that the search box is a 44 px target, the "Not
  notified" list (the old `?show=` address leading to it, its first rows, its
  older rows read by scrolling, still narrowed, and back to all mail by its
  cross), older rows read by scrolling to the end of all 57, a mail opened far
  down and the return by the back arrow and by the browser's Back to the same
  rows at the same place (on a laptop, the list staying in its place beside one
  mail and the next, the open one's row marked), a list opened at an older
  position reading newer rows above without moving the rows on screen, a
  `before` that is not text, that mail arriving while the list is open shows on
  top when the window comes back to the front and leaves again, that the rows
  stay when that read fails, and "Could not update" when a pull fails and its
  end at the next pull. On search it checks the list's search box leading to it
  on `/mail`, that nothing but the box stands over the list at rest, every
  choice in view once opened and the rows under them, a search typed in the box
  (its address, two rows of live and imported mail, the marked words, the
  "Imported" icon, the marked place), Japanese words, a search of headers alone,
  two characters looked for in subjects, a search that is too short, the
  suggestions while typing (words, subject, senders by name and address, a
  condition of that name) taken with the arrow keys or a tap, To set from its
  people or as typed and left again, Escape changing nothing, "Last 7 days" and
  picked dates (the query they write, the box keeping the words), one choice
  added to another while the list is still read, a cross and Clear, conditions
  in the address with a quoted value, operators no choice writes shown in words,
  each State and most Handling choices, the keyboard staying on a choice, the
  conditions opened far down the list, SMS keeping What, State and Handling
  alone and words typed there searching mail, and results rendered from the
  address alone opening their mail. A sign-in link: To do's Sign in (its
  address, new tab and `rel`), the page's region with the verified sender and a
  neutral link's warning, 44 px targets, and once expired no line on To do and
  the page's struck hosts with nothing to open or copy. On the mail page it
  checks that a click on a row's icon opens it, that the sender's address, the
  To address and the outcome line show on the page, the details a tap on the
  outcome line opens over it (the rule's label, classifier, notification, an
  owner fumi sent nothing and one that declined with the note on matched owners,
  and the result, then the envelope, the server and Cloudflare's verdict, no
  policy hash) and closes, opening again without a second read, the body, the
  copy button, the mail's ID from More, the marked place, the back arrow, a mail
  in HTML only (its frame, fitted to the mail's height, its link opening outside
  the frame, its logo loaded through fumi from a stand-in image host, its
  attached stamp image (`cid:`) drawn from the mail, its tracking image gone and
  never asked for, the title and the page variable its script would have
  changed, its plain text from More and back, its Cc address on the page, its
  attachments, and a tap on one saving it under its Japanese name with its bytes
  while the page stays; its files moved through by the keys, the buttons and a
  finger, also from the list), a reload, an ID that names no mail, and a hostile
  mail (`test/hostile-mail.mjs`): every element and attribute the browser parses
  in the frame is on the allow-list, its only links are the allowed ones, its
  images come only from `data:`, fumi's image route or its attached raster part
  (not its SVG part), nothing in it runs, the Worker asked for exactly its
  eleven public remote images and none of its tracking ones, and its only
  reported problems are the policy's refusals of its style sheet's remote image.
  On the settings screen it checks that a blocked permission says so; and, with
  a stand-in for the browser's push service, the switch on and off, a test that
  reaches the push service's stand-in, a device removed after a second question,
  a forgotten subscription made again, and a browser that was removed elsewhere
  staying off. Last, an SMS stored meanwhile shows among the mail, opens its
  page and returns, and Type keeps SMS alone (its cross showing mail again) and
  Mail alone. Then a kept mail is the one row of `/mail?q=is:todo`, marked
  "kept" for a screen reader; its page's "Status" region shows the note, Done
  records `web` (and beside the list opens the mail still to do) and offers
  Keep, Back to To do takes the decision back, and Keep keeps it again with no
  note ([mail state](mail-state.md#the-web-client)). Working through To do on
  its own, at both sizes: Keep on the first row on screen and its Undo, and a
  code that expires, leave the other rows where they are; Undo of Keep on a done
  mail writes back its note; from an opened mail the arrows go to the ones
  around it, Done opens the next one, a second tap leaves that one as it is,
  Undo returns, and Back is the list without what is done; on the laptop the
  page itself never scrolls, a mail prints without the list, the opened mail
  takes the keyboard, the list keeps its place over Back, Settings and Back
  finds the same list, and a list that cannot be read says so and is read again.
  The keys and several rows chosen, at both sizes: a finger that rests on a row
  chooses it and one that moves does not, Done of three and its Undo with the
  notes they had, one that somebody else decided meanwhile, a try without a
  connection that keeps the rows chosen, every key from a row and from an opened
  mail, also once its own text has the focus, and Escape back to its row.
  Nothing in `mise run ci` covers the checks of this paragraph. The task fails
  on a script error, a policy violation, a failed request or sideways scrolling.
  It is not part of `mise run ci`: it needs a Chromium
  (`playwright install chromium`, or `PLAYWRIGHT_CHROMIUM_EXECUTABLE`).

Not checked by any of these: a real Access sign-in, installing the app on the
phone, and browsers other than Chromium.

## Known limits of the build

- `cf build --mode production` is refused once TanStack Start is installed, so
  the build task runs `cf build`; the build output still records the production
  mode.
- Vitest needs the Start plugin, `fsModuleCache: false` and the
  `TSS_SERVER_FN_BASE` value in `vitest.config.ts`.
- `vite dev` does not start on this repository, with or without the web client.
