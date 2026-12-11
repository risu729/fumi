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
account-freeze link or an "approve this sign-in" link next to a sign-in code. A URL is a
sign-in link when all of these hold:

1. **Subject.** The subject (NFKC) has `sign in`, `sign-in`, `signin`, `log in`,
   `log-in`, `login`, `ログイン`, `サインイン`, `magic link`, `verification`, `認証`,
   `code` or `コード`. Otherwise the mail has no sign-in links.
2. **Destination.** After normalization (userinfo and fragment dropped, as in
   [link downloads](link-downloads.md)): `https:`, no explicit port, a host that the
   link policy's `isBlockedHostname` accepts, and at most 2,048 characters.
3. **Token.** A path segment or query value of 16 or more characters with both letters
   and digits. A token only in the fragment is dropped with the fragment.
4. **Sign-in label or path.** The label, after NFKC, lowercasing and trimming arrows,
   dashes and closing punctuation, is exactly a sign-in phrase (`sign in`, `log in`,
   `sign in to <name>`, `log in to <name>`, `use this link`, `ログイン`, `サインイン`,
   `ログインする`, `ログインはこちら`, `こちらからログイン`, ...), or a non-token path
   segment is exactly `login`, `log-in`, `signin`, `sign-in`, `sign_in`, `magic`,
   `magic_links`, `magiclink`, `callback`, `otp` or `passwordless`.
5. **No exclusion.** Neither the label nor the path and query with token values removed
   contains a stem of `SIGN_IN_EXCLUSION_STEMS`, after percent-decoding up to four times
   (path and query), NFKC, lowercasing and removing everything but letters, digits, kana
   and CJK ideographs ("This wasn't me" becomes `thiswasntme`). The stems are every stem
   of the link policy's `ACTION_STEMS` and reset, password, freeze, lock, "not me",
   report, cancel, delete, deny, reject, revoke, disable, remove, logout, approve,
   allow, authorize, consent, invite, join, settings, preferences, privacy, help, FAQ,
   terms, legal, support, secure and their Japanese equivalents. Token values are
   removed first because a random token can spell a stem by chance. The host is not
   checked, as in the link policy.
6. **At most three** distinct links: HTML hyperlinks first, then URLs written in the
   text part, each in document order.

The label of an HTML link is the text of its `<a>` element (tags removed, character
references decoded, whitespace collapsed, within 4,096 characters of the start tag) or
an `<area>` element's `alt`. A URL written in text has two labels: the rest of its line
and the nearest non-empty line before it; both must pass rule 5 and either can pass rule
4.

Links come from mail only. An SMS sender is unauthenticated, so there is no domain to
check a link against.

## Evaluation

The rule was evaluated before approval over the live mail of 2026-11-11 to 2026-12-11
whose subject passes rule 1 (521 of 2,361 mails): 11 genuine sign-in links, 1 doubtful
(an unlabelled sign-in page link in a code mail) and no destructive link. The evidence
and the script stay private.
