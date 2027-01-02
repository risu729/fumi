# Mail state

Each live mail and SMS says whether anything is still owed on it: `new` (nobody
has decided), `kept` (something is still owed, with an optional note) or `done`
([ADR 0017](adr/0017-track-what-is-still-owed-on-each-mail.md)). It replaces
Gmail's INBOX label as the Grok inbox bot's to-do list.

## Status

| Part | State |
| --- | --- |
| D1 tables `mail_states`, `mail_state_changes`, `mail_state_start` (migration 0041) | implemented |
| `set_mail_state` and scope `mail:state` | implemented |
| `mail_state` in `read_email`, `batch_read_email` (`full`, `metadata`) and `read_sms` | implemented |
| `is:new`, `is:kept`, `is:todo`, `is:done`, `is:unmarked`, `rfc822msgid:`, `search_sms` state filter, health counts, other copies' states | [done](#searching-by-state) |
| Web client "To do", row marks, page buttons (first Done, Keep and Reopen; since 2026-12-18 Done, Keep and Back to To do), search Status filter | [done](#the-web-client) |
| `kept` without a note, `new` to take a decision back, page buttons Done, Keep and Back to To do (ADR 0017 amendment of 2026-12-18) | done |
| Bold `new` rows and row swipes (left Done or back to To do, right Keep) | [done](#the-web-client) |
| `outcome:` search operator and the search's Outcome filter | [done](#searching-by-state) |
| The search's Spam filter (`is:spam`, `-is:spam`) | [done](web-client.md#conditions) |
| Four routing outcomes `notify`, `leave`, `ignore`, `unknown` (ADR 0017 item 7), low confidence → `leave` (item 8) | implemented ([routing dispatch](routing-dispatch.md#outcomes)) |
| Routing writes `done` (`ignore` rule, owner `handled`) | [implemented](#routing-closes-mail) |
| Classifier `ignore` writes `done` when a sender note allows it (item 12) | [implemented](#routing-closes-mail) |
| Rule inputs `authDomain` and `channel`, SMS evaluated only by rules that name `channel` (item 9) | implemented ([routing rules](routing-shadow.md#cel-implementation-and-bounds)) |
| Sender notes, classifier `ignore` allowed by a note (items 11–12) | implemented ([routing policy](routing-policy.md#sender-notes)) |
| Cutoff after the rules, before the classifier (item 17) | implemented ([notification cutoff](routing-dispatch.md#notification-cutoff)) |
| State start time set in production | done: 2026-12-12 14:16:08.898 UTC ([production](#production-rollout)) |
| Gmail INBOX threads marked `kept` (ADR 0017 item 18, step (d)) | done ([production](#production-rollout)) |

## Storage

Only decisions are stored. `mail_states` has one row per item that someone
marked, keyed by the item's R2 key (`archive_sources.raw_key` of a live
original, or `sms_messages.raw_key`), with `kind` (`mail` or `sms`), `state`
(`kept` or `done`), the item's `received_at`, `changed_at` (milliseconds), the
self-reported `actor`, the verified `principal` ID and `note` (optional).
`mail_state_changes` keeps every change (`from_state` is null for an item with
no earlier decision; `to_state` `new` when a decision was taken back and the
item's row deleted, migration 0055).

`mail_state_start` holds at most one row, `start_at`. Without it no item is
`new`: an unmarked item has no state, and `mail_state` is `null`. With it, an
unmarked live mail or SMS whose `received_at` is at or after `start_at` is
`new`. The administrator writes the row when the new routing goes live:

```sql
INSERT INTO mail_state_start(id, start_at) VALUES (1, '2026-12-20T00:00:00.000Z');
```

For [issue 484](https://github.com/risu729/fumi/issues/484), the owner chose
on 2026-12-21 at 14:26 UTC to leave historical ignored mail without a state.
Keep it outside To do and Done. Search for `outcome:ignored is:unmarked` to
distinguish it from ignored mail that routing has marked done. This decision
requires no backfill and leaves [automatic closure](#routing-closes-mail)
unchanged.

### Production rollout

Step (c) of ADR 0017 item 20 went live on 2026-12-12 (agents, under the owner's
approval of the rules page at 03:38 UTC and later rows):

- 14:07–14:11 UTC: rule set 38, the rules page's order (sender rules, then the
  urgent subject rules, then the `leave` rules by sender or recipient). The
  rules page's `anthropic-usage` rule is not added, because no real mail gave
  its subject. The five rules for Kogane's login notices stay until Kogane's
  owner is checked.
- 14:12 UTC: classifier policy 2, the rules page's common rules,
  `allowModelIgnore` off until the evaluation the rules page puts before the
  classifier closes mail. 14:18 UTC: policy 3 adds nine sender notes matched by
  `authDomain`. MonotaRO has none, as it sends from a domain other senders
  share.
- 15:1x UTC: the evaluation. The live prompt classified the 92 mails since
  2026-11-28 that matched a note: 47 `ignore` answers with a note's code, 44
  within the note (all 36 SBI login notices split by channel as the note says).
  The other three were two UNSW Students newsletters and one Findy Student
  monthly report, which triage had archived without telling anyone. The owner
  chose (15:32 UTC) to name both in their notes and turn the switch on: policy 4
  (15:34 UTC) adds the codes `student_newsletter` (UNSW) and `monthly_report`
  (Findy Student) with `allowModelIgnore` on.
- 14:16:08.898 UTC: the start time, set with the statement above and
  `strftime('now')`, after the rules were live, so routing closes what it should
  from the first `new` mail.
- 14:19 UTC (step (d)): the newest live copy of each of the 10 threads then in
  Gmail INBOX was marked `kept` (actor `claude-step-d`, note "Gmail INBOX at
  step (d)"), found with `rfc822msgid:`. Gmail was not changed.
- 21:41–21:42 UTC: after Kogane's owner was checked, four of the five
  login-notice rules were removed and `kogane-sbisec-login` became `unresolved`
  ([Kogane login notices](plugins.md#kogane-implementation-and-adoption-status)).
- 2026-12-18 07:37 UTC (rule set 71, the owner's choice): the `leave` rule
  `other-recipient` ("Not addressed to takuk.me") reads the envelope recipient
  (`recipient`) instead of the To header. Mail whose To header was empty (GitHub
  notices) or named only another address (mail forwarded from other accounts,
  such as a university mailbox, other Google accounts and public business
  addresses) went `leave` before; it now goes to the classifier like other mail.
  Every Email Routing receipt since 2026-12-05 has an envelope recipient on the
  owner's domain, so the rule now matches only mail Gmail relayed back
  (`recipient` empty), judged by its To header as before: 32 of the 899 live
  mails since 2026-12-05, against 67 under the old rule. The rule language has
  no `?:`, so the two cases are written with `&&` and `||`. Rule sets 69 and 70
  were intermediate (70 used the envelope recipient only when To was empty; the
  rule decided no mail while it was live).

## Changing it

`set_mail_state` needs `mail:read` and `mail:state`, for mail and SMS
alike. Deploy before adding
`mail:state` to `MAIL_GRANTS`
([agent mail](agent-mail.md#authentication-and-sender-policy)).

Production: on 2026-12-12 at 09:53 UTC an agent added `mail:state` to the
owner's grant, keeping its other scopes and sender domains (owner, decision card
at 09:52 UTC). The secret is write-only, so it was rebuilt from `get_profile`;
only the owner's principal can pass the Access policy of `fumi.takuk.me`, so the
grant holds no other principal. The Portal server was synced at 09:54 UTC so
`set_mail_state` is listed. The web page's buttons appear once mail has a state,
that is after the start time is set.

```json
{
  "ids": ["mail_866a22c0-…", "sms_3f1c…"],
  "state": "done",
  "expected_state": "new",
  "actor": "grok-inbox",
  "note": "handoff to desk; nothing for the owner"
}
```

- Up to 50 IDs. `state` is `kept`, `done` or `new`. `new` takes a decision back:
  the item's row is deleted, so it reads `new` again, and routing never closes
  it afterwards. A decided item received before the start time (any item while
  no start time is set) returns `before_start` and is not changed: it would have
  no state. `new` on an item nobody decided changes nothing (ADR 0017 amendment
  of 2026-12-18).
- `actor` matches `^[a-z][a-z0-9_-]{0,63}$`. `web` and `model` are reserved and
  refused as `reserved_actor`; the colon keeps `rule:<id>` and
  `owner:<pluginId>` for routing.
- `note` is plain text of 1 to 500 characters with no control or direction
  characters (line breaks and tabs are allowed), optional for every state; a
  note given with `new` is kept only in the history.
- Each ID changes only that original. Imported mail is refused as
  `not_live_mail`; a `sent_` ID is `invalid_id`.
- With `expected_state`, an ID whose state differs returns `state_mismatch` and
  is not changed. `new` matches an ID nobody has decided yet, also before the
  start time is set. Without `expected_state`, the write still applies only
  while the item holds the row just read, so a concurrent decision returns
  `state_mismatch` instead of being overwritten.
- Setting the state an ID already has changes nothing, whatever the note
  (`changed: false`), so the actor that decided it stays recorded. To change a
  `kept` note, set `done` and then `kept`.

Each ID gets its own result, so one bad ID does not stop the others:

```json
{
  "results": [
    { "id": "mail_866a22c0-…", "state": "done", "changed": true },
    { "id": "sms_3f1c…", "state": "kept", "changed": false, "error": "state_mismatch" }
  ]
}
```

## Routing closes mail

Routing writes `done` itself in these cases (ADR 0017 item 7, ADR 0021 decision
5):

| Decision | Actor |
| --- | --- |
| A rule with outcome `ignore` matched | `rule:<rule id>` |
| An owner answered `handled`: at ingress, in the routing pass, or by a later receipt or lookup that a pass finds while the job is still due | `owner:<pluginId>` |
| The mail is about to notify and an owner answered `handled` for another [copy of the message](routing-dispatch.md#copies-of-one-message) | `owner:<pluginId>` |
| The classifier answered `ignore` with a reason that a matched `authDomain` sender note allows, with `allowModelIgnore` on | `model` (note `sender note <id>`) |
| The classifier answered the reason `spam` for mail, with `allowSpamIgnore` on ([ADR 0021](adr/0021-flag-and-close-spam.md) decision 5) | `model` (note `spam`) |

A classifier `ignore` closes the mail only once the policy's
[second model](routing-policy.md#second-model-before-closing), when it has one,
decides `ignore` too.

The row is written in the same D1 batch as the routing job, only when that job
update held its lease, and only while the item is `new` and nobody ever decided
it (no stored decision and no history, so a decision taken back to `new` stays
so), and `received_at` at or after the start time. So it never overrides an
agent's or the owner's mark, and nothing is written while the start time is
unset. The principal is `fumi:routing`, the note is empty except for the
classifier's sender note or `spam`, and `mail_state_changes` gets the matching
row. A `leave` rule, a notification, any other classifier answer, the cutoff, an
`ignore` fallback and dead jobs write nothing, so the mail stays `new`; after an
[owner failure](routing-dispatch.md#owner-failures) the rules decide as usual.
Rules run only while notifications are on, so without them an `ignore` rule
closes nothing either. A `handled` answer that arrives after the job has already
ended (for example after the owner's 15 minutes passed and the mail was
notified) closes nothing; an agent or the owner closes such mail.

## Reading it

`read_email` and `batch_read_email` (formats `full` and `metadata`) return
`mail_state` for a `mail_` ID, and `read_sms` for an SMS; `sent_` records keep
their own `state` (the send state) and return `mail_state: null`. A failed state
lookup also gives `null` rather than failing the read:

```json
{
  "value": "kept",
  "at": "2026-12-12T00:31:05.000Z",
  "actor": "grok-inbox",
  "note": "owner must reply",
  "changes": [
    { "at": "2026-12-12T00:31:05.000Z", "from": null, "to": "kept", "actor": "grok-inbox", "note": "owner must reply" }
  ],
  "copies": [{ "id": "mail_9c1e…", "value": "done" }],
  "copies_truncated": false
}
```

`changes` holds the last 10, newest first. `mail_state` is `null` for imported
mail and for unmarked items when there is no start time or they arrived before
it. For mail, `copies` lists up to 10 other live originals of the same message
that [copy grouping](copy-grouping.md) links with this one, each with its own
value (`null` when it has none); `read_sms` has no `copies`.

## Searching by state

`search_emails`, `search_email_ids` and the `filters` of `search_mail_content`
take:

| Operator | Selects |
| --- | --- |
| `is:new` | live mail received since the start time that nobody has decided |
| `is:kept` | live mail marked `kept` |
| `is:todo` | `is:new` or `is:kept`: what is still to do |
| `is:done` | live mail marked `done`, unless another live copy of it is still to do |
| `is:unmarked` | live mail with no decision that predates the start time or has no configured start time |
| `rfc822msgid:<id>` | mail whose extracted `Message-ID` header is `<id>`, with or without angle brackets, and the send that the provider gave it |
| `is:spam` | live mail whose routing decision marked it as spam ([ADR 0021](adr/0021-flag-and-close-spam.md) decision 4; `routing_outcome.spam`) |
| `-is:spam` | every other mail, imported and sent mail included |
| `outcome:<result>` | live mail whose routing result is `notified`, `left`, `ignored`, `owner`, `unknown`, `pending` or `failed`: `routing_outcome.result` of `read_email` and the list's outcome line |
| `outcome:none` | live mail with no routing result for its current bytes |
| `-outcome:<result>` | live mail excluding the listed results. `-outcome:notified` includes mail with no result and mail an owner handled |

Choose several states or results with commas inside one operator.
`is:new,done` matches either New or Done. `outcome:left,ignored` matches either
result and `-outcome:left,ignored` excludes both. The values can be in any
order or case. Use each value once. Keep `is:todo` (equivalent to
`is:new,kept`) and `is:spam` as separate operators. Separate operators must
all match. A search changes no records.

In `search_mail_content` these operators select SMS as they select live mail,
except `rfc822msgid:`. The other two searches return mail only. Only `-is:spam`
and `rfc822msgid:` among these operators can select a `sent_` record. State and
outcome operators match live mail only, and SMS there. Imported mail stays
outside even `is:unmarked` and `outcome:none`. With copies collapsed, each
original is matched first and then grouped, so a message is listed by `is:todo`
while any live copy is to do, and the copy returned is a to-do one. `in:inbox`
keeps its meaning (every live mail and Gmail `INBOX` mail); it is not the to-do
list. Before the start time is set, `is:new` matches nothing and `is:todo`
matches only `kept` mail. `rfc822msgid:` reads the header from the MIME
extraction, so mail whose extraction is pending or blocked is not found yet.

`outcome:` selects by the result the outcome line shows (`mailOutcome`), which
the [list table](archive-catalog.md#the-list-table) stores: a delivered
notification, then an owner that handled the mail, then the job's outcome, then
its state. Its value takes any case. The owner asked for it on 2026-12-12 at
04:53 UTC, with the state and, later, spam. `outcome:none` covers mail with no
routing job for its bytes or a record with no result. `outcome:unknown` means a
recorded undecided result. Negation keeps mail with no result unless `none` is
one of the exclusions. The owner chose on 2026-12-18 at 15:30 UTC that "Not
notified" means every mail fumi did not notify, not only the `left` result, when
the list and the search become one screen; `-outcome:notified` writes it
([web client conditions](web-client.md#conditions)).

A search with `is:`, `outcome:` or `-outcome:` walks only live captures (since
the start time for `is:new`); one with `rfc822msgid:` or `is:kept` reads its few
matches through their own indexes instead of walking the page order.

`search_sms` takes `state` (`new`, `kept`, `todo` or `done`) with the same
meaning. `get_mail_health` reports [`sections.mail_state`](archive-health.md):
new, new for over a day, kept, and kept for over seven days.

## The web client

The [web client](web-client.md) reads and changes the same state:

- **To do** (`/`) is the home screen since 2026-12-24
  ([ADR 0030](adr/0030-redesign-the-web-client.md),
  [web client: To do](web-client.md#to-do)): the codes and links that still
  work, then the `kept` mail and SMS with their notes, then the `new` ones.
  Before the start time it lists only `kept` items.
- **As a list.** `/mail?q=is:todo` lists both together, newest first, with the
  `is:todo` condition of the search tools (`listFilterSql` gives `listItems`
  the clause). The State line's "To do" writes it. It goes with
  Handling and the kind on the list, and with any other filter in a mail search.
- **Row marks.** A `new` or `kept` row's sender is bold, and a `new` row's
  subject (an SMS's text) is in full ink, as an unread mail in a mail app
  (owner, 2026-12-12 17:30 UTC: "new in bold, like Gmail"); `done` and stateless
  rows are of normal weight, and a `done` row is a level lower. A `kept` row
  shows `bookmark` and a `done` row `check` before its time, except under a
  heading of To do that says so, and a `kept` row its note on a third line in a
  calm blue ([ADR 0030](adr/0030-redesign-the-web-client.md): not red, and not
  in the colour of the lines above it). A screen reader hears "to do", "kept" or
  "done" in the row's link.
- **Swipe.** With `mail:state`, a finger swipes a row of the list or of the
  search (owner, 2026-12-12 17:30 UTC): to the left sets `done`, or `new` on a
  `done` row (only one received at or after the start time, as on the page); to
  the right sets `kept`, with no note. A `kept` row has no right swipe, an
  earlier `done` row no left one, and stateless rows none. Past 30% of the row's
  width (at most 120 px) on release the row sets the state, with the row's state
  as `expected_state` and the actor `web`; short of it the row slides back. The
  side under the row says what it sets (Done, Keep or To do). Only touch swipes:
  a mouse and a pen use the page's buttons, or choose rows as below, and the
  keyboard has [keys](web-client.md#keyboard-shortcuts) for Done and Keep. The
  row shows the new state at once and the list reads again; a refused change
  puts the row back and says why at the foot of the screen, where a change that
  was made offers Undo for 6 s; an Undo writes the note the row had again, of
  what is owed on a `kept` one or what an agent wrote on a `done` one. Beside an
  open mail, the mail and its row show each other's changes. The list and the
  search carry `stateChange` (`{ start }`, null without `mail:state`) for this.
- **Several at once.** Rows can be [chosen](web-client.md#choosing-several) and
  set to `done` or `kept` together, in requests of at most 50 items
  (`MAIL_STATE_LIMITS.ids`), each with the state its row showed as
  `expected_state`. Each item is set on its own and has its own answer, so one
  that was decided meanwhile, or could not be written, does not stop the rest,
  and Undo takes back those that changed.
- **One after another.** Two changes of one mail made quickly (Done, then Keep)
  are written in that order.
- **Page.** A mail or SMS page with a state that somebody decided shows a
  "Status" region under its header: the `kept` note, the value ("To do" for
  `new`), who decided it and when, and the earlier changes behind "History".
  With `mail:state` its
  [bar](web-client.md#the-bar-of-an-opened-mail) has buttons for the other
  states, one tap each: **Done**, **Keep** (no note: owner, 2026-12-12 17:30
  UTC) and **Back to To do** (`new`, only for an item received at or after the
  start time: `canReopen`). Done opens the next one still to do in the list, and
  each change offers Undo for 6 s, which writes the note again too. Each button
  sends the state the page showed as `expected_state`, so a decision made
  meanwhile by an agent is not overwritten: the page reads again and says
  "Someone changed it meanwhile; this is the latest.", or, where Undo was tapped
  on another screen, "Someone changed it meanwhile. Open the mail to see its
  state." For 0.8 s after a change the buttons that took its place do nothing,
  so a double tap is one change. The buttons are 48 px tall on a phone. The
  actor is `web`, which agents cannot claim. Imported mail and stateless items
  show no region and no buttons.
- **State filter.** The [State line](web-client.md#conditions) has To do, Kept
  and Done on every view, written as the
  [`is:` operators](#searching-by-state); any typed state shows there
  (`is:unmarked` as "Unmarked"), and `is:TODO` reads as `is:todo`, as the search
  reads it. A second `is:` state stays in the box as typed, as other repeated
  operators do.
- **Copies.** Each original keeps its own state, as `set_mail_state` changes one
  original: a message that reached two fumi addresses is two rows of "To do",
  and Done on one leaves the other. The page does not list the copies' states
  yet; `read_email` does (`copies`).
- **Known limit.** Back on a list after Done, the newest 50 rows are read again,
  but rows the screen had loaded further down keep the mark they had until the
  list is opened again.

The page's buttons and the rows go through `setState` and `setStates` of the web
mail object (`src/web/web-mail.ts`), which check the same scopes and values as
`set_mail_state` and map its errors to `changed`, `mismatch`, `invalid`,
`not_allowed` and `not_found`. Until `mail:state` is in the owner's grant, the
page shows the state without buttons.
