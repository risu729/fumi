# MIME extraction

Status: implemented and activated in production on 2026-11-11. Controlled
acceptance verified original, body and attachment bytes and durable extraction
state. Private evidence stays outside the repository; repository tests use
synthetic mail only.

## Stored representations

`mime-v1` runs after catalog observation in the existing Workflow. It reads the
original from R2, validates its ingress identity and SHA-256 metadata, and
verifies the actual bytes before parsing with pinned `postal-mime@4.2.1`. It
never replaces or reserializes the original. Separate SMTP deliveries remain
separate catalog and extraction rows even when their bytes match.

D1 `mail_extractions` holds `(raw_key, extractor_version)`, coverage state,
original digest/size, the responsible Workflow instance and bounded JSON
metadata. Selected headers include subject, sender/recipients, date, Message-ID,
In-Reply-To and References. These are untrusted message claims, separate from
the SMTP envelope. No thread grouping or identity/authenticity inference is
performed.

R2 stores body JSON, available text/HTML parts, decoded attachment bytes and a
manifest containing their hashes and sizes. Keys use extractor version, original
digest, representation kind and derivative digest; a filename or Content-ID
never chooses a key. Attachment array indexes preserve distinct parts even when
identical bytes share an object. The manifest records the parser version,
original digest and attachment metadata. D1 links each source to that manifest.

HTML is stored as opaque downloadable bytes, without sanitization, rendering or
remote resource fetching. Consumers must not render it directly. Attached
`message/rfc822` remains an attachment and is not merged into its parent's body.
MIME decoding does not open ZIP/PDF files, decrypt, OCR, classify or index them.
After MIME completion, the Workflow separately attempts the bounded local
lexical projection. Its retries cannot mark a successful extraction failed.
Attachment conversion remains separately configured repair work; completed
conversion changes invalidate lexical coverage for the existing repair.

## Limits and coverage

Extraction accepts originals up to Email Routing's 25 MiB ingress limit. Imports
can archive larger originals (Takeout entries over 25 MiB stream into R2); those
stay `blocked` with `input_too_large`.

| Bound | Limit |
| --- | --- |
| Original MIME input | 25 MiB |
| Parser header budget, across parts | 64 KiB |
| MIME nesting | 16 |
| MIME parts | 64 |
| Decoded attachments | 32 |
| Each decoded text or HTML body | 4 MiB |
| Each decoded attachment | 25 MiB |
| Total decoded body/attachment bytes | 32 MiB |
| Body text parts kept in the body, counted before they become strings | 2 MiB; 1 MiB above a 4 MiB original |
| Calendar parts, counted before they become strings | 2 MiB; 1 MiB above a 4 MiB original |
| Line of an original above 4 MiB | 1 MiB |
| Body JSON, including escaped characters | 8 MiB |
| Each metadata JSON value | 32 KiB |
| Selected string fields | 4 KiB |
| Original stream read | 10 seconds |

The parser's header budget charges a minimum per line, so it may reject many
small headers before their literal byte count reaches 64 KiB. Input, structure
and decoded-output limits are complementary. Input whose first line is not a
header is blocked as `invalid_mime` at any size. Input that starts with a header
but has no blank line ending the header section within the 64 KiB header budget
is `parser_limit` when the input is longer than the budget, and `invalid_mime`
when the input ends first. Other malformed mail may be parsed tolerantly by the
library. Successful decoding is not proof of RFC conformance, safe HTML, a safe
attachment, or complete search coverage.

### Input limit decision and memory measurements

On 2026-11-28 13:02 UTC the owner approved raising the provisional 4 MiB input
limit as far as measurements allow. At that time 212 `mime-v1` extractions were
`blocked` with `input_too_large` (4,196,105 to 29,789,263 bytes): 2 live
captures, 195 Gmail imports and 15 Outlook PST items. 207 of them are at most 25
MiB.

A Worker isolate has 128 MB for its heap and `ArrayBuffer`s, shared by every
request the isolate runs. Extraction holds the whole original while postal-mime
parses it, and postal-mime holds more copies of what it decodes:

- Each part is decoded into chunks that are then joined through a `Blob` into
  one `ArrayBuffer`. While the largest base64 or quoted-printable part is
  joined, the chunks, the `Blob` and the result are all live: three copies of
  it. A 7bit, 8bit or binary part's chunks are views of the original, so it
  costs two copies.
