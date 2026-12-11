# Verification codes

The owner's web client shows the verification code of a mail or SMS with a copy button
and pushes code mail to the owner's devices
([ADR 0011](adr/0011-verification-codes-in-the-web-client.md)).

## Status

| Part | State |
| --- | --- |
| Extractor `src/verification-code.ts` | implemented, tested on synthetic texts |
| D1 table and Workflow step after routing | not yet |
| Scheduled fill and backfill since 2026-11-11 | not yet (owner approved the backfill, 2026-12-11 03:34 UTC) |
| `code` on web client list rows, mail page and SMS rows | not yet (phase 4) |
| Push for code mail | not yet (needs Web Push, phase 4 D) |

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

`VERIFICATION_CODE_VERSION` changes with the patterns.

## Evaluation

On the live mail of 2026-11-11 00:07 to 2026-12-11 03:18 UTC (2,357 messages; text from
the first body search chunk, HTML-only mail through `htmlToText`), the extractor found
170 codes from 61 senders, 54 of them in HTML-only mail. Each was checked by hand and
none was wrong. It missed 7 mails from one sender whose code is pictures named in words,
which cannot be typed. The patterns were tuned on the same month, so a new sender's
format can be missed. The one stored SMS (a login code) was found. The evaluation data
stays private.
