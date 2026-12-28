# Private classification and notification context

Unresolved mail may use a bounded Claude classification after deterministic
rules and exclusive owner offers. Configuration is private and opt-in: the
newest row of D1 `routing_policies` (once the R2 object
`config/routing-policy-v1.json`) selects a model, administrator instructions,
minimum confidence, daily call cap, `allowModelIgnore` (the switch for the
classifier's `ignore`), `allowSpamIgnore` (the switch for its spam answer,
[spam](#spam)), `closeCheckModel` (a
[second model before closing](#second-model-before-closing)) and
[sender notes](#sender-notes)
([ADR 0017](adr/0017-track-what-is-still-owed-on-each-mail.md) items 11 and 12).
The [credential](anthropic-federation.md#configuration) is a binding without a
stored key, or the Worker secret `ROUTING_ANTHROPIC_API_KEY`. Absent, disabled
or invalid configuration holds unresolved mail without calling a provider; with
an enabled policy and no credential the mail is
[notified as a failure](#mail-the-classifier-cannot-judge) an hour later.

The configuration has `schemaVersion: 1`, `enabled`, `provider: "anthropic"`,
`model`, `instructions`, `maxCallsPerDay` (1–1000), `minimumConfidence` (0.5–1),
and `allowModelIgnore`, an optional `allowSpamIgnore: true` (absent while off),
an optional `closeCheckModel` (absent when there is none),
an optional `senderNotes` list (absent when there are none), plus an optional
`linkSelection: { "enabled": boolean }` that routing ignores and that only
[link selection](link-downloads.md#implemented-model-selection) reads. Link
selection uses the same `model` and key whatever `enabled` says, and its calls
are not counted in `maxCallsPerDay`; it is off unless `linkSelection.enabled` is
`true`. Because the classification cache is keyed by the policy object's
SHA-256, changing that field also stops reuse of earlier classifications.

Since migration 0044 ([ADR 0020](adr/0020-live-routing-configuration-in-d1.md))
the policy lives in D1 `routing_policies`: the newest row is in force, and the
R2 object (copied into policy 1 on 2026-12-12 at 07:47 UTC) is no longer read.
Each row has the fields above as columns (`enabled`, `provider`, `model`,
`instructions`, `minimum_confidence`, `max_calls_per_day`, `allow_model_ignore`,
`allow_spam_ignore` (migration 0054; NULL while off), `close_check_model`
(migration 0065; NULL when there is none), `link_selection_enabled`)
plus `id`, `created_at`, `created_by`, `operation` (`import`, `update` or
`rollback`) and `rolled_back_to`; its sender notes are rows of
`routing_sender_notes` and `routing_sender_note_ignores` (migration 0052) keyed
by the policy id. fumi turns the rows back into the object above, so the cache
key is a hash over those columns: the import itself started a new key once. A
policy without notes leaves `senderNotes` out and keeps the hash it had before
notes existed, and one with `allowSpamIgnore` off leaves it out likewise.

No account, endpoint, password or private policy belongs in the repository.
Operators choose the model and budget before activation; the implementation does
not select a paid model or provision credentials implicitly.

Fumi forwards review decisions to one administrator-configured generic webhook
or adapter. Descriptive categories do not choose a bot, account or endpoint.
Downstream routing, including Grok Bot account selection, belongs to the
receiver: a webhook proxy Worker that this project's agents build (see
[routing dispatch](routing-dispatch.md)).

The API origin is fixed to Anthropic. Requests have no tools, no URL fetches and
no ability to select credentials or notification endpoints. Administrator policy
is separate from JSON-encoded untrusted mail metadata and body
(`untrustedMail`). Beside it, `fumiChecks` carries fumi's own readings, never
the mail's ([ADR 0021](adr/0021-flag-and-close-spam.md) decision 3): `recipient`
(the address the mail was delivered to, as rules read it), `authDomain`, `dmarc`
(Cloudflare's DMARC result word) and `spamScore` (Cloudflare's
`X-CF-SpamH-Score` when exactly one such field of digits is in its run, else
null; a weak hint, which a sender can write when Cloudflare wrote none, since
its own field right below Cloudflare's joins the run), with empty values when
unknown; the system prompt says so in one sentence. An SMS has none. The output
is a strict schema of symbolic outcome, descriptive category, urgency,
confidence and a fixed reason code. Validation rejects extra fields, refusal,
partial output, invalid classification combinations and oversized responses. The
model still answers `review` or `ignore`; fumi turns the answer into a
[routing outcome](routing-dispatch.md#outcomes) in this order (ADR 0017 items 7,
8):

1. A `security_alert` reason is `notify`, category `security`, urgent, whatever
   the answer's outcome, category or confidence. It is not pushed to the owner's
   devices: the Grok bot already warns (owner, 2026-12-12 11:10 UTC; ADR 0017
   item 16 amended).
2. A `review` answer with `urgent: true` is `notify`, even with low confidence,
   and so is an urgent answer with the reason `spam`, whatever its outcome.
3. Low confidence (under `minimumConfidence`) or the reason `uncertain` is
   `leave` (`model_uncertain`): the inbox sweep reads it, so it is not held for
   a retry.
4. The reason `spam` is `ignore` (`model_spam`), which closes the mail, only
   when `allowSpamIgnore` is on and the item is mail, not an SMS; otherwise
   `leave` (`model_spam`), whether the model answered `review` or `ignore`
   ([spam](#spam)).
5. An `ignore` answer is `ignore` (`model_note_<reason>`), which closes the
   mail, only when `allowModelIgnore` is on and a note matched by `authDomain`
   lists that reason (ADR 0017 item 12). Any other `ignore` answer is `leave`
   (`model_<reason>`).
6. Any other `review` answer is `notify` with its category and urgency.

A refusal, an invalid answer, a provider error or a spent budget is `unknown`
and is retried, until the mail is
[notified as a failure](#mail-the-classifier-cannot-judge). A decision cached
before ADR 0017 is read by its new name: `review` → `notify`, `ignore` →
`leave`, `hold` → `unknown`. A cached `ignore` is `ignore` only when its code
starts with `model_note_` or is `model_spam`.

With `closeCheckModel` set, an `ignore` of steps 4 and 5 closes the mail only
once the [second model](#second-model-before-closing) decides `ignore` too.

## Second model before closing

Decision (owner, 2026-12-24 09:07 UTC, on a decision card): before the
classifier closes a mail, `claude-opus-5-6` must agree. The owner's condition
(08:38 UTC) is that nothing else gets slower. The
[replay of 2026-12-24](#result-2026-12-24) had found two mails that production
closed wrongly, and Opus left both open.

`closeCheckModel` names the second model. It gets the same system prompt, sender
notes, mail and output schema as `model`, without being told the first answer,
and its answer goes through the same steps above:

| Second answer | Outcome | Evidence code |
| --- | --- | --- |
| also `ignore` | `ignore`, with the first answer's reason and note | `model_spam` or `model_note_<reason>` |
| anything else, also a security alert or an urgent answer | `leave` | `model_close_unconfirmed` |
| none: a provider error, an invalid answer, no answer in time, or 90% of the day's budget is spent | `leave` | `model_close_check_failed` |

- Only mail about to be closed is asked about, about five a day. Every other
  outcome is decided by the first answer alone, so notifications take no longer.
- The mail stays open while the second model is asked. It is asked once: its
  failure neither holds the mail nor retries it, and the sweep reads the mail.
- Mail either model called spam has the [spam](#spam) flag when it is left,
  so it loads no remote images by itself.
- It has 10 seconds, or less when the classification began over 25 seconds ago,
  so that the whole stays within the 45 seconds routing waits for it.
- Its call counts in `maxCallsPerDay` like the first one. Once 90% of the day's
  calls are spent it is not asked, which keeps the rest for mail nobody has
  judged yet.
- A rule's `ignore` and an owner's `handled` close mail without it.

A Worker older than migration 0065 closes mail on the first answer alone, reads
the policy with another hash, and drops the second model from any policy it
writes.

**Live since 2026-12-24 09:53 UTC** (policy 9). Just before, `claude-opus-5-6`
answered the classifier's question under policy 8 for the 60 mails production
had closed from 2026-12-13 to 2026-12-24. It agreed on 58 (median 1.1 seconds,
slowest 2.4). It left open one of the two wrong closures, a genuine message
closed as spam, in all 6 calls, and one harmless notice. It agreed, in all 6
calls, to the other wrong closure, which the replay's instructions had made it
leave open. That mail's text/plain part only says to open a web page, and the
offer is in the HTML part, which the classifier did not read then when there was
a text part. **The second model cannot catch what neither model is shown**, so
the classifier now reads the [HTML part](#which-part-is-read) first.

That it asks the same question instead of having a prompt of its own, and the
details in the list, are an agent's choices.

## Mail the classifier cannot judge

Decision (owner, 2026-12-24 07:53 UTC, on a decision card): a long mail is
judged by its first 24 KiB, and mail that stays without an answer is notified as
a failure of the classifier. Until then both were held and never notified; only
the inbox sweep read them.

Such mail is `notify` with the fixed classification
`{category: null, urgent: false, evidenceCode: "classification_failed"}`. What
ends the wait is an agent's choice:

- **After three failed attempts** (a provider error, an invalid answer, or a
  call that stopped without one): at the next pass, about 35 minutes after the
  first attempt.
- **An hour after the first hold** that spends no attempt (`held_since` in the
  classification's row, migration 0064), so that one passing error on an old
  mail is not a failure yet. A pass that gets as far as asking the classifier,
  or finds the budget spent, ends the count. These holds are a body or HTML that
  is missing, altered or cannot be read or converted (`body_not_supported`,
  `body_unavailable`, `body_changed`, `body_exceeds_bound`,
  `html_exceeds_bound`, `html_conversion_failed`), an original a sender note
  needs and that cannot be read (`auth_domain_unavailable`), and a missing or
  [refused](anthropic-federation.md#failures) credential. While the credential
  is broken every mail that no rule decides is therefore notified. A text part
  so large that extraction keeps it
  [as a file](mime-extraction.md#large-text-parts) counts as
  `body_not_supported`.

Mail judged only by its beginning is never closed: an `ignore` answer is `leave`
for it, so the sweep reads the rest (an agent's choice).

Mail stays held, as before, when the day's budget is spent (it is judged after
00:00 UTC), when there is no usable policy or the owner disabled it, and while
the mail or the policy changes during the call. A mail whose original cannot be
read is also held before the classifier while any rule reads `authDomain`
([rule inputs](routing-shadow.md#cel-implementation-and-bounds)).

A failure is not stored as the classifier's answer. Before its first attempt to
notify, an answer that comes after all, such as under a new policy, replaces it;
after that the notification
[keeps its classification](routing-dispatch.md#owner-failures).

## Which part is read

The classifier, and the second model with it, reads a mail's HTML part converted
to text when there is one, and otherwise its text/plain part. The owner chose
this over reading the HTML only when the text part is very short (2026-12-24
11:09 UTC: "how about having it read the HTML converted to text?"). Until
2026-12-24 it was the other way round (mail with only an HTML part has been read
since 2026-12-10 09:45 UTC). The HTML is what the web client shows, and a text
part can be only a pointer to the page: a mail with an offer was
[closed](#second-model-before-closing) because of one. What an owner's grant
sends and what the sign-in and code checks read is unchanged.

Before the change, `claude-haiku-5-5` judged the 307 live mails with both parts
that production had judged since 2026-12-11, under the live policy, twice on
each part (administrator's comparison, below):

| Part read | Notify / leave / close | Mails that differ between the two runs |
| --- | --- | --- |
| Text part | 47 / 229 / 31 and 44 / 232 / 31 | 19 |
| HTML part | 45 / 231 / 31 and 44 / 233 / 30 | 16 |

One run on each part differed on 16 to 21 mails, no more than chance explains.
The 32 mails with any difference were asked four more times on each part:

- The mail with the offer was closed in 6 of 6 runs on its text part and in none
  on its HTML part.
- `claude-opus-5-6`, asked twice on the HTML part about the 33 mails that Haiku
  closed at least once on it and about that offer, left open five each time: the
  offer, the genuine message once closed as spam, a campaign, an event
  invitation and a harmless notice. The 29 closures it confirmed were spam or
  notices a sender note closes.
- A request to confirm an email address, whose link the converter drops, was
  notified in 3 of 6 runs instead of 6 of 6. A general notice about future
  security announcements was notified in 6 of 6 runs on its text part and left
  in all 6 on its HTML part; production had left it.
- It is no slower: the median was 2.3 seconds on either part.

The opposite case, HTML that says less than the text part, is not guarded
against: HTML with only a logo's `alt` text would be read as that. None was
found among the 495 live mails with both parts since 2026-12-11. In 31 of them
the converted HTML was over 30% shorter than the text part, and a sample
of the words missing from 9 of them was mostly style sheets and comments in the
text part, with no request or deadline.

## Spam

The reason code `spam` is one of the built-in codes
([ADR 0021](adr/0021-flag-and-close-spam.md) decisions 3 to 5), so a sender note
cannot list it. Every answer with it carries the spam flag, which dispatch
stores with the decision (`routing_dispatch_jobs.spam`,
[outcomes](routing-dispatch.md#outcomes)): the closed `ignore`, the `leave`
while the switch is off, a low-confidence answer (`model_uncertain`, `leave`)
and an urgent one (`notify`). An SMS is never closed by it. `allowSpamIgnore`
started off: the owner's policy got its spam paragraph, and the switch was
turned on, only after a Message Batches run of the prompt over the period's live
mail listed every spam answer for the owner (decision 7). Both are live since
2026-12-12 15:52 UTC (policy 6; the run is in the ADR's "Rollout"). A wrongly
closed mail is reopened with `set_mail_state`. From migration 0054 until the
paragraph went live the code was offered on its name alone; such mail was left
(or notified when urgent) with the flag, never closed. `read_email` shows the
flag as `routing_outcome.spam`, the web client's outcome line as "Spam", and
search selects it with `is:spam` and `-is:spam`; a flagged live mail loads no
remote images by itself
([web client](web-client.md#mail-html)).

**Impersonation and SMS (policy 10, 2026-12-28).** On 2026-12-28 at 06:20 UTC
the owner said that an SMS flagged as spam was not, and asked to fix the
judgement together with
[issue 731](https://github.com/risu729/fumi/issues/731), an impersonation email
left as `model_uncertain`. At 06:28 UTC they asked to check earlier spam
decisions too. The spam paragraph had no word on a message that imitates a
person, and "never spam: mail a person wrote" spoke against it; it said nothing
about SMS. It now also says that:

- mail that speaks as a colleague, an officer or the recipient's own
  organization from an unrelated address, and asks for a LINE group, a QR code,
  an invite link, a password or money, is spam however personal it reads;
- an SMS is spam only when it offers what nobody asked for, or presses the
  reader to pay, sign in, give bank details or install something. An answer to a
  request with a form to fill in is not, even with an unfamiliar link domain;
- mail from the owner's own AI assistant, and a sign-up confirmation or code
  from the service's own domain, are never spam.

An agent read all 28 mails flagged since the flag exists: 27 were spam, and one,
the first mail of the owner's own assistant, was not and was reopened. The
paragraph was then tried with the [comparison route](#trial-on-stored-live-mail)
(`claude-haiku-5-5`, live policy otherwise) on the 1,142 live mails since
2026-12-13 that were notified, left or closed, and twice on all 42 stored SMS:

| Message | Policy 9 | Policy 10 |
| --- | --- | --- |
| The SMS | spam in 6 of 6 calls | not spam in 17 of 17 |
| The impersonation email | spam in 6 of 9 calls, else `model_uncertain` | spam in 13 of 13 |
| The assistant's mail | spam in 1 of 6 calls | not spam in 7 of 7 |
| Six phishing mails | spam in 48 of 48 calls | spam in 48 of 48 |

Over the whole run the only spam answers were the 27 right ones and the
impersonation email. A workspace's address confirmation was called spam in 1 of
13 calls (2 of 12 under policy 9); the second model did not agree in any of the
24 calls it was asked, so it would not have been closed. A version that put the
urgent rules before the spam paragraph notified phishing instead and was
dropped. No stored SMS is a scam, so the SMS wording is untested against one;
an SMS is never closed by it either way.

Input is UTF-8 plain text, verified in full against its stored SHA-256. The
model gets at most its first 24 KiB, without a character cut in half. For a mail
that was cut, `fumiChecks.bodyTruncated` is `true` and one sentence of the
system prompt says what that means; the request of any other mail is unchanged.
The text comes from the mail's HTML part when it has one
([why](#which-part-is-read)): fumi reads at most 512 KiB of HTML, verifies its
SHA-256 and converts it with `htmlToText` (`src/html-text.ts`). The converter
keeps the text a reader sees, image `alt` text and line breaks at block
elements, and shows the content of `noscript`, `textarea`, `xmp` and
`plaintext`. It drops `head`, `title`, `script`, `style`, `iframe`, `noembed`,
`noframes`, `template`, `svg`, `math` and link targets, decodes character
references and removes format characters such as zero-width spaces. CSS is not
applied, so hidden text such as a `display:none` preheader is kept: the sender
writes both parts, and either could carry it. The text/plain part is read when
there is no HTML part, and when the HTML is over 512 KiB, cannot be converted or
gives no text. HTML that is missing, altered or not readable this time holds the
mail even when it has a text part, so that one failed read does not decide it on
a pointer. Without a text part, HTML over 512 KiB is not converted and holds as
`html_exceeds_bound`. A failed or timed-out read is
reported with the same code, or as `body_exceeds_bound` for a text part, a
missing object as `body_unavailable` and a digest mismatch as `body_changed`; a
conversion error holds as `html_conversion_failed`. The private policy is at
most 64 KiB; responses are at most 64 KiB (thinking blocks come first), with a
twenty-second request/body deadline. Redirects are not followed. Provider
failures and invalid outputs use fixed error codes; neither prompts nor provider
responses appear in logs or durable result records.

Migration `0012_routing_policy.sql` persists classification leases, results,
attempt counts and a shared UTC-day budget. A sixty-second lease excludes
overlapping calls for the same source/policy. Calls reserve budget atomically
before submission.
[Link selection](link-downloads.md#implemented-model-selection) is counted apart
and never reserves from this budget. Errors retry no sooner than fifteen minutes
and at most three submitted attempts per source/policy, after which the mail is
[notified as a failure](#mail-the-classifier-cannot-judge); ambiguous provider
requests consume budget. Changing policy cannot reset the shared daily budget.
The exception is a request that
[the credential binding refused](anthropic-federation.md#failures) before it
reached Claude: it spends neither budget nor an attempt.
Completed decisions are reused only for the same source and MIME manifest.
Concurrent policy revocation, source changes or lost leases invalidate the
answer. Historical provenance is rejected before any provider request.

## Sender notes

A sender note is administrator text the classifier reads only for mail it
matches (ADR 0017 item 11), so one sender's note never applies to another and
mail matching no note costs no extra tokens:

```json
{
  "id": "streaming-service",
  "field": "authDomain",
  "value": "mail.example.com",
  "text": "Streaming service: ignore a re-subscribe offer without a discount (reasonCode \"no_value_notice\").",
  "ignore": ["no_value_notice"]
}
```

- `field` is `authDomain` (the From domain Cloudflare's verdict authenticates,
  the [rule input](routing-shadow.md#cel-implementation-and-bounds)), `from`
  (the From address, or an SMS sender) or `to` (one To address, or the SMS line
  number). `value` is compared lowercase and exactly; `id` is lowercase letters,
  digits and `-`; `text` is one line of at most 500 characters. A policy has at
  most 64 notes with unique ids.
- The matched notes' texts follow the instructions in the system prompt, under
  `Sender notes for this email:` (or `SMS:`), in policy order. Mail content
  never enters the system prompt.
- `ignore` lists up to 8 reason codes (lowercase letters, digits and `_`, none
  of the six built-in ones, `spam` included, and none starting with `note_`). An
  `authDomain` value is ASCII (lowercase punycode for an internationalized
  domain), as `authDomain` is. The output schema of a call offers the built-in
  codes plus the codes of the matched `authDomain` notes, so the model cannot
  answer with another sender's code. Only an `authDomain` note may list codes,
  because From and To can be forged: a mail can close itself only when it is
  authenticated as the noted domain, and an SMS, which has no `authDomain`, is
  never closed by the classifier (item 12). A note trusts everyone who can send
  authenticated mail from its domain, so it should name a sender's own domain,
  not a shared mail provider's.
- An `ignore` answer the model marks `urgent` is never closed.
- The original of every mail that reaches the classifier is read for its sender
  signals, through the same cache as rules (`routing_auth_domains`). Once any
  note matches by `authDomain`, an original that cannot be read holds the mail
  as `auth_domain_unavailable`; otherwise the classifier then reads empty
  signals.
- A closing `ignore` is stored in the job as outcome `ignore` with
  `model_note_<reason>`; routing writes `done` with actor `model` and the note
  `sender note <id>` (see [mail state](mail-state.md#routing-closes-mail)).
- With `allowModelIgnore` off, every `ignore` answer but a spam answer under
  `allowSpamIgnore` is `leave`, so notes can be tried and the answers compared
  before the classifier closes anything (the rules page's evaluation step). The
  policy imported on 2026-12-12 has it on, when it had no effect: turn it off
  before adding the first note that lists codes, until that evaluation.
- **Expiry.** A note's optional `expiresAt` (`expires_at` in the MCP tools; a
  UTC instant in `toISOString` form,
  [fumi#500](https://github.com/risu729/fumi/issues/500), asked for by the owner
  on 2026-12-19 at 06:25 UTC with rule expiry) limits it to mail received before
  that instant, as for a
  [rule's expiry](routing-dispatch.md#changing-rules-over-mcp): for mail
  received at or after it, or whose receive time is unknown, the classifier
  neither reads its text nor offers its `ignore` codes, so it can no longer
  close mail. It is judged by the mail's own `received_at`, not by when the
  classifier runs: mail received just before the expiry and classified later
  (held by the budget or a model error) still reads the note, the same mail
  always reads the same notes, and a cached answer under the policy stays right.
  An expired note stays in the policy until a change removes it (a rollback can
  bring one back): `get_routing_policy` lists `expires_at` and `expired`, and
  `explain_routing` `expiring_sender_notes` lists the expiring notes of the
  policy that classified the mail, each with `applied`, while that policy is
  still the newest (classifications name a policy only by its hash). A new or
  changed expiry must be later than the change (`rule_expiry_past`, path
  `sender_notes`); a note may keep the expiry it has, passed or not. Stored as
  `routing_sender_notes.expires_at` (milliseconds, migration 0061); a note
  without one keeps the policy's hash. A Worker older than migration 0061 reads
  an expiring note as one that never expires and drops the expiry from any
  policy it writes: remove such notes before rolling back past it. The details
  are the agent's, not confirmed by the owner one by one.

## Changing the policy over MCP

The policy is read and changed with MCP tools that take the same
scopes as the rule tools (no new gate, per
[ADR 0003](adr/0003-signed-notification-webhooks.md), Consequences):

| Tool | Scopes | Does |
| --- | --- | --- |
| `get_routing_policy` | `mail:routing` | The newest policy (or `policy_id`) with all its fields and `policy_sha256` (the cache key), and the newest 20 policies (id, time, principal, operation, `rolled_back_to`) |
| `update_routing_policy` | `mail:routing`, `mail:routing:write` | A new policy with the given fields replaced and the rest kept |
| `rollback_routing_policy` | `mail:routing`, `mail:routing:write` | A new policy copied from `to_policy_id` |

- A write takes `expected_policy_id`, the newest id the caller read, and inserts
  the new row as id `expected + 1`. Another writer that came first makes the
  primary key refuse the insert: `configuration_conflict`, nothing written.
- The whole new policy is checked with the classifier's validator and the 64 KiB
  bound before it is written. An input error returns `invalid_arguments` with
  the input path, never the value; a policy over the bound returns
  `configuration_too_large`.
- A write that changes nothing returns `configuration_unchanged`; an unknown
  rollback target returns `policy_not_found`; with no policy stored at all,
  `configuration_absent`.
- When the insert fails, the tool reads the row at the id it tried to write: if
  it is its own (same principal, time, operation and content, so the error came
  after the commit) it reports success, otherwise `configuration_conflict` or
  `configuration_unavailable`.
- The next classification uses the new policy. Mail being classified while the
  change lands is held, and a later scheduled dispatch pass (every five minutes,
  three sources per pass) classifies it under the new policy; after a rollback
  within 15 minutes, mail held under the restored policy waits out that policy's
  model retry delay first. A rollback to an earlier policy has that policy's
  hash again, so classifications made under it are reused.
- Instructions must be well-formed Unicode (no lone surrogate), because D1 would
  store a replacement character and the stored policy would hash differently.
- `close_check_model` takes a model name, or `null` to ask no second model.
- `link_selection_enabled` can be set to `true` or `false`, which changes the
  hash; only a rollback returns it to unset.
- `sender_notes` replaces the whole list (`[]` removes every note); notes are
  kept by a change that leaves it out, and a rollback copies the target's notes.
  A note's `expires_at` that is not a real date is `invalid_arguments`, path
  `sender_notes`.
- Each write logs `event: "routing_policy_change"` with the operation, principal
  and the two policy ids; the instructions are never logged.

## Operator status and the notification gate

Only an authenticated `mail:routing` operator can read classification status.
The parent HTTP handler enforces origin and JWT authentication before this
route:

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/api/admin/routing/policy/status` | Counts by classification state/error and today's reserved model calls |

The notification gate holds a notification whose mail original changed after it
was resolved (`source_changed`) and otherwise allows it (`current_source`).

Case and acknowledgement context was removed on 2026-12-12 at 02:33 UTC (risu's
decision). Migration 0012 had added a `routing_context` table, written through
`GET`/`PUT /api/admin/routing/context/<mail_id>`, so that an outside case system
could suppress repeat notifications (`source_already_notified`,
`acknowledged_case`). No system ever wrote it, and production held 0 rows, so
those checks never ran. The per-mail state proposal (new, kept, done) takes over
the job of recording that nothing is left to do. Migration
`0040_drop_routing_context.sql` drops the empty table; it was applied only after
the Worker that no longer reads it was live.

## Validation and activation

Synthetic workerd tests cover provider boundaries, injection-shaped data,
malformed/refused output, budget/lease races, revocation, source integrity,
and historical suppression. Real model quality and
delivery are separate activation checks. Private policy compilation must retain
dated exception precedence, use the latest explicit instructions when old rules
conflict, and keep ambiguous cases for review. No private policy or real model
call is established by synthetic tests.

Primary references:
[Claude structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)
and
[Workers request redirect behavior](https://developers.cloudflare.com/workers/runtime-apis/request/).

## Offline comparison of abstention and closure

**Not adopted (owner, 2026-12-24 14:15 UTC).** Two proposals were tried and
closed: a model choosing between notifying, leaving and closing directly
([issue 493](https://github.com/risu729/fumi/issues/493)), and an explicit "not
enough information" answer in place of the confidence threshold
([issue 494](https://github.com/risu729/fumi/issues/494)). The classifier keeps
its reason codes, `minimumConfidence` and sender notes. Of what was tried, only
the [second model before closing](#second-model-before-closing) is in
production. This section records what was measured.

On 2026-12-21 at 14:39 UTC the owner approved a synthetic offline comparison of
both. It changed no deployed policy, provider, permission or stored outcome.

Run `mise run test -- test/routing-evaluation.test.ts`. The
[tests](../test/routing-evaluation.test.ts) pass 17 scripted responses through
the current `resolveRoutingPolicy` with synthetic D1 and R2 data, a 0.65
minimum, one authenticated digest note and spam closure enabled. They check
each baseline outcome used in the [comparison](../test/routing-evaluation.ts).
The same receipt-ordered cases have hand-written answers and reference labels
for two alternatives. These are deliberately constructed counterexamples.
No mail, provider, stronger model, live rule set or integration was queried.
The numbers measure the consequences of the scripts. They cannot estimate
model accuracy, real savings or production costs.

- **Direct.** A strict answer chooses `notify_now`, `leave_for_sweep`,
  `close_no_action` or `insufficient_information` with a bounded reason.
  Confidence and free text are invalid. An abstention is a completed answer
  that leaves work open. A malformed answer, timeout, HTTP failure or spent
  budget is a separate technical unknown. A missing contract date stays
  unresolved until an independently supplied fixture matches both contract
  and date. Replaying unchanged evidence takes no additional call.
- **Selective.** Only explicit ambiguity about an action or a proposed
  closure outside today's permissions can use a second scripted answer.
  A missing external fact never triggers one. The simulation charges each
  attempt against the available call count, limits each to 20 seconds and
  starts a second only with at least 25 seconds of the 45-second fallback
  remaining. A failed second opinion leaves the first abstention cached
  with its reason and a separate failure code. A changed source or policy
  invalidates the result.
- **Permissions.** Both alternatives project closure only for the synthetic
  authenticated digest and opted-in mail spam. The fixture's `notice` means
  exactly the digest's one allowed reason. An SMS stays open. The tests
  count every valid legacy `ignore` and each alternative's final
  `close_no_action` as a proposal before checking permissions. A security
  override, urgency or uncertainty can also block a legacy proposal. No
  alternative writes mail state, dispatches notifications, loads images or
  follows links.

| Script | Calls | Missed urgent | Unneeded alerts | Unsafe / proposed closes | Unsafe / permitted closes | Abstentions | Technical unknowns |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Current | 17 | 1 | 1 | 8 / 11 | 0 / 2 | 0 | 2 |
| Direct | 17 | 2 | 0 | 5 / 8 | 0 / 2 | 3 | 2 |
| Selective | 25 | 0 | 0 | 1 / 4 | 0 / 2 | 1 | 2 |

Automatically closing every valid legacy `ignore` would hide eight items
requiring attention. The current policy kept all eight open.

With one simulated second per first call and three per second opinion,
summed request time is 17, 17 and 41 seconds respectively. Selective review
adds eight second-opinion charges. All three spare the sweep two items under
the same permissions. The second opinion catches the payment and deadline
misses, but both answers would close a promotional lookalike requiring a
signed acceptance. **Broader closure fails the safety check.** The earlier
[wakeup comparison](routing-dispatch.md#production-notification-policy) and
[spam check](adr/0021-flag-and-close-spam.md#rollout-2026-12-12) also cannot
establish safety for arbitrary mail.

### Trial on stored live mail

The owner chose on 2026-12-24 at 04:05 UTC to try the proposals without changing
what production does. The trial replayed stored live mail instead of running
beside new mail, so that it could be compared with what later happened to each
mail. The route stays for trying another model or instructions.

`POST /api/admin/routing-compare` (`src/routing-compare.ts`), behind Access with
the `mail:routing` scope, takes up to 10 live mails and 3 models with the
instructions to try:

```json
{
  "mailIds": ["mail_…"],
  "models": ["claude-haiku-5-5"],
  "instructions": "Close only mail that …",
  "senderNotes": []
}
```

With `"policy": "live"` and no `senderNotes`, each model answers the
classifier's own question under the live policy, and the response holds the
`outcome` and `evidence_code` its answer would give, with the time but no
tokens. Each model has 20 seconds, more than a second model gets live. That
tries another model, such as a [second model](#second-model-before-closing),
before it is set. `instructions` beside it replace the live policy's own while
its sender notes and switches stay, which tries a change of the prompt before
`update_routing_policy`. Each answer is one model's own: list `closeCheckModel`
in `models` too, and count mail as closed only when both answer `ignore`. Only
this form also takes `smsIds` (`sms_…`, which need the `sms:read` scope), with
or without `mailIds` and at most 10 together; their answers are in `sms`, by
`sms_id`:

```json
{
  "smsIds": ["sms_…"],
  "models": ["claude-haiku-5-5"],
  "policy": "live",
  "instructions": "Judge \"today\" in JST …"
}
```

With `instructions` alone, each model reads what the classifier would have read
(the same body, bounds, `fumiChecks` and matching of sender notes, with the
receive time as the evaluation time) and answers with one decision and one of
its reasons:

| Decision | Reasons |
| --- | --- |
| `notify_now` | `security`, `deadline`, `schedule`, `payment`, `reply` |
| `leave_for_sweep` | `action`, `information`, `offer` |
| `close_no_action` | `promotion`, `acknowledgement`, `routine_notice`, `sender_note`, `spam` |
| `insufficient_information` | `ambiguous_action`, `missing_fact` |

The response holds, per mail and model, the decision and reason, or a fixed
code, with the time and tokens taken; never the mail or the model's text. A
reason of another decision is `model_invalid_answer`. The route decides nothing:
it reads no stored classifications, and writes no
classification, job, mail state, notification or model budget. Only the
sender-signal cache of rules (`routing_auth_domains`) can gain or refresh a row.
Its calls are billed to the classifier's credential and are not counted in
`maxCallsPerDay`, so the operator bounds the run.

#### Result, 2026-12-24

The replay covered the 586 live mails received from 2026-12-13 to 2026-12-24
that production's classifier had judged. The instructions were tuned over four
versions on the 293 mails received before 2026-12-19, then fixed before any
answer for the 293 later mails was requested. `claude-haiku-5-5` judged every
mail with the final version; `claude-opus-5-6` then judged only the 68 mails
Haiku proposed to close. Every request was answered in the contract.

| Final version | Production | Haiku | Haiku, closures confirmed by Opus |
| --- | --- | --- | --- |
| Tuning mails: notify / leave / close | 63 / 212 / 18 | 60 / 199 / 34 | 60 / 201 / 32 |
| Later mails: notify / leave / close | 54 / 197 / 42 | 64 / 195 / 34 | 64 / 197 / 32 |

- **Closures.** An agent read every proposed closure. On the later mails, Haiku
  closed one that offered a benefit the sender note tells it to keep, and
  repeated that answer in two of three more calls. Production had closed the
  same mail. The offer was only in the HTML part, which no model was shown
  ([cause](#second-model-before-closing)). Opus left it open each time, and none
  of the 64 closures it confirmed was found to be wrong. It also left open three
  harmless ones.
- **Little work is saved.** The 64 closures include only 18 mails that
  production left for the sweep, out of 409, and one that it notified. Haiku
  left 14 closed spam mails open. The sweep used six of the 18 to ask the owner
  whether to unsubscribe, which closing them would have prevented.
- **Notifications.** On the later mails Haiku raised 14 alerts that production
  did not, mostly confirmations of what the owner had just done, and left 4
  that production raised. One of those 4 asked for an answer within three days.
  No sign-in, password or payment alert was among them.
- **No useful abstention.** The final version never answered
  `insufficient_information`, so ambiguity never selected a second opinion.
- **Unstable answers.** Haiku closed 5 of 15 copies of one scam and left 10
  open. Between the last two versions, which differ in a few sentences, 13 of
  the 293 tuning decisions changed.
- **Latency and cost.** Median and 95th percentile: Haiku 2.1 and 4.1 seconds on
  the later mails, Opus 1.2 and 2.8 seconds. One pass of Haiku over 586 mails
  cost about $0.28 and the 68 Opus calls about $0.95 at list prices.

Opus also judged the 14 mails production had closed as spam and Haiku had left
open. It kept two open: an unsolicited seminar invitation, and a genuine message
from a service the owner uses, sent from that service's own domain. The second
is a false closure in production.

These patterns made earlier versions close mail wrongly:

- a notice that a message waits on a recruiting page, sent through a recruiting
  service's domain, was called spam;
- a support reply asking for details about the owner's own inquiry was called
  spam, as was the password for an attachment sent in another mail;
- a notice about the state of a trial the owner was running was called
  promotion.

The reference is weak: labels came from the notes the sweep left, which often
cover several mails, and from an agent's reading, not from the owner. That
agent had seen the subjects and notes of all 586 mails before writing the
instructions, so the later mails are not a blind holdout. Copies and threads
were not grouped, and unfamiliar senders were not reported separately.

**The replay does not support adoption.** The measured saving is small, the
extra alerts are a regression, and one of 34 closures of later mail was wrong. A
stronger model confirming closures is the part that helped, and the owner added
[that step](#second-model-before-closing) to production.

A new proposal of this kind would need what this trial lacked: labels from the
owner on mail nobody tuned on, with copies and threads kept together. An
abstention would also need its own check in
[remote images](../src/remote-image-gate.ts) and
[link downloads](../src/mail-link-downloads.ts), which an ordinary `leave` can
enable.