- After that, each text/plain or text/html part that becomes body text, and each
  calendar part, is decoded into a JavaScript string, normalized with a global
  replace and joined into the body. When a message has both plain and HTML text,
  each is also converted into the other, with HTML escapes and line-break tags.
  Through these steps a text part of short lines or many escaped characters can
  cost about 30 times its decoded size, all before the body bounds below can be
  checked.
- Each base64 line is decoded into a string and cleaned with a global replace,
  so one very long base64 line, or one with many separators, costs many times
  its size.

Three changes of 2026-11-28 bound this:

- Extraction passes postal-mime the whole `ArrayBuffer` instead of a
  `Uint8Array` view, which postal-mime copied first.
- It counts the decoded bytes of the parts postal-mime sorts into body text or
  calendar text, in postal-mime's own `isInlineTextNode` and `collectAttachment`
  methods, before postal-mime turns them into strings, for an original above 4
  MiB (the input limit before that day), where the original and its attachments
  are live as well. More than 1 MiB of them blocks the message as
  `decoded_limit`. The count uses postal-mime's own classification of its own
  tree, so no part it decodes into a string escapes it; the normalization and
  conversion costs above are what the 1 MiB covers. The two methods are internal
  to the pinned postal-mime 4.2.1: extraction refuses to run if they are
  missing, and a test fails if they stop being called. They see only the root
  parser, which holds while `forceRfc822Attachments` and
  `maxRfc822NestingDepth: 0` keep postal-mime from parsing an inline
  sub-message.
- For an original above 4 MiB, a line (bytes up to and including a LF) longer
  than 1 MiB blocks it as `parser_limit` before parsing.

