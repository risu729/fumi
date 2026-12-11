# Sign-in links

A sign-in link is a link that a sign-in mail asks the reader to open, such as
`https://app.example.com/auth?token=a1b2a1b2a1b2a1b2` behind "Sign in to Example".
Fumi finds such links so that an owner granted the `signIn` offer field can use them
([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md), decision 6). Codes
come from the [verification code](verification-codes.md) extractor instead.

Status: the extractor (`extractSignInLinks` in `src/sign-in-link.ts`) is implemented and
tested. No owner is offered its links yet: the `signIn` field, the DKIM
`authenticatedDomain` check it depends on, and the payload scrub come in later PRs (see
the [roadmap](roadmap.md)).

## Rule

Fixed rules only, no model. Fumi never requests a link: a GET can consume a one-time
token. The risk is offering the wrong link, such as a "This wasn't me" reset link, an
account-freeze link or an "approve this sign-in" link next to a sign-in code. So the
rule lists what a sign-in link looks like, and anything else is not offered. The rule is
stricter than decision 6 of the ADR as accepted; see its
[amendment](adr/0014-offer-sign-in-codes-and-links-to-pateat.md#amendment-2026-12-11-a-stricter-sign-in-link-rule-agent).

1. **Subject.** The subject (NFKC) has `sign in`, `sign-in`, `signin`, `log in`,
   `log-in`, `login`, `ログイン`, `サインイン`, `magic link`, `verification`, `認証`,
   `code` or `コード`. Otherwise the mail has no sign-in links.
2. **Destination.** After normalization (userinfo and fragment dropped, as in
   [link downloads](link-downloads.md)): `https:`, no port other than 443, a host that
   the link policy's `isBlockedHostname` accepts, and at most 2,048 characters.
3. **Token.** A percent-decoded path segment or query value has a run of 16 or more
   letters, digits, `-` and `_` with both letters and digits. A token only in the
   fragment is dropped with the fragment.
4. **No exclusion.** No exclusion stem appears in the whole path and query (tokens
   included, percent-decoded up to four times), in any label, or, for a URL written in
   text, in the lines around it (action stems only). Text is compared after removing
   Latin accents, NFKC, lowercasing and removing everything but letters, digits, kana
   and CJK ideographs ("This wasn't me" becomes `thiswasntme`); a label with a
   bidirectional control character counts as excluded.
   - Action stems (`SIGN_IN_ACTION_STEMS`): every stem of the link policy's
     `ACTION_STEMS`, and password, freeze, lock, report, cancel, delete, deny, reject,
     revoke, disable, remove, logout, approve, allow, authorize, consent, trust, invite,
     join, settings, preferences, privacy, help, FAQ, terms, legal, support, secure,
     stop, block, suspend, terminate, and Japanese words for the same.
   - Identity stems (`SIGN_IN_IDENTITY_STEMS`): "not me", "not you", "wasn't", "isn't",
     "was me", "it's me", "didn't", "not my", "recognize", `身に覚え`, `心当たり`,
     `覚えのない`, `本人`, `確認`, `私では`, `私です`. They are not checked in the lines
     around a text URL, where "If you didn't request this, ignore this mail" is
     ordinary.
   - A random token spells a stem only rarely (about 0.1% of 32-character tokens); such
     a link is then not offered, which is the safe side.
5. **Sign-in wording.** A label, after NFKC, lowercasing and trimming spaces, arrows,
   dashes, colons, `!`, `.` and `。`, is exactly a sign-in phrase (`sign in`, `log in`,
   `sign in now`, `sign in to <name>` and `log in to <name>` with a name of at most 41
   characters, `use this link`, `ログイン`, `サインイン`, `ログインする`,
   `ログインはこちら`, `こちらからログイン`, ...). Or every label is empty or neutral
   (`click here`, `here`, `continue`, `continue to <name>`, `open`, `link`, `こちら`,
   `ここをクリック`, a URL, ...) and either a path segment is exactly, ignoring case,
   `login`, `log-in`, `signin`, `sign-in`, `sign_in`, `magic`, `magic_link(s)`,
   `magic-link(s)`, `magiclink`, `callback`, `otp` or `passwordless`, or, for a URL
   written in text, the nearest non-empty line before it is a sign-in phrase ("Log
   in:").
6. **Occurrences.** A URL is offered when one of its occurrences passes rules 2 to 5
   and none is excluded by rule 4. A URL that appears as an HTML hyperlink is judged by
   its hyperlinks only, not by its occurrences in the text part.
7. **Limits.** At most three links, in the order they first appear (HTML hyperlinks
   first, then the text part). Only the first 512 KiB of each part and the first 64 URL
   occurrences are examined.

The labels of an HTML hyperlink are the text of its `<a>` element (comments and the
content of `script` and `style` left out), the `alt`, `aria-label`, `title` and `value`
of each element inside it, and its own, each with character references decoded (named
references with a semicolon that the attribute decoder does not know, such as `&rsquo;`,
are dropped) and whitespace collapsed. An `<area>` has only its own attributes. The tags
are read with the same tokenizer as [link downloads](link-downloads.md), so a `</a>`
inside an attribute value or a comment does not end the link. Labels that cannot be
read exclude the URL: no `</a>` within 4,096 characters of the start tag, a `title`,
`textarea`, `noscript` or other raw-text element inside, or a label over 4,096
characters. A URL written in text has as its label the rest of its own line, and as
context the two nearest non-empty lines before it and the nearest one after it; a line
over 4,096 characters excludes it. Labels are read only for a URL that passes rules 2
and 3 and the path and query part of rule 4.

The result is `{url, host}`, with `host` the URL's hostname without a trailing dot.

Links come from mail only. An SMS sender is unauthenticated, so there is no domain to
check a link against.

## Evaluation

Over the live mail of 2026-11-11 to 2026-12-11 whose subject passes rule 1 (521 of 2,361
mails), evaluated with this code on 2026-12-11: 7 genuine sign-in links (Cloudflare
Access callback, a `/login/<uuid>` link, a Stytch `magic_links/redirect`, three Firebase
email-link sign-ins, a `/signin/otp?token=` link), 1 doubtful (an unlabelled sign-in
page link in a code mail) and no destructive link. One sender's links (3 mails) labelled
"Confirm Login" are not offered, by design (see the ADR amendment). The evidence and the
script stay private.
