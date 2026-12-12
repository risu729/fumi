# Mail state

Each live mail and SMS says whether anything is still owed on it: `new` (nobody has
decided), `kept` (something is still owed, with a note) or `done`
([ADR 0017](adr/0017-track-what-is-still-owed-on-each-mail.md)). It replaces Gmail's
INBOX label as the Grok inbox bot's to-do list.

## Status

| Part | State |
| --- | --- |
| D1 tables `mail_states`, `mail_state_changes`, `mail_state_start` (migration 0041) | implemented |
| `set_mail_state` and scope `mail:state` | implemented |
| `mail_state` in `read_email`, `batch_read_email` (`full`, `metadata`) and `read_sms` | implemented |
| `is:new`, `is:kept`, `is:todo`, `is:done`, `rfc822msgid:`, `search_sms` state filter, health counts, other copies' states | [done](#searching-by-state) |
| Web client "To do", Done, Keep and Reopen | not yet |
| Routing writes `done` (rule or classifier `ignore`, owner `handled`) | not yet: after the routing configuration moves to D1 |
| State start time set in production | not yet: set when the new routing goes live (ADR 0017 item 18) |

## Storage

Only decisions are stored. `mail_states` has one row per item that someone marked, keyed
by the item's R2 key (`archive_sources.raw_key` of a live original, or
`sms_messages.raw_key`), with `kind` (`mail` or `sms`), `state` (`kept` or `done`), the
item's `received_at`, `changed_at` (milliseconds), the self-reported `actor`, the
verified `principal` ID and `note` (required for `kept`). `mail_state_changes` keeps
every change (`from_state` is null for an item with no earlier decision).

`mail_state_start` holds at most one row, `start_at`. Without it no item is `new`: an
unmarked item has no state, and `mail_state` is `null`. With it, an unmarked live mail
or SMS whose `received_at` is at or after `start_at` is `new`. The administrator writes
the row when the new routing goes live:

```sql
INSERT INTO mail_state_start(id, start_at) VALUES (1, '2026-12-20T00:00:00.000Z');
```

## Changing it

`set_mail_state` needs `mail:read` and `mail:state`; an `sms_` ID also needs `sms:read`,
checked per ID (mail scopes grant no SMS). Deploy before adding `mail:state` to
`MAIL_GRANTS` ([agent mail](agent-mail.md#authentication-and-sender-policy)).

```json
{
  "ids": ["mail_866a22c0-…", "sms_3f1c…"],
  "state": "done",
  "expected_state": "new",
  "actor": "grok-inbox",
  "note": "handoff to desk; nothing for the owner"
}
```

- Up to 50 IDs. `state` is `kept` or `done`; `new` cannot be set.
- `actor` matches `^[a-z][a-z0-9_-]{0,63}$`. `web` and `model` are reserved and refused
  as `reserved_actor`; the colon keeps `rule:<id>` and `owner:<pluginId>` for routing.
- `note` is plain text of 1 to 500 characters with no control or direction characters
  (line breaks and tabs are allowed), required for `kept` (`note_required`).
- Each ID changes only that original. Imported mail is refused as `not_live_mail`; a
  `sent_` ID is `invalid_id`.
- With `expected_state`, an ID whose state differs returns `state_mismatch` and is not
  changed. `new` matches an ID nobody has decided yet, also before the start time is
  set. Without `expected_state`, the write still applies only while the item holds the
  row just read, so a concurrent decision returns `state_mismatch` instead of being
  overwritten.
- Setting the state an ID already has changes nothing, whatever the note
  (`changed: false`), so the actor that decided it stays recorded. To change a `kept`
  note, set `done` and then `kept`.

Each ID gets its own result, so one bad ID does not stop the others:

```json
{
  "results": [
    { "id": "mail_866a22c0-…", "state": "done", "changed": true },
    { "id": "sms_3f1c…", "state": "kept", "changed": false, "error": "state_mismatch" }
  ]
}
```

## Reading it

`read_email` and `batch_read_email` (formats `full` and `metadata`) return
`mail_state` for a `mail_` ID, and `read_sms` for an SMS; `sent_` records keep their own
`state` (the send state) and return `mail_state: null`. A failed state lookup also gives
`null` rather than failing the read:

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

`changes` holds the last 10, newest first. `mail_state` is `null` for imported mail and
for unmarked items when there is no start time or they arrived before it. For mail,
`copies` lists up to 10 other live originals of the same message that
[copy grouping](copy-grouping.md) links with this one, each with its own value (`null`
when it has none); `read_sms` has no `copies`.

## Searching by state

`search_emails`, `search_email_ids`, `search_mail_content` and the filters of
`search_mail_semantic` take:

| Operator | Selects |
| --- | --- |
| `is:new` | live mail received since the start time that nobody has decided |
| `is:kept` | live mail marked `kept` |
| `is:todo` | `is:new` or `is:kept`: what is still to do |
| `is:done` | live mail marked `done`, unless another live copy of it is still to do |
| `rfc822msgid:<id>` | mail whose extracted `Message-ID` header is `<id>`, with or without angle brackets |

They select archived mail only, never `sent_` records. `is:` matches live mail only;
imported mail has no state. With copies collapsed, each original is matched first and
then grouped, so a message is listed by `is:todo` while any live copy is to do, and the
copy returned is a to-do one. `in:inbox` keeps its meaning (every live mail and Gmail
`INBOX` mail); it is not the to-do list. Before the start time is set, `is:new` matches
nothing and `is:todo` matches only `kept` mail. `rfc822msgid:` reads the header from the
MIME extraction, so mail whose extraction is pending or blocked is not found yet.

A search with `is:` walks only live captures (since the start time for `is:new`); one
with `rfc822msgid:` or `is:kept` reads its few matches through their own indexes instead
of walking the page order.

`search_sms` takes `state` (`new`, `kept`, `todo` or `done`) with the same meaning.
`get_mail_health` reports
[`sections.mail_state`](archive-health.md): new, new for over a day, kept, and kept for
over seven days.