Originals up to 4 MiB kept their earlier behavior, which had a known gap: such
an original could already carry nearly 4 MiB of this text and exceed the isolate
limit (112.9 MiB measured for a 4 MiB windows-1252 plain part of `"` with a
small HTML part). [Large text parts](#large-text-parts) closes it.

The peak was measured on synthetic messages of about 24.5 MiB with the same code
and postal-mime in V8 (Node 26): live heap plus `ArrayBuffer` bytes, after a
forced GC at each `Blob` construction and `arrayBuffer()` join, each large
string decode, replace and join, and each R2 write. Node copies `Blob` parts
like workerd does. Before and after:

| Message shape (about 24.5 MiB) | Before | After | CPU after |
| --- | --- | --- | --- |
| One base64 attachment | 104.5 MiB | 79.8 MiB | 0.6 s |
| Ten base64 attachments | 72.2 MiB | 47.5 MiB | 1.1 s |
| Thirty base64 images | 70.5 MiB | 45.8 MiB | 2.1 s |
| One 8bit text attachment | 99.1 MiB | 74.6 MiB | 0.8 s |
| One quoted-printable attachment decoding near 1:1 | | 96.4 MiB | 0.6 s |
| 1 MiB windows-1252 HTML of high bytes and a base64 attachment | | 78.6 MiB | 1.1 s |
| 1 MiB plain text of `x` lines and a base64 attachment | | 78.6 MiB | 0.8 s |
| 1 MiB windows-1252 plain text of `"`, a small HTML part and a base64 attachment | | 79.0 MiB, then `decoded_limit` | 1.0 s |
| Quoted-printable HTML body of about 23 MiB decoded | over 120 MiB | 92.1 MiB, then `decoded_limit` | 0.5 s |
| windows-1252 HTML body of high bytes | over 500 MiB | 74.6 MiB, then `decoded_limit` | 0.4 s |

The last three shapes complete since [large text parts](#large-text-parts) at
78.7, 92.1 and 74.6 MiB.

Crafted line shapes cost more CPU than memory: 1 MiB base64 lines padded with
`QQ==` took 7.6 s of CPU, and 24.5 MiB of empty lines 2.8 to 3.7 s (Node 22),
within the 30 s CPU limit and the one-minute step timeout.

The "before" rows for bodies come from a parse with the body bounds raised,
which is where the old code would have been without its 4 MiB input limit. The
largest peak, about 3.9 times the original, comes from one quoted-printable part
that decodes to nearly its own size; one large base64 attachment costs about
3.25 times the original (94.3 MiB at 29.2 MiB and 104 MiB at 32 MiB). At 25 MiB
the worst measured shape leaves about 24 MiB of the 128 MB (122 MiB) for the
Worker's own heap and other requests in the same isolate; above 25 MiB that
margin disappears, so the input limit is 25 MiB. Bodies keep their 4 MiB decoded
bound because search indexing and body reads load them whole; only attachments
may be larger. These are synthetic measurements; the production retry below is
the check on real mail.

Two large extractions in one isolate can still exceed the memory limit together,
and nothing in the code prevents it. A module-level promise lock is not used,
because a holder whose request is killed mid-parse would never release it. The
failed job keeps its original and can be retried with the operator primitive.
When an operator retries many large originals, they retry them one at a time,
waiting for each job to finish. Raising the limit further needs a parser that
joins decoded chunks and text without the extra copies.

### ISO-2022-JP escape pairs

TextDecoder implements the Encoding Standard, whose ISO-2022-JP decoder emits
U+FFFD for an escape sequence that another escape sequence immediately follows.
Some Japanese senders switch to ASCII and straight back to JIS X 0208 between
two runs of kanji (`ESC ( B ESC $ B`), which Python's `iso2022_jp` codec, iconv
and mail clients read without a gap. For a body text or HTML part whose declared
charset postal-mime reads as ISO-2022-JP, a wrapper of `isInlineTextNode` drops
the first escape of each such pair from the decoded bytes before postal-mime
turns them into a string (`readEscapePairs` in `src/extraction/iso-2022-jp.ts`).
The dropped escape selects a set that no character uses, so every character
keeps its set. The owner offer at ingress parses with the same wrapper, so it
offers the same text. Headers, parts without a declared charset and text parts
kept as bytes are not changed: an encoded word with such a pair inside still
reads U+FFFD, and kept parts are stored as sent. `mime-v1` is unchanged, so mail
extracted earlier keeps its U+FFFD until it is extracted again, through the
[operator re-extraction](processing-workflows.md#operator-re-extraction).

### Large text parts

On 2026-11-28 18:28 UTC the owner chose to keep large body text as bytes rather
than block it. A body text or HTML part that would take the decoded body text of
the message past 2 MiB (1 MiB for an original above 4 MiB) is not made body
text. In `isInlineTextNode`, extraction answers that it is not inline text, so
postal-mime collects it as an attachment with its decoded bytes and never turns
it into a string. Its attachment record has
`representation: "mime-body-text-part"` and `charset`, the charset its
`Content-Type` declared or `null`; other attachments keep
`representation: "mime-decoded-attachment"`. The stored bytes are only
transfer-decoded: they are in that charset, line endings are as sent, and
`format=flowed` is not undone. For HTML with no declared charset, postal-mime
would have read a `<meta charset>`, so `null` does not mean UTF-8. Mail reads
mark such a part with `body_text_part: true` and its `charset`. The body holds
only the parts within the budget, and is `null` when none is. The budget counts
parts in order, so after a large part a small one can be kept too.

Within the budget, converting plain text to HTML or JSON escapes can still make
the body larger than its bounds when the text is mostly characters they expand
sixfold, such as `"` or control characters. Then the message is parsed again
with a quarter of the budget, and, if the body still does not fit, a third time
with every body text part kept as bytes. The earlier result is released before
the next parse. After each parse, extraction runs a regular expression on an
empty string, because V8 keeps the subject of the last match alive for
`RegExp.input`, which would hold a body string of up to six times the text.

So a large body no longer blocks a message as `decoded_limit`. Calendar parts
are always decoded into strings by postal-mime, so they keep a budget of their
own, the full budget on every parse, and still block beyond it. Extractions that
completed before this change are not redone, so a body of 2 to 4 MiB of text
extracted earlier stays in the body.

Downstream, a kept part is an attachment like any other of its type:

- Content search indexes plain text attachments only up to 64 KiB and reads them
  as strict UTF-8, so a large plain text part is recorded as omitted, and a
  small one in another charset as `unsupported_encoding`.
- An HTML part goes through attachment conversion like any HTML attachment, and
  its converted text is searchable as derived text.
- Replies and forwards that carry the parent's attachments send it with its MIME
  type and no `charset` parameter, as they do every archived attachment, because
  the type check there accepts no parameters. Text in a charset other than the
  recipient's default can then show garbled.

Measured as above:

| Message shape | Peak | CPU |
| --- | --- | --- |
| 4 MiB original with 4 MiB windows-1252 plain text of `"` and a small HTML part | 13.1 MiB | 0.3 s |
| 1.9 MiB of the same text, which is parsed again with a quarter of the budget | 54.2 MiB | 1.0 s |
| 24.5 MiB original with 1 MiB of the same text and a base64 attachment | 78.7 MiB | 1.5 s |

### Production retry of 2026-11-28

After the new limits were deployed at 14:13 UTC, the 208 `input_too_large`
extractions of at most 25 MiB were retried between 14:14 and 15:47 UTC, smallest
first and one at a time: 8 seconds apart below 8 MiB, 20 seconds up to 16 MiB
and 40 seconds above. 189 of them still had their failed Workflow instance and
went through the retry primitive. The other 19, from 2026-11-11 to 2026-11-18
(17 Gmail imports and 2 live captures), had passed the three-day Workflow
retention, so the primitive cannot check that the old attempt stopped; their
failed ledger rows were advanced in D1 with the same fenced update the primitive
makes, a few at a time, and the scheduled repair dispatched them. All 208
completed, the largest at 24.2 MiB, with no `decoded_limit`, `parser_limit` or
failed Workflow. `input_too_large` now holds only the 4 Gmail originals above 25
MiB (26.1 to 28.4 MiB).

Permanent coverage failures are recorded as `blocked` with fixed codes,
including missing/changed originals, invalid metadata, input/structure/output
limits or a conflicting derivative. A blocked extraction does not mark the
processing job complete: the job ends `failed`, and a live mail is still
notified as a failure
([failed MIME processing](routing-dispatch.md#failed-mime-processing)). A
blocked row keeps the earlier derived keys, but no reader serves them; see
[agent mail](agent-mail.md#tools-and-bounded-results).
Storage/service outages log sanitized diagnostic metadata (`errorName`,
`errorCode`, `httpStatus`, and sanitized `stack` frames from
[`src/shared/error-summary.ts`](../src/shared/error-summary.ts)) and throw a
safe summary error for Workflow retries
([#816](https://github.com/risu729/fumi/issues/816)). No exception message text,
body, address, filename or subject enters Workflow results/logs.

## Persistence and retries

Derived writes are conditional and content-addressed. Retries validate an
already stored object's size and SHA-256 rather than overwrite it. Every input,
structure, decoded-output and metadata bound, including the stored attachment
records with their keys and digests, is checked before the first derivative
write. A permanent coverage block therefore writes no derivative; only a
conflicting derivative or a source change found after the writes can block a
partly written attempt. The manifest is written last; D1 completion follows all
R2 writes and a final original-version check. Every D1 mutation requires the
matching running `mime-v1` instance. A stale attempt may leave harmless
derivative objects but cannot publish a completion record. Partial writes remain
unreferenced until a successful retry; automatic orphan deletion is not
implemented.

An existing extraction digest cannot silently be replaced with another original.
As with the archive, originals must remain immutable: R2 and D1 cannot
atomically lock an original against an independent external overwrite after the
final check. The D1 coverage record and manifest are durable; Workflow history
is not their source of truth. Retry of a failed job uses the existing fenced
operator primitive. No public retry API is exposed.

## Rollout

1. Review and authorize the existing archive scope. The upgraded scheduled
   repair discovers up to ten sources without a `mime-v1` job, including
   originals already completed by `catalog-v1`. It does not import Gmail or send
   notifications.
2. Apply additive migration `0003_mail_extractions.sql` to the intended D1
   database before Worker activation. Preserve the catalog and prior processing
   ledger.
3. Activate the reviewed Worker version. Existing catalog jobs retain their
   original step names and identities; pending legacy dispatches continue to be
   repaired.
4. Separately verify synthetic production forwarding, original hash,
   body/attachment hashes, D1 coverage and Workflow completion. Confirm blocked
   coverage and resource usage separately; CI passing is not production
   acceptance.

Rollback to the previous catalog Worker leaves data intact but no longer repairs
MIME jobs. Inspect active instances and retain a version that understands their
pipeline until they are reconciled. Do not delete extraction rows to force
retries.

## References

- [postal-mime source and options](https://github.com/postalsys/postal-mime)
- [Workflow execution rules](https://developers.cloudflare.com/workflows/build/rules-of-workflows/)
- [R2 conditional writes](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
