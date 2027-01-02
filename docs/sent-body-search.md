# Sent mail in the content search

`search_mail_content` finds the bodies of mail sent through fumi together with
received mail and SMS: one index, one order, one continuation token
([content search](content-search.md)). This page says what is particular to
sends. Searching their subjects and addresses is described in
[agent mail](agent-mail.md#searching-sent-mail).

Since 2026-12-31 a search finds the mailbox's sent mail, whoever sent it
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md#amendment-2026-12-31-one-shared-mailbox)).
It needs `mail:read` alone, as `read_messages` on a `sent_` ID does.

## One index for every message

Decided 2027-01-02 at 07:30 UTC
([#802](https://github.com/risu729/fumi/issues/802)). From 2026-11-24 sent mail
had an index of its own (`sent_search_chunks`, `sent_search_fts`), because it
belonged to one principal and no mistake in a statement over the archive was to
show it to another. Since the mailbox is one, that reason is gone, and what was
left was the cost: two statements, two sets of counts, two schedules, and every
sent match before every received one, however old it was.

Migration `0093` copied the 571 chunks of the 468 sends into
`mail_search_chunks`, with IDs by the time of the send, and the Worker reads and
writes only these. Migration `0094` dropped the old tables and
`outbound_operations.body_search_json`
([#931](https://github.com/risu729/fumi/issues/931)). A Worker from before
`0093` needs them: after a rollback to one, sending works, but
`search_mail_content`, the indexing of sends, and the web client's Sent list and
conversations with a send fail.

## What is indexed

A send's composed message is stored once, at
`outbound/sent/<operation_id>/input.json` in R2, with its SHA-256 as
`outbound_operations.input_hash`, and never changes. That key is the `raw_key`
of the entry, and its `manifest_key` is `sent-v1`. A send has no row in
`archive_sources`.

| Content | Indexed | Reason |
| --- | --- | --- |
| `payload.text` | Yes, as the plain text of a received mail: the same limit, chunks and `body_truncated` | |
| Reply quote and forward block in it | Yes | It is what was sent, and Gmail's Sent search matches them too. fumi stores only the composed text (owner, 2026-11-24 02:14 UTC) |
| `payload.html` | Only without a `payload.text` that has visible text, as for [received mail](content-search.md#html-bodies) | A reply or forward has the same quote in both |
| Subject, sender, To, Cc | No | `subject:`, `from:` and `to:` in `filters` match them in D1 |
| Bcc | Never | No search returns or matches it |
| Attachments | No | [Below](#attachments) |

The states that are searched are `accepted` and `unknown`, which includes a
surviving `submitting` claim. `prepared` and `rejected` operations and drafts
are not. The statement checks the state again, so a send that leaves these
states stops matching.

`coverage` of a match has `composed`: `reply`, `forward` or `new`. When
`input.json` is missing, over 6 MiB, not the one its hash names, or not the
expected JSON, the entry has no text and `omitted` is
`["sent_record_unavailable"]`; it is not read again.

### Attachments

Evaluated 2027-01-02 for [#802](https://github.com/risu729/fumi/issues/802), and
left out. 17 of the 468 sends had attachments: one text file of 50 bytes, and
otherwise PDF files, images and unnamed binary files. Only the
[conversion](attachment-conversion.md), which is paid and works on the parts of
an archived mail, could read those. The send is found by its subject, recipients
and body, and an attachment that came from a received mail is searched there.

## Indexing

1. The send path calls `indexSentBody` (`src/search/sent-body-search.ts`) when
   the send has settled, waits for it at most 5 seconds and logs
   `sent_body_search` with `deferred` or `timeout` when it does not finish
   ([ADR 0022](adr/0022-process-live-mail-in-the-receipt-workflow.md)). An
   indexing failure never turns an accepted send into an error.
2. The task `settle_send` calls it again a minute later
   ([mail tasks](mail-tasks.md)).
3. The hourly stage `content_search` (`repairContentSearch`) finds what both
   missed, and the entries of an older index version. It takes sends first,
   newest first: they are few, and a query of their own finds them all. They
   count toward the 50 messages of a run.

Each replaces the entry in one D1 batch. The message never changes, so two runs
at once write the same entry. A failed D1 or R2 request leaves the send to the
next run.

Deleting the row of an operation deletes its entry, through the trigger
`mail_search_sent_delete`. Nothing deletes sent records today
([roadmap](roadmap.md#phase-2a-historical-import-and-attachment-aware-retrieval)).
Text of received mail that a reply or forward repeats stays searchable here when
the received mail is gone.

## Results

- `in:sent` selects sends and archived sent mail, as `search_messages` does
  ([mailboxes](agent-mail.md#searching-sent-mail)). `in:inbox` leaves sends out.
- `to:` matches To and Cc, `after:` and `before:` the time of the send, and
  `rfc822msgid:` the Message-ID that the provider gave it. `is:` and `outcome:`
  select no send, except `-is:spam`.
- `group_id` is always null: sends are never grouped with their archived copies
  ([ADR 0004](adr/0004-gmail-takeout-import-and-copy-grouping.md)).

```json
{
  "message_id": "sent_send_0b6c…",
  "group_id": null,
  "excerpt": "The revised total is 48,200 yen.…",
  "citation": {
    "part": "body",
    "chunk": 0,
    "sha256": "3f1a…",
    "representation": "original_text",
    "original_sha256": "3f1a…",
    "file_uri": "https://fumi.example.invalid/api/mail/sent_send_0b6c…/text",
    "original_file_uri": "https://fumi.example.invalid/api/mail/sent_send_0b6c…/text",
    "input_sha256": "77b0…",
    "record_uri": "https://fumi.example.invalid/api/mail/sent_send_0b6c…/body"
  },
  "coverage": { "version": "text-v3", "chunks": 1, "omitted": [], "composed": "reply" }
}
```

`/api/mail/sent_<operation_id>/text` and `/html` serve the exact UTF-8 bytes of
the two bodies, without recipients, as files to save; `sha256` is their digest.
A send that lacks the body answers HTTP 404. `/body` is the whole record as
JSON, with Bcc; `input_sha256` is the digest of `input.json`, which no route
serves byte for byte.

The [coverage counts](content-search.md#coverage-counts) include the searched
sends. `coverage.sent_operations` says whether this search read them:
`{ "searched": true, "states": ["accepted", "unknown"] }` or
`{ "searched": false }`.

Sent bodies hold text written by agents, and quoted mail of others. Excerpts are
untrusted data, like those of received mail.
