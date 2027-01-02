# Sign-in links

A sign-in link is a link that a sign-in mail asks the reader to open, such as
`https://app.example.com/auth?token=a1b2a1b2a1b2a1b2` behind "Sign in to
Example". Fumi finds such links so that an owner granted the `signIn` offer
field can use them
([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md), decision 6).
Codes come from the [verification code](verification-codes.md) extractor
instead.

Status: the extractor (`readSignInLinks` in `src/extraction/sign-in-link.ts`,
called only through the [one reading](plugins.md#fields)) is implemented and
tested, and its links are offered in the `signIn` field to an owner granted both
`signIn` and `authenticatedDomain`, only when the sender's domain is
authenticated and its passing signatures sign `To`
([sender authentication](dkim.md),
[sign-in offers](routing-dispatch.md#sign-in-offers)). No adopted owner manifest
requests the field in production yet.

## Rule

Fixed rules only, no model. Fumi never requests a link: a GET can consume a
one-time token. The risk is offering the wrong link, such as a "This wasn't me"
reset link, an account-freeze link or an "approve this sign-in" link next to a
sign-in code. So the rule lists what a sign-in link looks like, and anything
else is not offered. The rule is stricter than decision 6 of the ADR as
accepted; see its
[amendment](adr/0014-offer-sign-in-codes-and-links-to-pateat.md#amendment-2026-12-11-a-stricter-sign-in-link-rule-agent).

1. **Subject.** The subject (NFKC) has `sign in`, `sign-in`, `signin`, `log in`,
   `log-in`, `login`, `ログイン`, `サインイン`, `magic link`, `secure link`,
   `verification`, `認証`, `code`, `passcode`, `authcode` or `コード`, the
   English ones as whole words, also as "signing in", "log into", "sign-ins" or
   "codes" (not "encode", "Codex" or "designing"). A promo, promotional,
   promotion, coupon, discount, voucher, gift, referral or source code does not
   count, nor `コード` in `バーコード`, `レコード`, `エンコード`, `デコード`,
   `クーポンコード`, `プロモーションコード`, `コードレス` or `コードレビュー`.
   Otherwise the mail has no sign-in links. Neither has a mail whose subject
   reports a sign-in or an attempt at one (`SIGN_IN_NOTICES`): "New sign-in to
   Example" (but not "new sign-in request" or "requested"), "login attempt",
   "sign-in activity", "alert" or "detected", "successful login", "was used to
   sign in", "Did you just sign in", `ログイン通知`, `ログインのお知らせ`,
   `ログインがありました`, `新しい機器でのサインイン`, ... Nor one whose subject
   announces, asks for or reports a change to signing in
   (`SIGN_IN_ANNOUNCEMENT`): `二要素認証導入のお知らせ`,
   `パスキー（生体認証）登録完了のお知らせ`, `メールアドレス登録・認証のお願い`.
   "Log in to Example" in such a mail only opens the site. A first-login mail
   with such a subject (`初回ログイン設定のご案内`) is refused with them, on the
   safe side. A subject that reports a sign-in but also names a link, a URL or a
   code ("Login attempt: your code is 123456") is read as usual.
2. **Not another device's sign-in.** A link that approves a sign-in started on
   another device or browser looks exactly like a magic link: same label, same
   kind of path. So no cross-device stem may appear in the subject, the text of
   the HTML part (with the `alt`, `aria-label`, `title` and `value` of its
   elements) or the text part (`SIGN_IN_CROSS_DEVICE_STEMS`: device, browser,
   computer, new, another or other phone, new location, smart TV, your TV, the
   TV, your tablet, approve, "was this you", "is this you", "this is you", "this
   was you", "it was you", "was it you", "is it you", "was that you", "is that
   you", "are you trying", "someone is trying", `デバイス`, `端末`, `ブラウザ`,
   `スマートフォン`, `パソコン`, `テレビ`, `タブレット`, `承認`, `あなたによる`,
   `お客様による`), compared as in rule 6 (Slack's sentence, rule 6, is taken
   out first). Otherwise the mail has no sign-in links. This is checked last,
   only for a mail that would offer a link.
3. **Destination.** After normalization (userinfo and fragment dropped, as in
   [link downloads](link-downloads.md)): `https:`, no port other than 443, a
   host that the link policy's `isBlockedHostname` accepts, and at most 2,048
   characters.
4. **Token.** A percent-decoded path segment or query value has a run of 16 or
   more letters, digits, `-` and `_` with both letters and digits. When neither
   has one, the percent-decoded fragment may
   (`https://claude.ai/magic-link#<32 hex>:<20 hex>`): the offered URL then
   keeps its fragment, which rule 6 reads with the path and query. Otherwise the
   fragment is dropped.
5. **Sign-in label.** Each label is trimmed (NFKC, lowercase, and spaces,
   arrows, dashes, colons, `!`, `.` and `。` removed from both ends). One label
   is exactly a sign-in phrase: `sign in`, `log in`, `sign in now`,
   `log in now`, `use this link`, `ログイン`, `サインイン`, `ログインする`,
   `サインインする`, `ログインはこちら`, `こちらからログイン`, or
   `sign in to <name>` and `log in to <name>` where the name is one to four
   words of at most 41 characters that the subject has right after `to` or
   `for `, ending at a word boundary ("Sign in to Acme requested", "Your sign-in
   link for Acme"), or that a subject starting with `your` has right before
   `sign-in link`, `login link`, `sign-in code` or `login code`, ending there or
   at a colon ("Your Acme sign-in code", and "Log in to your customer portal"
   under "Your customer portal login link"; not a bare "your account").
   `confirm and sign in` and `confirm and log in` count only when the link
   stands in for typing the mail's code: the subject is
   `<name> confirmation code`, with or without the code, and Slack's sentence is
   beside the link (rule 6). "Confirm login" never counts. A name with `to`,
   `and` or a verb such as `pay`, `link`, `transfer` or `withdraw` is not a
   service name ("Log in to pay", "Log in to Acme to pay"). Every other label is
   a sign-in phrase too or neutral (`click here`, `here`, `continue`, `open`,
   `link`, `こちら`, `ここをクリック`, a URL, `continue to <name>` with the name
   as above, ...). A link labelled only "Click here", or an image without `alt`,
   is not offered, whatever its path says.
6. **No exclusion.** No exclusion stem appears in the whole path and query
   (tokens included, percent-decoded up to four times), in any label or image
   file name inside the link, or in the text around it: for an HTML hyperlink
   the last 200 characters of visible text before it and up to 200 characters
   after it, to the next block element (such as `<p>`, `<td>` or `<br>`) or
   hyperlink; for a URL written in text, the two nearest non-empty lines before
   it and the nearest one after it.
   - Action stems (`SIGN_IN_ACTION_STEMS`): every stem of the link policy's
     `ACTION_STEMS`, and password, frozen, freeze, lock, report, cancel, delete,
     deny, reject, revoke, disable, remove, logout, signout, logoff, signoff,
     recover, restore, unlink, destroy, remember, approve, allow, authorize,
     consent, trust, invite, join, settings, preferences, privacy, help, FAQ,
     terms, legal, support, secure, stop, block, suspend, terminate,
     termination, protect, suspicious, fraud, and Japanese words for the same
     (`不正`, `保護`, `解除`, `取り消`, `連携`, ...).
   - Identity stems (`SIGN_IN_IDENTITY_STEMS`): "not me", "not you", "wasn't",
     "isn't", "was me", "it's me", "was this you", "is this you", "this was
     you", "was it you", "is it you", "this is you", "it was you", "was that
     you", "is that you", "are you trying", "didn't", "did not", "not my",
     "recognize", `身に覚え`, `心当たり`, `覚えのない`, `本人`, `確認`,
     `私では`, `私です`, `ご自身`, `あなたですか`, `あなたでしょうか`,
     `あなたによる`, `お客様による`.
   - Text is compared after mapping Cyrillic, Greek and Armenian letters that
     look Latin to those letters, removing Latin accents, NFKC, lowercasing and
     removing everything but letters, digits, kana and CJK ideographs ("This
     wasn't me" becomes `thiswasntme`). Text with `&` is also compared with
     literal named references (`&rsquo;`) removed, with the HTML legacy
     references that a browser decodes without a semicolon removed (`Fr&shyeeze`
     reads "Freeze"), and with each named reference read as its first letter
     (`&eacute;` as `e`, `&fopf;` as `f`). A bidirectional control character
     counts as excluded.
   - The notice to ignore an unrequested mail is taken out of the text around a
     link first (`IGNORE_NOTICES`): "If you didn't request this email, you can
     safely ignore it.", "If you did not try to sign in to Example.com, please
     disregard this email.",
     `お心当たりがない場合は、このメールを破棄してください。` (owner, 2026-12-11
     16:18 UTC), also with "there's nothing to worry about" before the ignoring.
     Only the whole notice goes, and only when it says to ignore,
     disregard or delete the mail itself, with any apostrophe form (`'`, U+2018,
     U+2019, U+02BC, `&rsquo;`, `&#8217;`, ...) and across the context lines of
     a text part (a notice wrapped past the one line read after a text URL still
     refuses it): "If you didn't request this, reset your password" or "If you
     didn't request this, [Sign in]" still refuse the link.
   - Two sentences of genuine sign-in mail are taken out next, each only as a
     whole (owner, 2026-12-24 12:02 UTC). "Sign in with the secure link below"
     (Anthropic) right before the link, with its capital and not after a comma.
     And, around a `confirm and
     sign in` link only, Slack's "Here's your confirmation code. You can copy it
     into the open browser window or click the link below to confirm this email
     address." with the heading "Confirm your email address" above it. In any
     other sentence "secure", "confirm" and "browser" refuse the link as before.
   - A random token spells a stem only rarely (about 0.1% of 32-character
     tokens); such a link is then not offered.
7. **Occurrences.** A URL is offered when one of its occurrences passes rules 3
   to 6 and none is excluded by rule 6. Rule 6 is applied to every occurrence,
   offerable or not and with a token or not, and occurrences are matched by
   hostname without a trailing dot and percent-decoded, lowercased path (without
   trailing slashes) and query, whatever the scheme, port and fragment, so
   another spelling of an excluded URL is excluded too: "This wasn't me" on
   `/magic-link` refuses `/magic-link#<token>`. A kept fragment must read back
   exactly as written (`##<token>` is not offered). A URL that appears as an
   HTML hyperlink qualifies by its hyperlinks only; its occurrences in the text
   part can still exclude it.
8. **Limits.** At most three links, in the order they first appear (HTML
   hyperlinks first, then the text part). A mail with a subject over 1,024
   characters, a part over 512 KiB or more than 128 URL occurrences has no
   sign-in links: what is left unread could exclude a URL. So has a mail with a
   URL over 8,192 characters after normalization: it could be another spelling
   of an offerable URL.

The labels of an HTML hyperlink are the text of its `<a>` element (comments and
the content of `script` and `style` left out), the `alt`, `aria-label`, `title`
and `value` of each element inside it, and its own, each with character
references decoded and whitespace collapsed. Named references that the attribute
decoder does not know, such as `&rsquo;`, stay literal, so a label with one is
neither a sign-in phrase nor neutral. An `<area>` has only its own attributes.
The tags are read with the same tokenizer as
[link downloads](link-downloads.md), so a `</a>` inside an attribute value or a
comment does not end the link; another `<a>` does. Labels that cannot be read
exclude the URL: no `</a>` within 4,096 characters of the start tag, a `title`,
`textarea`, `noscript` or other raw-text element inside, or a label over 4,096
characters. The text before a hyperlink is the visible text of the whole part
read with the same tokenizer, with references decoded and whitespace collapsed,
so markup, indentation and `&nbsp;` spacers do not count against its 200
characters. A URL written in text has as its label the rest of its own line
("Sign in: <URL>"), without the brackets of "Sign in (<URL>)" (an image's
"[<URL>] Sign in" keeps them, and is no sign-in label); a label or
context line over 4,096 characters excludes it.

The result is `{url, host}`, with `host` the URL's hostname without a trailing
dot.

These rules lower the risk; they cannot remove it. A service can word an
approval mail in a way no list covers. So an owner granted `signIn` must open a
link only for a sign-in that it started itself, on that service, a few minutes
before the mail arrived, and must never open one for a mail it did not expect.

Links come from mail only. An SMS sender is unauthenticated, so there is no
domain to check a link against.

## In the web client

The owner asked (2026-12-11 16:03 UTC) that the web client let them open or copy
a sign-in link, and approved the design at 17:38 UTC (see the
[ADR 0014 amendment](adr/0014-offer-sign-in-codes-and-links-to-pateat.md#amendment-2026-12-11-sign-in-links-in-the-owners-web-client)).
`readSignInLinks` returns the strict `links` above and, for the mail page,
`candidates`:

```json
{
  "links": [],
  "candidates": [
    {
      "url": "https://app.example.com/login/a1a1a1a1a1a1a1a1a1a1",
      "host": "app.example.com",
      "label": "sign_in",
      "words": ["freeze"],
      "offered": false
    }
  ],
  "crossDevice": null
}
```

- A candidate is a URL that passes rules 1, 3, 4 and 8 and whose labels are a
  sign-in phrase or neutral (`label` `sign_in` or `neutral`: "Click here",
  `こちら`, the URL itself, a text URL alone on its line). Exclusion words in
  its URL or the text around it, and the mail-wide cross-device words, do not
  remove it: they are reported in `words` and `crossDevice` for the page to show
  as a warning (owner, 17:37 UTC: "the same after exclusion"). A URL that any
  occurrence labels with an exclusion word ("This wasn't me", "Reset your
  password"), with any other phrase ("Review activity", "Open in app"), or whose
  labels cannot be read (an image without alt text), is never a candidate,
  unless the strict rule offers it: every link in `links` is a candidate. A
  neutral label is itself a warning: the page says the link is not labelled as a
  sign-in.
- At most three, ranked: links the strict rule offers, then sign-in labels
  without warnings, then sign-in labels with warnings, then neutral labels.
  `offered` marks each candidate that is also in `links` (so up to three); it is
  `false` everywhere when the mail has cross-device wording.
- The strict `links` are what owners are offered. [To do](web-client.md#to-do)
  shows a link
  only when `links` has exactly one entry; that check is the caller's.

`linkLifetimeMinutes` (`src/extraction/link-expiry.ts`) reads how long the link
is valid from the first 8,000 characters of the text, with fixed patterns: "This
link expires in 10 minutes", "valid for 1 hour", `有効期限は30分`, `60分以内`.
Only a sentence that names the link (link, URL, button, `リンク`) counts, so
"Offer valid for 24 hours" or `24時間以内に発送` are not read, and a time of day
such as `18時30分` is not a lifetime. The expiry word and the amount must be in
one clause, and a clause about another period (the session after sign-in, a new
link, `場合`, `再発行`) is skipped: "If the link expires, request a new one
within 24 hours" states none. A mail that says "Click the link below. It expires
in 10 minutes." also states none, since the second sentence does not name the
link, and the link is then shown for 30 minutes. The shortest stated wins,
capped at 24 hours; `null` when the mail states none. It reads plain text: for a
mail with only an HTML part, the caller passes the HTML's text, not its markup.
The page shows a link until then, then for 12 hours as expired without Open or
Copy, then not at all; with no lifetime, the link is taken to expire 30 minutes
after receipt and is then shown as likely expired for the same 12 hours (owner,
2026-12-11 16:20 UTC; on 2026-12-12 05:34 UTC the owner asked for 12 hours of
the expired line, for codes and links alike, instead of 15 minutes, and at 09:51
UTC chose to show it for links without a stated lifetime too).

### Storage

Migration 0038 adds `mail_sign_in_links`, one row per live mail with a link the
mail page can show. The Workflow step `sign-in-link-v1`
(`src/processing/mail-sign-in-link.ts`) builds it at the same time as
`extract-preview-v1`, unless the
[head start](processing-workflows.md#head-start) already has:

1. Only mail whose subject passes rule 1 is read, and only until its longest
   possible display has passed. Both body parts are read whole, up to 512 Ki
   characters each; a larger part means no row, since what was left unread could
   hold a warning word.
2. `readSignInLinks` gives the candidates; without one there is no row.
3. [Sender authentication](dkim.md) (`senderAuthentication`: Cloudflare's
   verdict at receipt and the passing signatures' tags) reads the header of the
   original whose SHA-256 is the one routed; another object under the key gives
   no domain. A read that fails throws, and the step is tried again (4 retries
   from 10 s, about two and a half minutes); Cron does not build rows later.
4. The list's link (`link_url`, `link_host`) is stored only when `links` has
   exactly one entry, the From domain is authenticated with `signed` true, and
   the parsed `To` holds the address the mail was delivered to: the envelope
   recipient, or for mail Gmail relayed back, the Gmail address fumi forwards
   to. When `signed`, the passing signatures sign every `To` field, so that `To`
   is signed. A genuine sign-in mail for another account, forwarded to the owner
   with its signature intact, therefore gets no list button.
5. `expires_at` is receipt plus the stated lifetime, or plus 30 minutes, and
   `lifetime_stated` records which. A mail already past it keeps only what the
   expired line shows.
6. `offered` marks only the list's link; `addressed` records the `To` check for
   the page's warning. Fumi's own DKIM lookup was removed on 2026-12-12, and the
   obsolete `dkim_pending` column was dropped in migration `0071`
   ([#794](https://github.com/risu729/fumi/issues/794)).

The row also keeps the verified `domain` (or `NULL`), the candidates with their
URLs, the same without URLs for the expired line, and the cross-device word. The
hourly sweep (`scrubMailSignInLinks`) clears the URLs at `expires_at`, so at
most an hour after it, and deletes the row 12 hours later. Readers
(`src/extraction/sign-in-link-view.ts`) apply the same times and use a row only
while its `raw_sha256` is the source's, so nothing waits for the pass. They also
show a URL only when it starts with `https://`.

The web client's server functions return `signInLink` on list rows and `signIn`
on the mail page ([web client](web-client.md#mail-list)). MCP tools never return
these fields (they return the body, which holds the URL, as for any mail), and
logs, Workflow step state and pushes never carry a link: a push names only its
host
([verification codes: push](verification-codes.md#push)).

Status: extraction, lifetime, storage and the list and mail page UI
([web client](web-client.md#mail-list)) are implemented and tested.

## Evaluation

The rule, with the exclusion words reviewed as below, was run over the full HTML
and text of 1,602 archived mails (2026-12-24): the newest three of each of 902
kinds (sender domain and subject, digits ignored) among the 5,611 mails whose
subject had any sign-in or code wording, GitHub workflow results left out.
Strict links came from 50 mails, two of them wrong: an advertisement whose
subject has "encode", and an announcement of the kind
`二要素認証導入のお知らせ`, whose login buttons carry a tracking token. Whole
words and `SIGN_IN_ANNOUNCEMENT` refuse both. The other 48 mails, all genuine
sign-in mail, keep their links. Five kinds of genuine sign-in mail still get
none in the strict rule, only a link with a warning on the mail page: Medium and
one Cloudflare Access application (their mail says "browser"), Magic, Socket and
one whose path says `verify`.

After the exclusion words were reviewed against real mail (2026-12-24, owner
12:02 UTC), the old and new rules were compared over 180 mails, chosen to cover
as many senders and subjects as possible from 533 mails found by searching
subjects for sign-in, code, link and verification wording. The strict rule
offers a link in 15 mails instead of 10. The 5 added are genuine: a Slack
"Confirm and Sign In", two Stripe "Log in to your customer portal", a GeoGuessr
"Sign in to GeoGuessr" and an older Anthropic "Sign in to Claude.ai". No other
link is offered, and none was lost. Still refused on purpose: a Magic link (its
path and text say that it confirms a request made elsewhere), a Socket link (its
mail lists a device and its path says `verification`), a privacy-request login,
and every "This wasn't me", "Verify email" and "Confirm email" link. Of the 533
subjects, 149 report a finished sign-in; all 149 are such notices. Limits: 65 of
the 180 HTML parts were read only up to their first 16,000 characters, so words
after that were not seen.

After the secure-link, fragment and notice changes (2026-12-11, owner 16:18
UTC), over the live mail of 2026-11-11 to 2026-12-11 whose subject has sign-in,
link or code wording (557 mails), an approximation of the rule offers links in
17 mails: the 6 below, one more Cloudflare Access mail of 2026-12-11, and 10
Anthropic magic links (`claude.ai/magic-link#…`,
`platform.claude.com/magic-link#…`, subject "Your secure link to Claude is
here"), which every earlier version refused, and no other link.

Before those changes:

Over the live mail of 2026-11-11 to 2026-12-11 whose subject passes rule 1 (521
of 2,361 mails), evaluated on 2026-12-11 after each review. The final rule
offers 6 genuine sign-in links (Cloudflare Access callback, a `/login/<uuid>`
link, a Stytch `magic_links/redirect`, three Firebase email-link sign-ins) and
no other link. Every genuine link found by any version is labelled with a
sign-in phrase; none needed a neutral label. One more genuine link (a
`/signin/otp?token=` link) is refused by its surrounding text, and one sender's
links (3 mails) labelled "Confirm Login" are refused by design (see the ADR's
first and last amendments: Beem's confirms a login for the page that asked for
it). The evidence and the script stay private.
