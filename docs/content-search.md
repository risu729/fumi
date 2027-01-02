# Content search

Status: the bounded lexical baseline was verified in production on 2026-11-12,
including authenticated source downloads and citation SHA-256 comparisons.
Private acceptance evidence is retained outside this repository. New
environments require the additive `0007_content_search.sql` migration and a
reviewed Worker deployment. No embedding service, model call or new Cloudflare
resource is required. An optional
[attachment conversion](attachment-conversion.md) pipeline now adds completed
managed document/OCR text and verified local ZIP text. Its separate private
activation can use paid services; the lexical baseline remains local.

`search_mail_content` requires `mail:read` and returns matching chunks with the
Fumi message ID, an untrusted excerpt and an authenticated source citation. The
citation identifies the MIME body or attachment, its SHA-256 and chunk ordinal.
The original MIME and versioned derivatives remain authoritative. Body citations
download the decoded UTF-8 plain text through `/api/mail/<id>/text`, or the HTML
through `/api/mail/<id>/html` ([HTML bodies](#html-bodies)); attachment
citations download the exact decoded bytes. Each digest hashes the download
bytes. Use `read_messages` to inspect the message metadata and any omitted
representations.

Search, indexing and repair use only a current extraction, the definition in
[agent mail](agent-mail.md#tools-and-bounded-results) and `get_mail_health`:
status `complete`, original `present` in the catalog, and the extraction's
original SHA-256 equal to the catalog's. Chunks indexed before the original went
missing or changed stay in D1 but are not returned, and repair does not index
such an extraction. A retry that blocks the extraction removes its chunks
through the existing trigger.

The `query` is a literal, case-insensitive phrase of 3–200 UTF-16 code units,
with at least three Unicode characters. Japanese phrases and exact numeric
strings work without whitespace segmentation. Quotes and FTS operators are
treated as data. The optional `filters` argument uses the existing `from:`,
`to:`, `subject:`, `after:`, `before:` and `has:attachment` metadata syntax,
with the same limit of 1,000 characters and 33 operators
([agent mail](agent-mail.md)). Shorter phrases fail explicitly instead of
silently producing empty results. This is lexical retrieval, not semantic or
hybrid retrieval; AI Search and Vectorize evaluation remains open.

## One index

Every kind of message is searched through the same tables, statement, order and
token: received mail, imported mail,
[mail sent through fumi](sent-body-search.md) (`sent_` IDs) and [SMS](#sms)
(`sms_` IDs). An entry is a row of `mail_search_documents` and its rows of
`mail_search_chunks`, under the key of what it was read from. A new kind of
message, or a new direction, gets entries here, not an index of its own: sent
mail had one until 2027-01-02, and with it a second order, second counts and a
second schedule ([#802](https://github.com/risu729/fumi/issues/802)). `filters`
accept `in:sent` and `in:inbox` as in `search_messages`.

## HTML bodies

A message without plain text, or with a blank one, is searched by the text that
a reader sees of its HTML, as `htmlToText` of `src/extraction/html-text.ts`
gives it for previews and routing
([#802](https://github.com/risu729/fumi/issues/802)). On 2027-01-02 that was
10,484 of 55,700 mails in production, which no search for a phrase had found
before.

- The chunks are of the part `body`, with the representation `html_to_text`. The
  text is not stored apart from them: the citation's hash and link are of the
  HTML itself, as it was in the mail.
- `/api/mail/<id>/html` serves that HTML as a file to save, never as a page.
- A mail whose plain text has any visible character is searched by that text
  alone, also when the text only says to read the HTML.
- An HTML body without text, such as one image, is indexed with no chunk and
  `html_body_without_text` in its coverage.

## Order

Results come newest message first, whatever its kind, and the last chunk of
a message before its first. That is the order of `search_messages`.

The index returns matches by descending chunk ID and stops at a full page, so
the ID holds the time: the second of `received_at`, or for a send of its
`created_at`, times 1,024, plus a number within that second. A message without a
time, or from before 1970-01-13, comes last. `insertChunk` in
`src/search/search-text.ts` gives the ID to received and sent mail, and the
trigger of migration `0092` to SMS. When a second already has 1,024 chunks, an
index pass defers the next mail of that second, and an SMS of it is stored but
not searched; the most in production was 31.

Until 2027-01-02 IDs counted up from 1, so results followed the time of
indexing. Filling in the HTML bodies that way would have put 10,484 mails of
2020 to 2026 before every newer mail.

The wider IDs make the full-text index larger: 1.6 times with synthetic text
(8,000 messages, 12 MB of text, SQLite 3).

## SMS

The archive index also holds the text of every SMS from the owner's phone
([SMS](sms.md), [#788](https://github.com/risu729/fumi/issues/788)). A match has
the `sms_` ID that `read_messages` takes. An SMS has no authenticated download,
so its citation names the part, the chunk, the representation `original_text`
and `raw_sha256`, the SHA-256 of the stored webhook body that `read_messages`
returns too.

- An SMS has no MIME extraction. Triggers on `sms_messages` (migration `0090`)
  write its chunks and its `mail_search_documents` row, with the manifest key
  `sms-v1`, in the transaction that stores it, and delete them with it. So no
  SMS waits for an index pass, and a `duplicate` or `malformed` delivery, which
  has no `sms_messages` row, never gets an entry. The chunks follow the limits
  below, in characters, up to the first NUL character if the text has one.
- `after:`, `before:`, `is:`, `outcome:` and `-outcome:` match SMS as they match
  live mail. `from:` is the sender, `to:` the owner's line and the recipient
  that the phone reported. `channel:sms` leaves mail out and `channel:mail` SMS.
  `subject:`, `rfc822msgid:`, `has:` and `in:` match none; `-is:spam` keeps
  every SMS that is not spam.
- The coverage counts below count mail only: every stored SMS is indexed.
  `coverage.sms_searched` says whether the search covered SMS.
- The word search of the web client leaves SMS out, as it leaves out sent mail.
- This is the only search over the text of SMS, in any letter case and from 3
  characters on. Until 2027-01-02 `search_sms` also had a `text` filter that
  read `sms_messages` itself ([the tools](agent-mail.md#which-tools-there-are)).
  A phrase that is common in mail costs more here, also with `channel:sms`: on
  that day in production, `https` read 85,902 rows in 2.9 s through the index
  and 50 rows in 0.2 ms from `sms_messages`, which held 50 SMS.

## Coverage and resource bounds

Each successful MIME Workflow attempts a separate, retryable lexical index step
for its own source after MIME completion and immediate routing. It uses the same
bounded reads, digests and projection transaction, additionally fenced to the
current processing instance and present original. Replays reuse a ready
projection. Index failures retain MIME success and a projection retry, and a
[task](mail-tasks.md#a-stage-of-a-mail) tries again; they do not emit another
lifecycle event or invoke paid conversion calls. The step skips its Workflow
retries when R2 answers for a selected object but the object is missing, over
its read bound, not its recorded SHA-256 or not UTF-8 text (the body text or a
converted attachment text; a `text/plain` attachment that is not UTF-8 is only
omitted), because reading the same object again gives the same answer. D1 and R2
request failures still use the step retries.

The repair in the hourly sweep indexes at most 50 messages per invocation,
[sends](sent-body-search.md#indexing) first, and goes on in tasks while there
are more. Between full passes at the
[scan cadence](processing-workflows.md#scheduled-scan-cadence) it reads only
projection retries that are due and messages whose projection a trigger removed
(`mail_search_pending`). It selects present Email Routing sources before
historical Gmail sources, each newest first. Entries of an older version come
after every message that no search finds yet, and get half of what a run has
left when there are retries too. Retry delays still apply within both groups.
Each invocation reports `indexed`, the messages whose projection it published,
and `deferred`, the messages it left for a later pass, in the `content_search`
log and the archive repair `content_search` stage. A failed read waits for its
retry delay. An extraction or conversion change during the invocation publishes
nothing, and the next invocation selects the message again, without a delay,
while its extraction stays complete. It processes messages and attachments
sequentially. It indexes at most the first 100,000 UTF-16 code units of the
body's text and the first 16,000 of up to eight UTF-8 `text/plain` attachments,
each at most 64 KiB. Chunks start every 3,300 units and contain 3,500, so a
200-unit overlap lets supported phrases cross chunk boundaries. No limit, chunk
boundary or excerpt edge splits a surrogate pair: an end inside a pair moves one
unit earlier to leave it out, and a start inside a pair moves one unit earlier
to include it. A chunk can therefore hold 3,501 units, and an overlap 199 to
201, which still holds any 200-unit phrase. Citations name the chunk ordinal,
not offsets, so they still point to the chunk that holds the text. One source
can produce multiple hits. Results are ordered [by time](#order), not by
relevance, with at most 50 chunks per page.

`INDEX_VERSION` in `src/search/search-text.ts` names what an entry holds, and
each entry records its own. A new version makes the next hourly run a full pass
that rebuilds the entries of older ones, which stay searched until then. One
that cannot be rebuilt is tried again with the next full passes.

The full-text index row ID is the chunk ID, so the search orders and bounds
pages on it and FTS5 returns matches already in that order. A page stops after
the matches that fill it plus one more, instead of sorting every match of the
phrase first: in workerd's D1 a first page over 2,000 matching chunks read about
100 rows this way and 12,000 when every match was sorted. Synthetic tests check
that the local query plan has no temporary sort and bound that row count;
production D1 work was not measured. Metadata filters are checked per match
during that walk, so a filter that rejects most matches still walks them until a
page fills, and one that rejects them all walks every match of the phrase below
the cursor.

Completed searchable conversion derivatives add at most four attachments and
64,000 UTF-16 code units per message; a derivative cut one unit short to keep a
pair whole still uses the rest of that budget. Derived citations expose both
derivative and original hashes/URLs, with the representation explicitly labeled.
Decrypted PDF binaries, ZIP extraction manifests and non-UTF-8 text are not
silently treated as text. Unsupported, pending or blocked
conversion is excluded. Per-message coverage lists conversion state and omitted
or truncated content. Aggregate coverage reports indexed versus extracted
messages; pending/blocked MIME extraction, and an extraction whose original is
missing or changed, is excluded from this denominator. A zero-hit search is not
proof that a phrase is absent from every original or attachment. Metadata search
and authenticated downloads remain available independently of content indexing.

Every derivative is read within a byte bound and checked against its recorded
SHA-256. Missing or changed bytes defer the whole projection; partial chunks are
never published. A fixed retry delay allows other mail to proceed. No message
content, paths or exception details are emitted in scheduled logs.

### Coverage counts

`extracted_messages` and `indexed_messages` are stored, not counted
([#770](https://github.com/risu729/fumi/issues/770)). Before, every search
joined `mail_extractions`, `archive_sources` and `mail_search_documents` in
full, so each one read more rows as the archive grew. A search now reads one
row, `mail_search_coverage_totals`.

Migration `0081` adds:

- `mail_search_current`, a view of the messages with a current extraction, each
  with `indexed` 1 when the index holds that extraction, else 0;
- `mail_search_coverage`, the same rows stored. Triggers on the three tables
  replace the row of a message whose state changed, in the transaction that
  changed it;
- `mail_search_coverage_totals`, one row that two triggers on
  `mail_search_coverage` add to and subtract from.

The scheduled repair compares the stored rows and totals with the view once a
day, and every operator archive repair does too. If they differ, it corrects
them and logs `content_search_coverage` with status `corrected`: a trigger was
missed, and that needs a fix. A migration that rebuilds one of the three tables
must drop the view and its triggers first, and create them again.

`test/search-coverage.test.ts` compares the counts with a full count after every
pair of changes, and checks that the rows a search reads stay the same when the
archive doubles. It covers `search_mail_content` and `search_messages`, each
alone and with filters that match. Migration `0093` added the sends that are
searched to the view, with triggers on `outbound_operations`.

## Consistency and recovery

D1 atomically replaces one message's chunks and coverage under an extraction
manifest and conversion-state snapshot fence. Conversion changes invalidate its
projection. Extraction removal or manifest replacement removes its old
projection through triggers. Stale workers cannot publish against an invalidated
manifest. Continuation tokens bind the query and filters and move backwards
through the chunk IDs. Mail that arrives meanwhile is newer than the page, so it
does not enter later pages; older mail that is indexed meanwhile, such as an
import, does. An entry that is removed and written again meanwhile can be
missing or come twice, so restart a search after indexing settles when
completeness matters. Tokens issued before version 3 (2027-01-02) fail with
`invalid_page_token`: they name a place in one of two indexes.

The index is rebuildable from MIME derivatives. It does not delete originals or
implement a retention policy. Keep the index private with the existing D1
archive catalog. A future retention operation must delete the extraction row as
well as its derivative bytes; deleting only R2 bytes is not a complete deletion
operation.

After activation, verify the indexed/extracted counts, a Japanese phrase, an
exact number, an attachment phrase and all source hashes with authorized test
messages. Synthetic tests establish implementation behavior, not production
coverage.

References:
[D1 SQL support](https://developers.cloudflare.com/d1/sql-api/sql-statements/),
[FTS5 trigram tokenizer](https://sqlite.org/fts5.html#the_trigram_tokenizer),
[atomic D1 batches](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).
