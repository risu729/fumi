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
   [link downloads](link-downloads.md)): `https:`, no port other than 443, a host that
   the link policy's `isBlockedHostname` accepts, and at most 2,048 characters.
3. **Token.** A percent-decoded path segment or query value has a run of 16 or more
   letters, digits, `-` and `_` with both letters and digits. A token only in the
   fragment is dropped with the fragment.
4. **Sign-in label or path.** A label, after NFKC, lowercasing and trimming spaces,
   arrows, dashes, colons, `!`, `.` and `。`, is exactly a sign-in phrase (`sign in`,
   `log in`, `sign in now`, `sign in to <name>` and `log in to <name>` with a name of at
   most 41 characters, `use this link`, `ログイン`, `サインイン`, `ログインする`,
   `ログインはこちら`, `こちらからログイン`, ...), or a path segment is exactly,
   ignoring case, `login`, `log-in`, `signin`, `sign-in`, `sign_in`, `magic`,
   `magic_link(s)`, `magic-link(s)`, `magiclink`, `callback`, `otp` or `passwordless`.
5. **No exclusion.** Neither a label nor the whole path and query contains a stem of
   `SIGN_IN_EXCLUSION_STEMS`, after percent-decoding at least four times (path and
   query), NFKC, lowercasing and removing everything but letters, digits, kana and CJK
   ideographs ("This wasn't me" becomes `thiswasntme`). The stems are every stem of the
   link policy's `ACTION_STEMS` and reset, password, freeze, lock, "not me", "not you",
   "wasn't", report, cancel, delete, deny, reject, revoke, disable, remove, logout,
   approve, allow, authorize, consent, invite, join, settings, preferences, privacy,
   help, FAQ, terms, legal, support, secure, trust, "it was me", "it's me", "didn't",
   and Japanese words for cancelling, deleting, freezing, locking, resetting, passwords,
   unsubscribing, approving, allowing, denying, stopping, disabling, signing out, "not
   me", identity checks (`本人`, `確認`), consent, invitations, joining, settings, help,
   reporting, support, terms and privacy. Tokens are not removed first: a word glued to
   a token (`deny-<token>`) must not hide. A random token spells a stem only rarely, and
   such a link is then not offered, which is the safe side. The host is not checked, as
   in the link policy.
6. **At most three** distinct links: HTML hyperlinks first, then URLs written in the
   text part, each in document order. Only the first 512 KiB of each part is examined.

The labels of an HTML link are the text of its `<a>` element (tags and comments
removed), the `alt` of each image inside it, and its own `alt`, `aria-label` and
`title`, each with character references decoded (named references that the attribute
decoder does not know, such as `&rsquo;`, are dropped) and whitespace collapsed. A link
whose labels cannot be read is refused: no `</a>` within 4,096 characters of the start
tag, a `<` left over from a broken tag, or a label over 4,096 characters. A URL written
in text has as labels the rest of its line and the two nearest non-empty lines before
it, and is refused when one of them is over 4,096 characters. Every label must pass rule
5, and any can pass rule 4. Labels are read only for a URL that passes rules 2, 3 and 5.

The result is `{url, host}`, with `host` the URL's hostname without a trailing dot.

Links come from mail only. An SMS sender is unauthenticated, so there is no domain to
check a link against.

## Evaluation

The rule was evaluated before approval over the live mail of 2026-11-11 to 2026-12-11
whose subject passes rule 1 (521 of 2,361 mails): 11 genuine sign-in links, 1 doubtful
(an unlabelled sign-in page link in a code mail) and no destructive link. The evidence
and the script stay private.
