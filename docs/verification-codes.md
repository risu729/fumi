# Verification codes

The owner's web client shows the verification code of a mail or SMS with a copy
button and pushes code mail to the owner's devices
([ADR 0011](adr/0011-verification-codes-in-the-web-client.md)).

## Status

| Part | State |
| --- | --- |
| Extractor `src/extraction/verification-code.ts` | implemented, tested on synthetic texts |
| D1 table `mail_previews` and Workflow step beside routing | implemented |
| Scheduled fill and backfill since 2026-11-11 | implemented; the backfill runs through the scheduled fill (owner approved it, 2026-12-11 03:34 UTC) |
| `code` with a copy button at the top of To do | implemented ([web client: To do](web-client.md#to-do)); on every row of the list until 2026-12-24 |
| `code` on the mail page | implemented ([web client: mail page](web-client.md#mail-page)) |
| Code expiry: read from the text, shown, hidden 12 hours later ([below](#expiry)) | implemented |
| `code` on SMS rows and the SMS page | implemented, stored with the SMS since 2027-01-02 |
| Push for code mail ([below](#push)) | implemented (ADR 0017 item 15); sign-in links push the same way, and so does mail a rule with `push` decides (item 16); the classifier's security alerts do not (owner, 2026-12-12) |
| `signIn.codes` of an exclusive owner offer ([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md)) | implemented ([sign-in offers](routing-dispatch.md#sign-in-offers)); Pateat's adopted manifest requests it in production since 2026-12-11 15:21 UTC |

## Extractor

`extractVerificationCode(subject, body, channel)` returns `{value, display}` or
`null`. The channel defaults to `mail`. SMS callers pass an empty subject and
`sms` so the extractor can distinguish an SMS from mail without a subject.
It examines the first 300 characters of the subject and the first 3,500 of
the body. HTML-only mail is passed through
`htmlToText` first. Mail and SMS text is untrusted, so far candidate pairs are
skipped before any other work, and a call stays far below a second even on long
text.

1. The subject or the first 800 body characters must name a code: `認証コード`,
   `確認コード`, `検証コード`, `ワンタイムパスワード`, `セキュリティコード`,
   `verification code`, `one-time code`, `sign-in code`, `passcode`, `OTP` and
   similar. `確認番号`, `confirmation code`, `access code`, `your code` and
   `code:` also name booking or coupon numbers, so they count only with a typing
   or expiry cue (`入力`, `有効期限`, `expire`, `enter the code`, `ログイン`,
   `do not share`, ...).
2. Subjects of notices about codes ("recovery codes were viewed",
   "2段階認証が設定されました") give no code, and so does text with signs of
   joining a meeting (`meeting ID`, `join the meeting`, `ミーティングID`,
   `会議に参加`), whose passcode is not a sign-in code.
3. Candidates are digit groups (`123 456`, `1234-5678`), 4 to 10 digits, either
   with an optional short letter prefix (`L-236213`), two groups of three
   capital letters or digits (`ABC-D1E`, `7AB-C2D`), and 5 to 10 letters and
   digits with at least one of each (`VXN4Y67L`, `t7YbVQ`). Times (`12:30`),
   amounts (`¥3000`, `1,234`), counts (`3200件`), longer digit runs
   (`03 1234 5678`), toll-free numbers (`0120123456`) and user names such as
   `abc123` are never candidates. A number labelled as something else is
   skipped: card approval, member, account, booking, order, ticket, case and
   inquiry numbers, `#123`, card endings (`末尾`, `ending`), postal codes (`〒`,
   `postal code`) and numbers after `tel` or `電話`. A year or a date counts
   only right after a code label (`認証コード：1987`).
4. Ranks, strongest first: in the subject (or an SMS's first line), right after
   the code word or linked to it by a verb (`482913 is your code`,
   `認証コードは482913です`); right after a label in the body
   (`認証コード：482913`, `【ワンタイムパスワード】 482913`); alone on its own
   line near the code word; in the same body sentence (`Your code is 482913.`).
   A bare `code` and the booking-like words of step 1 rank one lower. Subject
   and body compete on rank, and different values at the best rank give `null`.
   When the best candidates all come from booking-like words, another value from
   a code word ranked at most one lower also gives `null`. A group with a digit
   in its first half (`7AB-C2D`) alone on its line looks like a product name
   (`PS5-PRO`), so it counts only when there is no other candidate.
5. `value` drops digit-group separators and a letter prefix: `L-236213` copies
   `236213` (one bank's mail says to type the digits only; for other senders'
   prefixes, such as `M-` or four lower-case letters, this is unverified).

A separate pattern recognizes a single `パスワード` field at the start of a
line. It reads only the digits immediately after the label.

- Mail needs `ワンタイムパスワード` in the subject and eight digits ending
  the field's line. A merchant name can appear on a preceding line.
  This pattern skips subjects starting with `Re:`, `Fw:`, `Fwd:`, `返信:`
  or `転送:` because converting quoted HTML to text can put an old password
  field on a line of its own. Other code patterns still apply.
- SMS needs the field and its six digits within the first 800 characters.
  A transaction amount (including zero) with `金額` or a yen currency marker,
  then a labelled merchant such as `加盟店` or `ご利用先`, must follow.

The pattern excludes password and account change notices. If a separate
code conflicts or is ambiguous, the client shows no code. The usual expiry
and copy rules apply.

`subjectNamesCode(subject)` tells whether a mail's subject names a one-time code
at all, for mail in which no code is found
([sign-in offers](routing-dispatch.md#sign-in-offers)). It takes the words of
step 1 that count alone (`ワンタイムパスワード`, `verification code`, not
`confirmation code`) and refuses replies, forwards and the notices and meetings
of step 2, also when a remark in parentheses splits the notice's words
(`パスコード登録(変更)完了のお知らせ`). The web client does not use it, and it
changes no stored result.

`VERIFICATION_CODE_VERSION` changes with the patterns, including
[expiry](#expiry) in version 2, the Japanese password field in version 3 and
groups with a digit in the first half (`7AB-C2D`) in version 4.

## Expiry

The owner asked on 2026-12-12 05:33 UTC that codes expire like sign-in links,
and at 05:34 UTC that an expired code or link stay shown as expired for 12
hours. The web client shows a code until it stops working, then for 12 hours as
expired without Copy on the mail's page, then not at all;
[To do](web-client.md#to-do) shows only those that work. The mail keeps its
text: only the code's line goes.

`codeExpiresAt(subject, text, receivedAt)` (`src/extraction/code-expiry.ts`)
reads when the code stops working from the first 8,000 characters of the subject
and the text (for HTML-only mail, the HTML's text), with fixed patterns:

- A lifetime, by the sign-in link patterns
  ([sign-in links](sign-in-links.md#in-the-web-client)): "Your code will expire
  in 10 minutes", "It expires in 15 minutes.", "The code will only work for 10
  minutes", "valid within 5 minutes", `有効期限は10分です`,
  `有効期限は発行から2分間です`,
  `このワンタイム パスワードは 10 分後に使えなくなります`,
  `10分間の有効期限を設けています`, `30分以内にご入力ください`. Unlike a link's,
  the sentence need not name the code, since code mail often says "It expires in
  15 minutes." alone; a sentence that names a link, a coupon, an offer, points,
  a delivery, support or `窓口` is skipped, and so is a clause about another
  period (`if`, `場合`, `再発行`, a new code). "This code expires after 10
  minutes or if you request a new code" ends its clause at "or".
- A time of day after a Japanese expiry label, read as Japan time:
  `有効期限：2026/11/12 18:49:37`, `有効期間： 11月12日17時19分まで`,
  `[有効期限] 12/07 04:56`, or the label alone on its line with the time on the
  next. Without a year, the year nearest receipt (so `1月1日 00:10` in a mail of
  31 December is the next year's). A time more than 10 minutes before receipt is
  a misreading or a code already dead and is skipped, and so is one more than 25
  hours after receipt, which is about something else (a gift card, a password).

The earliest wins, at most 24 hours after receipt. When the text states none,
the code is taken to expire 30 minutes after receipt and the page says it has
likely expired (grey, not red), for the same 12 hours, as are sign-in links
without a stated lifetime (owner, 2026-12-12 09:51 UTC).

Measured 2026-12-12 on the 188 stored codes (live mail of 2026-11-11 to
2026-12-12): 135 state an expiry (2 minutes to 48 hours, read as 24), 53 do not
(X, Slack, Luma, ゆうちょ銀行's `一定時間経過後`, and others). No reading was
wrong when checked against the texts; the time-of-day forms are from MUFG, JR
West, NTT docomo and one more sender.

## Storage

`src/processing/mail-preview.ts` keeps one `mail_previews` row (migration
`0033`) per live (`email_routing`) original:

```json
{
  "raw_key": "ingest/2026-12-11/<uuid>/raw.eml",
  "manifest_key": "<the MIME extraction it was built from>",
  "extractor_version": 4,
  "preview": "Your verification code is 482913. It expires in 10 minutes.",
  "code_value": "482913",
  "code_display": "482913",
  "code_expires_at": 1796972760000,
  "code_lifetime_stated": 1
}
```

`code_expires_at` (migration `0045`, epoch milliseconds) is receipt plus the
stated lifetime, or plus 30 minutes with `code_lifetime_stated` 0; both are null
without a code, and on rows built before the migration, which readers take as
receipt plus 30 minutes. Nothing clears a stored code at expiry: the text and
the preview hold it anyway, and readers apply the time themselves.

- **Source.** The first 21,000 bytes of the text part (the 7,000 UTF-16 units
  the extractor reads before normalizing, at up to 3 bytes each), or, for
  HTML-only mail, the first 512 KiB of the HTML part through `htmlToText`.
  `preview` is its first 160 characters with whitespace runs collapsed. A row is
  written only while the extraction it was built from is current. When the body
  object is missing, the row has a null `preview` and no code, and no pass reads
  it again until the extraction or the patterns change.
- **Workflow step.** `extract-preview-v1` runs at the same time as
  `dispatch-routing-v1` (`Promise.all`, each with its own catch), so the code
  does not wait for the classifier and the notification webhook, and a preview
  failure cannot delay a notification
  ([ADR 0011](adr/0011-verification-codes-in-the-web-client.md), changed
  2026-12-11). The preview step retries twice (5 s, then 10 s), returns only
  `{status}`, and a failure only logs
  `{"event":"mail_preview","status":"deferred"}`. The reply-link step
  `link-replies-v1` ([web client: conversation](web-client.md#conversation))
  follows both, then lexical indexing. The sign-in link step `sign-in-link-v1`
  ([sign-in links](sign-in-links.md#storage)) runs beside these two, and the
  [push](#push) follows the preview and the sign-in link, still beside routing.
- **Head start.** For most live mail the
  [head start](processing-workflows.md#head-start) (ADR 0029) has built the row
  before the Workflow starts, and its step answers `current`.
- **A failed step** is tried again by a
  [task](mail-tasks.md#a-stage-of-a-mail).
- **Scheduled fill.** `repairMailPreviews` runs in the hourly sweep, and in
  tasks every 15 seconds while it leaves rows, on the
  [scan cadence](processing-workflows.md#scheduled-scan-cadence) under the name
  `mail_previews`, newest mail first, 50 rows a run. It builds rows that are
  missing for mail received since 2026-11-11 00:00 UTC (the approved backfill),
  rows built from another extraction, and, for mail of the last 7 days, rows
  built by an older `VERIFICATION_CODE_VERSION`. A new version changes the scan
  fingerprint, so the next pass is full. A full pass walks the `email_routing`
  sources through the `archive_sources_search_kind_order` index (named with
  `INDEXED BY`), a cheap pass only the new rowid window; neither reads imported
  mail. A transient error keeps the scan open. It reads only stored derivatives
  and sends nothing.
- **SMS.** An SMS has a row too, with `manifest_key` `sms-v1`
  ([#788](https://github.com/risu729/fumi/issues/788)): its
  [ingest](sms.md#storage) writes it in the same batch as the `sms_messages`
  row, from the text there (`src/sms/sms-preview.ts`). The preview holds 300
  characters, as an SMS's row shows two lines. The scheduled fill adds a missing
  row of any age and rebuilds those of older patterns for the last 7 days
  (`sms` in its result).
- **Readers.** The web client's list rows read `preview` and `code`
  ([web client](web-client.md#mail-list)), and the mail page reads `code`
  ([web client](web-client.md#mail-page)), each with `expiresAt`, `stated` and
  `expired` as of the request and no code once 12 hours past its expiry. The
  rows and the page of an SMS read its stored row in the same way. A reader
  needs `mail:read` and takes only a row whose `manifest_key` names the current
  extraction (`CURRENT_EXTRACTION_SQL`): a row stays behind when its extraction
  later stops being current. MCP tools do not return them.

## Push

A new live mail is pushed to the owner's devices when a routing rule asks for
it: since 2026-12-12 (owner, 11:10–11:20 UTC) the code and sign-in-link push is
the live push-only rule `code-or-sign-in-link` (`hasCode || hasSignInLink`, rule
set 11, added 12:48 UTC), not fixed code
([ADR 0017](adr/0017-track-what-is-still-owed-on-each-mail.md) items 14 to 16 as
amended, [ADR 0011](adr/0011-verification-codes-in-the-web-client.md) decisions
4 and 5; [web client: notifications](web-client.md#notifications)).
It is the built-in plugin `web-push` ([plugins](plugins.md#built-in-plugins)):
`src/plugins/web-push.ts`, D1 `plugin_deliveries`. Without such a rule nothing
pushes.

- **First try.** The [head start](processing-workflows.md#head-start) (ADR 0029)
  pushes most mail before the Workflow starts, under the rules below. It asks
  once, after the owner's offer has ended, and leaves a mail whose owner has not
  answered, or whose code or link could not be read, to the Workflow.
- **When.** The Workflow steps `push-mail-v1-<round>` run once
  `extract-preview-v1` and `sign-in-link-v1` have ended, beside
  `dispatch-routing-v1`. A mail can push when it is a live (`email_routing`)
  original that may notify and it was received at most 10 minutes before the
  step. The step sets `hasCode` (a code that has not expired) and
  `hasSignInLink` (a sign-in link of the list's strict reading that has not
  expired, [sign-in links](sign-in-links.md#in-the-web-client)) for push-only
  rules. A mail with both pushes its code. SMS do not push: the phone shows them
  already.
- **Routing.** The step reads the owner lanes routing has written and evaluates
  the current rule set for the mail itself, in routing's order: an owner lane
  that answered `handled` (under any configuration, at ingress too) stops the
  push; an exclusive owner of the mail that has not answered yet (no lane, or
  `ready`, `sending`, `retry`, `uncertain` or `revoked`, which routing offers
  again) makes the step wait (3, 5, 10, 15 and 30 seconds) and ask again while a
  rule would push, unless routing has already decided the mail without it, and
  after the last wait the rules decide as if no owner held it; so does an offer
  still in flight to an owner the configuration no longer names; an owner that
  answered `not_applicable` or failed (`rejected` or `dead`,
  [owner failures](routing-dispatch.md#owner-failures)) passes the mail on. Then
  the deciding rule's `push`, or a matching push-only rule unless `ignore`
  without `push` decided the mail, pushes. The classifier is never consulted or
  waited for. Dispatch switched off routes nothing, so no owner holds the mail
  and the rules still decide; a configuration, metadata or authenticated domain
  that cannot be read or evaluated pushes nothing. Push never changes the mail's
  state. The step starts only once the sign-in-link step has ended, so a link
  step that keeps failing (up to about two and a half minutes of retries) delays
  the push of a code too, and nothing else in the Workflow waits for the push
  until its end.
- **Once.** The step claims the mail with its row in `plugin_deliveries` before
  sending, so a retry, a later round or a new processing attempt never pushes it
  again; then it records in `result_json` what it pushed (`reason`: `code`,
  `sign_in_link` or `rule`), how many subscriptions it sent to (`devices`) and
  how many the push service accepted (`accepted`). A copy of the same message
  (the same Message-ID with the same code or link, for example one delivered to
  two addresses, or relayed from Gmail) is pushed once: `dedupe_key` is the
  SHA-256 of the Message-ID, the kind (`code`, `sign_in_link` or `subject`) and
  the code, link or subject, unique when present. The table holds no sender, and
  the code or link only inside that hash (a code could be found from it by
  trying every value, as from `mail_previews` directly).
- **Rules with `push`.** A rule with `push: true`
  ([routing dispatch](routing-dispatch.md#changing-rules-over-mcp)) pushes the
  new mail it decides, with any outcome, `ignore` included, under the same
  steps, owner order, 10-minute window and once-per-mail record (`reason`
  `rule`, or `code` / `sign_in_link` when the mail has one). An owner that
  handled the mail stops it; one that failed (so routing notifies the failure,
  not the rule) stops the deciding rule's push, but a matching push-only rule
  still pushes. The text carries the code or link when the mail has one, with
  its lifetime as below; otherwise the subject (whitespace collapsed, control,
  direction and invisible characters removed, at most 120 characters,
  `(no subject)` when empty), kept by the push service for an hour. The message
  key then hashes the Message-ID, `subject` and the subject. The step reads the
  configuration only when the newest rule set has a rule with `push`.
- **Push-only rules.** A rule with `push: true` and no outcome pushes the mail
  it matches without deciding its outcome, unless `ignore` without `push`
  decided it (a rule's or the fallback's)
  ([routing dispatch](routing-dispatch.md#changing-rules-over-mcp)). For it,
  `hasCode` means an unexpired code and `hasSignInLink` the sign-in link, as the
  list shows them, which the push step sets from what it loaded. A rule with an
  outcome reads the [same fields](plugins.md#fields) without regard to expiry,
  so its decision does not depend on when it is made. The owner decided on
  2026-12-12 at 11:10–11:20 UTC that codes and links push through such a rule
  rather than fixed code (ADR 0017 item 15 as amended); the live rule
  `code-or-sign-in-link` (`hasCode || hasSignInLink`) is that rule.
- **No classifier push.** The classifier's `security_alert` does not push: it is
  always `notify` and urgent, so the Grok bot already warns the owner (owner,
  2026-12-12 11:10 UTC, amending ADR 0017 item 16).
- **Notification.**
  `{"title":"sender@example.com","body":"Code 482 913","path":"/m/mail_<id>?copy=code","tag":"from:sender@example.com","copy":"code"}`
  for a code (the From address, at most 120 characters, and the code as the list
  displays it), and
  `{"title":"sender@example.com","body":"Sign-in link · app.example.com","path":"/m/mail_<id>","tag":"from:sender@example.com"}`
  for a link: its host, never the URL. A tap opens the mail page. The push
  service keeps it for an offline device until the code or link expires, at
  least 1 and at most 15 minutes.
- **Copy.** The owner asked for codes to copy from the notification (2026-12-18
  14:44 UTC). A web page's service worker cannot write the clipboard (Chromium
  exposes `navigator.clipboard` to extension service workers only), so nothing
  copies without opening fumi. Instead a tap on a code's notification, or its
  "Copy code" button, opens the mail page with `copy=code`, which copies the
  code as it opens ([web client: notifications](web-client.md#notifications)).
- **One per sender.** The `tag` is the From address in lower case (at most 254
  characters): a newer code or link from the same sender replaces the older
  notification on the device, which is spent or about to expire, and alerts
  again (2026-12-18, after three codes from one sender stacked up on the owner's
  phone). Only when Cloudflare's verdict at receipt authenticates the From
  domain (`authDomain`, read as routing reads it): an unauthenticated From may
  be forged, and would otherwise take a genuine code's notification away.
  Without that, without a From address, and for a rule's push of a subject,
  there is no tag and notifications stack. Two valid codes from one
  authenticated sender (two accounts) show as the newer one only.
- **Devices.** Every principal with a subscription whose grant in `MAIL_GRANTS`
  still includes `mail:read`; others get nothing. Without `WEB_PUSH_VAPID`
  nothing is sent and the row records 0 devices.
- **Failures.** Each round retries once after 5 seconds; a failure only logs
  `{"event":"mail_push","status":"deferred"}`, and nothing repairs it later: a
  code is worth minutes. A push service refusal is handled as for the test
  notification. Step state holds only `{status}`.

## Evaluation

On the live mail of 2026-11-11 00:07 to 2026-12-11 03:18 UTC (2,357 messages;
text from the first body search chunk, HTML-only mail through `htmlToText`), the
extractor found 170 codes from 61 senders, 54 of them in HTML-only mail. Each
was checked by hand and none was wrong. It missed 7 mails from one sender whose
code is pictures named in words, which cannot be typed. The patterns were tuned
on the same month, so a new sender's format can be missed. The one stored SMS (a
login code) was found. The evaluation data stays private.
