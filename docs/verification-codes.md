# Verification codes

The owner's web client shows the verification code of a mail or SMS with a copy button
and pushes code mail to the owner's devices
([ADR 0011](adr/0011-verification-codes-in-the-web-client.md)).

## Status

| Part | State |
| --- | --- |
| Extractor `src/verification-code.ts` | implemented, tested on synthetic texts |
| D1 table `mail_previews` and Workflow step beside routing | implemented |
| Scheduled fill and backfill since 2026-11-11 | implemented; the backfill runs through the scheduled fill (owner approved it, 2026-12-11 03:34 UTC) |
| `code` on web client list rows | implemented ([web client: mail list](web-client.md#mail-list)) |
| `code` on the mail page | implemented ([web client: mail page](web-client.md#mail-page)) |
| Code expiry: read from the text, shown, hidden 12 hours later ([below](#expiry)) | implemented |
| `code` on SMS rows and the SMS page | implemented, read from the text at each request |
| Push for code mail | not yet (needs Web Push, phase 4 D) |
| `signIn.codes` of an exclusive owner offer ([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md)) | implemented ([sign-in offers](routing-dispatch.md#sign-in-offers)); Pateat's adopted manifest requests it in production since 2026-12-11 15:21 UTC |

## Extractor

`extractVerificationCode(subject, body)` returns `{value, display}` or `null`. For an
SMS the subject is empty. It examines the first 300 characters of the subject and the
first 3,500 of the body; HTML-only mail is passed through `htmlToText` first. Mail and
SMS text is untrusted, so far candidate pairs are skipped before any other work, and a
call stays far below a second even on long text.

1. The subject or the first 800 body characters must name a code: `認証コード`,
   `確認コード`, `検証コード`, `ワンタイムパスワード`, `セキュリティコード`,
   `verification code`, `one-time code`, `sign-in code`, `passcode`, `OTP` and similar.
   `確認番号`, `confirmation code`, `access code`, `your code` and `code:` also name
   booking or coupon numbers, so they count only with a typing or expiry cue (`入力`,
   `有効期限`, `expire`, `enter the code`, `ログイン`, `do not share`, ...).
2. Subjects of notices about codes ("recovery codes were viewed",
   "2段階認証が設定されました") give no code, and so does text with signs of joining a
   meeting (`meeting ID`, `join the meeting`, `ミーティングID`, `会議に参加`), whose
   passcode is not a sign-in code.
3. Candidates are digit groups (`123 456`, `1234-5678`), 4 to 10 digits, either with an
   optional short letter prefix (`L-236213`), letter groups such as `ABC-D1E`, and 5 to
   10 letters and digits with at least one of each (`VXN4Y67L`, `t7YbVQ`). Times
   (`12:30`), amounts (`¥3000`, `1,234`), counts (`3200件`), longer digit runs
   (`03 1234 5678`), toll-free numbers (`0120123456`) and user names such as `abc123`
   are never candidates. A number labelled as something else is skipped: card approval,
   member, account, booking, order, ticket, case and inquiry numbers, `#123`, card
   endings (`末尾`, `ending`), postal codes (`〒`, `postal code`) and numbers after
   `tel` or `電話`. A year or a date counts only right after a code label
   (`認証コード：1987`).
4. Ranks, strongest first: in the subject (or an SMS's first line), right after the code
   word or linked to it by a verb (`482913 is your code`, `認証コードは482913です`);
   right after a label in the body (`認証コード：482913`,
   `【ワンタイムパスワード】 482913`); alone on its own line near the code word; in the
   same body sentence (`Your code is 482913.`). A bare `code` and the booking-like words
   of step 1 rank one lower. Subject and body compete on rank, and different values at
   the best rank give `null`. When the best candidates all come from booking-like words,
   another value from a code word ranked at most one lower also gives `null`.
5. `value` drops digit-group separators and a letter prefix: `L-236213` copies `236213`
   (one bank's mail says to type the digits only; for other senders' prefixes, such as
   `M-` or four lower-case letters, this is unverified).

`VERIFICATION_CODE_VERSION` changes with the patterns, the expiry patterns
([below](#expiry)) included; 2 added them.

## Expiry

The owner asked on 2026-12-12 05:33 UTC that codes expire like sign-in links, and at
05:34 UTC that an expired code or link stay shown as expired for 12 hours. The web
client shows a code until it stops working, then for 12 hours as expired without Copy,
then not at all. The mail keeps its text: only the code's chip and line go.

`codeExpiresAt(subject, text, receivedAt)` (`src/code-expiry.ts`) reads when the code
stops working from the first 8,000 characters of the subject and the text (for
HTML-only mail, the HTML's text), with fixed patterns:

- A lifetime, by the sign-in link patterns
  ([sign-in links](sign-in-links.md#in-the-web-client)): "Your code will expire in 10
  minutes", "It expires in 15 minutes.", "The code will only work for 10 minutes",
  "valid within 5 minutes", `有効期限は10分です`, `有効期限は発行から2分間です`,
  `このワンタイム パスワードは 10 分後に使えなくなります`,
  `10分間の有効期限を設けています`, `30分以内にご入力ください`. Unlike a link's, the
  sentence need not name the code, since code mail often says "It expires in 15
  minutes." alone; a sentence that names a link, a coupon, an offer, points, a delivery,
  support or `窓口` is skipped, and so is a clause about another period (`if`, `場合`,
  `再発行`, a new code). "This code expires after 10 minutes or if you request a new
  code" ends its clause at "or".
- A time of day after a Japanese expiry label, read as Japan time:
  `有効期限：2026/11/12 18:49:37`, `有効期間： 11月12日17時19分まで`,
  `[有効期限] 12/07 04:56`, or the label alone on its line with the time on the next.
  Without a year, the year nearest receipt (so `1月1日 00:10` in a mail of 31 December
  is the next year's). A time more than 10 minutes before receipt is a misreading or a
  code already dead and is skipped, and so is one more than 25 hours after receipt,
  which is about something else (a gift card, a password).

The earliest wins, at most 24 hours after receipt. When the text states none, the code
is taken to expire 30 minutes after receipt and the page says it has likely expired
(grey, not red): this, and the same for sign-in links without a stated lifetime, is
the agent's reading, pending the owner's answer.

Measured 2026-12-12 on the 188 stored codes (live mail of 2026-11-11 to 2026-12-12): 135
state an expiry (2 minutes to 48 hours, read as 24), 53 do not (X, Slack, Luma,
ゆうちょ銀行's `一定時間経過後`, and others). No reading was wrong when checked against
the texts; the time-of-day forms are from MUFG, JR West, NTT docomo and one more
sender.

## Storage

`src/mail-preview.ts` keeps one `mail_previews` row (migration `0033`) per live
(`email_routing`) original:

```json
{
  "raw_key": "ingest/2026-12-11/<uuid>/raw.eml",
  "manifest_key": "<the MIME extraction it was built from>",
  "extractor_version": 2,
  "preview": "Your verification code is 482913. It expires in 10 minutes.",
  "code_value": "482913",
  "code_display": "482913",
  "code_expires_at": 1796972760000,
  "code_lifetime_stated": 1
}
```

`code_expires_at` (migration `0043`, epoch milliseconds) is receipt plus the stated
lifetime, or plus 30 minutes with `code_lifetime_stated` 0; both are null without a
code, and on rows built before the migration, which readers take as receipt plus 30
minutes. Nothing clears a stored code at expiry: the text and the preview hold it
anyway, and readers apply the time themselves.

- **Source.** The first 21,000 bytes of the text part (the 7,000 UTF-16 units the
  extractor reads before normalizing, at up to 3 bytes each), or, for HTML-only mail,
  the first 512 KiB of the HTML part through `htmlToText`. `preview` is its first 160
  characters with whitespace runs collapsed. A row is written only while the extraction
  it was built from is current. When the body object is missing, the row has a null
  `preview` and no code, and no pass reads it again until the extraction or the
  patterns change.
- **Workflow step.** `extract-preview-v1` runs at the same time as `dispatch-routing-v1`
  (`Promise.all`, each with its own catch), so the code does not wait for the classifier
  and the notification webhook, and a preview failure cannot delay a notification
  ([ADR 0011](adr/0011-verification-codes-in-the-web-client.md), changed 2026-12-11).
  The preview step retries twice (5 s, then 10 s), returns only `{status}`, and a
  failure only logs `{"event":"mail_preview","status":"deferred"}`. The reply-link step
  `link-replies-v1` ([web client: conversation](web-client.md#conversation)) follows
  both, then lexical indexing. The sign-in link step `sign-in-link-v1`
  ([sign-in links](sign-in-links.md#storage)) runs beside these two.
- **Scheduled fill.** `repairMailPreviews` runs every five minutes on the
  [scan cadence](processing-workflows.md#scheduled-scan-cadence) under the name
  `mail_previews`, newest mail first, 50 rows a run. It builds rows that are missing for
  mail received since 2026-11-11 00:00 UTC (the approved backfill; about 2,400 rows, so
  the backfill takes about four hours), rows built from another extraction, and, for
  mail of the last 7 days, rows built by an older `VERIFICATION_CODE_VERSION`. A new
  version changes the scan fingerprint, so the next pass is full. A full pass walks the
  `email_routing` sources through the `archive_sources_search_kind_order` index (named
  with `INDEXED BY`), a cheap pass only the new rowid window; neither reads imported
  mail. A transient error
  keeps the scan open. It reads only stored derivatives and sends nothing.
- **Readers.** The web client's list rows read `preview` and `code`
  ([web client](web-client.md#mail-list)), and the mail page reads `code`
  ([web client](web-client.md#mail-page)), each with `expiresAt`, `stated` and
  `expired` as of the request and no code once 12 hours past its expiry. An SMS's code
  and expiry are read from its text at the time of the request. A reader needs
  `mail:read` and takes only a row whose `manifest_key` names the current extraction
  (`CURRENT_EXTRACTION_SQL`): a row stays behind when its extraction later stops being
  current. MCP tools do not return them.

## Evaluation

On the live mail of 2026-11-11 00:07 to 2026-12-11 03:18 UTC (2,357 messages; text from
the first body search chunk, HTML-only mail through `htmlToText`), the extractor found
170 codes from 61 senders, 54 of them in HTML-only mail. Each was checked by hand and
none was wrong. It missed 7 mails from one sender whose code is pictures named in words,
which cannot be typed. The patterns were tuned on the same month, so a new sender's
format can be missed. The one stored SMS (a login code) was found. The evaluation data
stays private.
