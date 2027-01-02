# Limits

Every size, count, wait, retry, batch and retention that fumi chooses stands in
a named `*_LIMITS` object beside the code that uses it, and the comment above
each value says what it bounds and what it rests on. The value and its reason
are only there. This page holds the rule, the measurements the comments refer
to, and how they were taken, so that they can be taken again.

## The rule

The comment of a limit has one of these words, followed by a colon:

| Word                  | What the value rests on                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `Platform`            | A ceiling of Cloudflare or of another provider                                                     |
| `Standard`            | An RFC or another specification                                                                    |
| `Measured YYYY-MM-DD` | What production or a benchmark showed on that day                                                  |
| `From`                | Another limit, or a sum over others. Compute it in code where both can be imported                 |
| `Choice`              | None of these. The comment says what a wrong value would cost, or which decision record chose it   |

- Prefer the words in this order. A `Choice` is honest, a number without one is
  not.
- A limit that mail reaches in normal use is a fault of the limit until shown
  otherwise: measure before you raise it, and say what was lost at it.
- One fact has one constant. A second part that needs the same bound imports it.
  The web client does too: limits it shares stand in files that import nothing,
  such as [`outbound-limits.ts`](../src/outbound/outbound-limits.ts).
- Times and sizes that only shape a screen of the web client, such as how long a
  notice stays, stay beside the component.
- A bound of one field of a schema, such as `v.maxLength(254)`, stays in the
  schema. Units (`DAY_MS`), character codes and version numbers bound nothing.

[`test/limits.test.ts`](../test/limits.test.ts) fails for a limit without such a
word, for a numeric constant, list or object outside a `*_LIMITS` object, and
for a number given on the spot to a timer, a deadline, a task or a `LIMIT`. It
reads the text of the code, so it sees the common forms only: the rest is for
the review. Files from before the rule that it still finds something in are
listed there, and that list only gets shorter.

oxlint's `no-magic-numbers` was tried for this on 2027-01-02
([#761](https://github.com/risu729/fumi/issues/761)). With -1, 0, 1, 2 and array
indexes ignored, it reported 1,239 places in `src/`, most of them bounds of a
schema, HTTP status codes and byte offsets of a format. It also accepts any
named constant, with or without a reason. So it is not turned on.

## Platform ceilings

Read on 2027-01-02. The linked pages win.

| Service                                                                                                                                                             | Ceilings that fumi's limits refer to                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Workers](https://developers.cloudflare.com/workers/platform/limits/)                                                                                               | 128 MB of memory per isolate, 30 s of CPU, six connections that wait for an answer at once, 30 s of `waitUntil` after a response, 15 minutes for a cron or an alarm |
| [Email Routing](https://developers.cloudflare.com/email-routing/limits/) and [Email Service](https://developers.cloudflare.com/email-service/platform/limits/)        | 25 MiB per message in both directions, 50 recipients and a subject of 998 characters for a send                                                      |
| [Workflows](https://developers.cloudflare.com/workflows/reference/limits/)                                                                                           | 1 MiB per step result, 10,000 steps per instance, 30 days of retention, 100 instances per [`createBatch`](https://developers.cloudflare.com/workflows/build/workers-api/#createbatch)                                                                         |
| [Queues](https://developers.cloudflare.com/queues/platform/limits/)                                                                                                 | 100 messages per batch, 60 s of batch wait, 24 hours of delay, 100 retries, 128 KB per message, 15 minutes per consumer run                           |
| [D1](https://developers.cloudflare.com/d1/platform/limits/)                                                                                                         | 10 GB per database, 2 MB per value and row, 100 KB per statement, 100 bound parameters, 30 s per query                                               |
| [R2](https://developers.cloudflare.com/r2/platform/limits/)                                                                                                         | 1,024 bytes per key, 8 KB of metadata, 1,000 objects per list                                                                                        |
| [AI Search](https://developers.cloudflare.com/ai-search/platform/limits-pricing/)                                                                                   | 4 MiB per file, 10 MiB for plain text and for a PDF with OCR                                                                                         |

## Measurements

Taken in production on 2027-01-02 at about 11:00 UTC, by reading only. Times of
requests are from Workers Logs and from the analytics of the last seven days.

| What                                 | Measured                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Originals                            | 4,401 live (at most 23.0 MB; 70 over 256 KiB, 11 over 4 MiB, 3 over 10 MiB), 48,563 from Gmail (4 over 25 MiB, refused), 2,755 from Outlook, 50 SMS                    |
| Live mail                            | 77 a day on average, 205 on the busiest day, 15 in the busiest minute                                                                                               |
| `email()` events                     | 1.5 s at the median, 10.9 s at the 99th percentile, 17 s at the 99.9th                                                                                              |
| Head start, from receipt (194 mails) | Taken after 0.9 s at the median and 2.3 s at most, in the catalog after 2.6 s, pushed after 4.5 s at most. Two mails of a week were not taken in time                |
| `MailProcessing` (548 mails)         | 5.1 s on average, 20.5 s at most, one retry, none left after a minute. About three instances at once at most                                                                                  |
| `MailEnrichment` (21 mails)          | About 3 s on average                                                                                                                                                |
| Hourly sweep                         | 78 s in all: 55 s for the search index, which was being rebuilt ([#802](https://github.com/risu729/fumi/issues/802)), 6 s for messages, under 3 s for any other stage  |
| Sends                                | 468, to 4 recipients at most; 3 had a push because a recipient failed                                                                                               |
| Notifications                        | 501 to tayori: 495 delivered by the first try, 4 by a later one, 2 given up. Push requests take 0.5 s at the 99th percentile, to one device                                        |
| Owners                               | The largest offer had 9 KB of JSON                                                                                                                                  |
| Receipts and provenance              | A receipt has 550 bytes at most, Gmail labels 350, a PST folder 14                                                                                                  |
| Headers                              | No section over 64 KiB, 3 DKIM body hashes at most, 28 mails with 100 To addresses, 18 with 21 reply IDs, 160 characters in the longest subject of a live mail                                                                           |
| Link selection (1,020 mails)         | 47 candidates at most, 4 selected at most, 1.2 s on average and 5.8 s at most for the answer                                                                        |
| Linked files and images              | 5 files of at most 13.2 MB. 2,989 images of 725 mails, at most 2.8 MB each, 32 and 7.1 MB in one mail                                                                |
| MIME extraction | 23 attachments of one mail at most, the largest of 14.6 MB; 24,232 characters of stored headers; no limit reached but by the 4 mails over 25 MiB |
| Attachments converted | 16 parts of one mail at most. 88 results of OCR, the longest of 90,100 characters, from files of 3.1 MB at most; one part refused for its output, one for its size |
| Checks of senders | BIMI certificates have 25 KB at most, their revocation lists 339 entries (some 12 KB). Those for S/MIME have 16,185 entries (674 KB). Their hosts answer within 1 s at the 99th percentile. All 4,401 mails had a BIMI result by the first try |
| Notices to open lists | 10 ms at the median, 0.2 s at the 99th percentile, 0.4 s at the 99.9th |
| Conversations and people | 35 mails in the largest group of replies. 2,785 addresses wrote, 1,389 were written to; 46 mails have 20 To addresses or more |
| Lists and notes | 4,451 items in the list table, 238 characters in the longest note, 633 in the longest SMS (9 of 50 over 300) |
| Search index | 31 chunks of one body at most, which is where it is cut |
| Memory and CPU of the Worker         | 37 MB at the median, 56 MB at the 99th percentile, 65 MB at the 99.9th; at most 1.1 s of CPU at the 99.9th                                                          |

How much memory one original takes is measured in
[MIME extraction](mime-extraction.md).

To take them again:

- Counts and sizes: read-only SQL on the D1 database `fumi-catalog`. Sizes of
  originals are in `archive_sources`, deliveries in `plugin_deliveries`, images
  in `mail_remote_images`, headers in `mail_identity`.
- Times: the log lines in Workers Logs, such as the `receipt_runner` event of
  the head start. Compute percentiles over the events themselves,
  because a calculation over a field of the log line can answer 0.
- Memory and CPU: the GraphQL dataset `workersInvocationsAdaptive`.
