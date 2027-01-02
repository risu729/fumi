# ADR 0014: Offer sign-in codes and links to Pateat, a second exclusive owner

Status: accepted by the owner on 2026-12-11. The owner asked at 03:38 UTC that
fumi offer email and SMS codes and emailed sign-in links to Pateat, the owner's
password-manager Worker, as a second exclusive owner beside Kogane's OTP owner,
building on the verification-code extractor ("Build on it; do not add a second
extractor") and keeping a link's URL secret ("offered only to an owner granted
the field, never logged, never in a notification"). A proposal reviewed twice by
independent subagents against the code went to the owner, who chose "go ahead
with the recommended options" at 04:38 UTC for what counts as a sign-in link,
how the sender's domain is authenticated and how long offered codes are stored.
For owner failures the owner decided at 04:38 UTC: "always notify when it fails,
Kogane included, but so that it is clear it failed; I can usually ignore those".
Implemented; decision 11's SMS latency was recorded on 2026-12-18 in
[plugins](../plugins.md). Pateat is adopted in production since 2026-12-11 15:21
UTC (after Kogane); it takes codes since its owner setting `FUMI_OWNER_ID` was
set at 15:34 UTC (see the [roadmap](../roadmap.md)). Amends
[ADR 0011](0011-verification-codes-in-the-web-client.md): codes are now offered
to owners granted the new field, and fumi now records an authenticated sender
domain. Amends [ADR 0012](0012-offer-exclusive-owners-at-ingress.md): an owner
that exhausts its retries no longer holds the mail silently; it is a failure and
is notified. Amended on 2026-12-11 by agents (not confirmed by the owner): a
stricter sign-in link rule, and sign-in offers only for fresh mail with a
recorded decline. Amended on 2026-12-12 by
[ADR 0017](0017-track-what-is-still-owed-on-each-mail.md): routing rules read
Cloudflare's DMARC result, by position, as the `authDomain` input. Amended on
2026-12-12 by the owner: fumi's own DKIM check is gone, and
`authenticatedDomain` and sign-in links read Cloudflare's verdict too. Amended
on 2026-12-24 by the owner: exclusion words are read in their phrases, and a
mail that reports a sign-in has no link. Amended on 2026-12-30 by the owner: a
mail whose subject names a code that fumi does not find is offered with empty
lists. Amended on 2026-12-31 by the owner
([#807](https://github.com/risu729/fumi/issues/807)): exclusive owner failures
no longer force an `owner_failed` notification; they fall through to ordinary
CEL rules and the classifier and are reported as Workers Logs / Workers Issues
errors. Since 2027-01-01 ([#799](https://github.com/risu729/fumi/issues/799)) no
unfinished row used `default` (decision 1), so it is removed: every RPC owner is
an entry of `FUMI_ROUTING_RPC_OWNERS`. Amended on 2027-01-02 by the owner
([#809](https://github.com/risu729/fumi/issues/809)): the code and the links are
read once, and matches may read that there are some.

Date: 2026-12-11

## Context

- Pateat (`pateat-api`, same Cloudflare account) recognizes a login page that
  asks for a code the site sent and stops there. The owner wants it to fill
  email and SMS codes and to open emailed sign-in links, with fumi as the
  source. Pateat builds its `FumiOffer` entrypoint after fumi's side is
  deployed.
- Only one RPC owner can be bound today: `ROUTING_DISPATCH_RPC`, mapped to the
  adapter reference `default`, held by Kogane.
- The owner loop already offers exclusive owners in priority order and moves to
  the next only on a durable `not_applicable`; a revoked adoption gets no
  request.
- SMS are never offered to owners (ADR 0010: "the offer protocol has no channel
  field yet"), and reach routing only from the five-minute scheduled pass.
- Offers carry `subject`, `from`, `to`, `hasAttachments`, `envelope` and `text`;
  no code, link or authenticated domain. `from` is the header as written.
- Cloudflare's MX prepends its own `Authentication-Results: mx.cloudflare.net`
  block, but it does not remove an older header of the same name that a sender
  wrote, and for mail relayed by Gmail its `dmarc=pass` can rest on Google's ARC
  result rather than an aligned DKIM signature (one of twelve relayed mails
  sampled).
- A sign-in mail can carry dangerous links next to the sign-in link: "this
  wasn't me" password resets, account freezes, "approve this sign-in" links.
  fumi never requests any of them.
- The approved rules say an owner's rejection, exhausted retries and unknown
  results never fall through to an ordinary notification
  ([routing dispatch](../routing-dispatch.md)).

## Decision

1. **Named RPC owner bindings.** A deployment variable lists the RPC owners,
   each with a reference, a worker and an entrypoint (for example `kogane`, and
   `pateat` with `pateat-api` / `FumiOffer`). An adoption's adapter reference
   picks its binding. The identity text keeps today's format, so Kogane's
   credential fingerprint does not change. `default` stays until no unfinished
   outbox row uses it. Pateat's entry is added only after `pateat-api` deploys
   `FumiOffer`.
2. **Kogane first, then Pateat**, by adoption priority, stopping at the first
   `handled`, as the loop does today. Pateat's adoption is private
   configuration, added after Pateat publishes its manifest.
3. **`channel`** (`"mail"` or `"sms"`) is a new input field that manifests may
   match on and owners may be granted. A manifest is evaluated for SMS only when
   it lists `channel`, and only owners granted it receive it, so Kogane's pinned
   manifest and the notification webhook body (ADR 0003) do not change. For an
   SMS, `subject` is `""`, `hasAttachments` is `false`, `from` is the sender
   **as the phone reported it** (unauthenticated), and `to` and `envelope.to`
   are the owner's line number. An SMS with no line number is not offered.
4. **SMS owner lanes run at once.** After the ingest endpoint answers `stored`,
   the owner lanes for that SMS run in `ctx.waitUntil`. The classifier and the
   ordinary notification stay on the scheduled pass, which also repairs anything
   the immediate pass did not finish. (The owner's ask said to run the whole
   routing there; running only the owner lanes was part of the approved
   proposal.)
5. **`signIn`**, a grantable offer field:
   `{"codes":[{"value":"482913","display":"482913"}],"links":[{"url":"https://example.com/magic?token=...","host":"example.com"}]}`.
   `codes` comes from the ADR 0011 extractor in its `{value, display}` shape (at
   most one), for mail and SMS. The owner's example shape `{value, length}` was
   replaced by the extractor's shape in the approved proposal.
6. **What counts as a sign-in link** (mail only):
   - the subject has sign-in or code wording;
   - `https:`, a host the link policy allows, at most 2,048 characters;
   - a token: a path segment or query value of 16 or more characters with
     letters and digits;
   - the link text is exactly a sign-in phrase ("Sign in", "Log in to ...",
     "ログイン", ...) or a non-token path segment is exactly a sign-in stem
     (`login`, `signin`, `sign-in`, `magic`, `magic_links`, `callback`, `otp`,
     `passwordless`);
   - neither the URL without its token values nor the link text contains an
     exclusion stem: every stem of the link policy's action list, and reset,
     password, freeze, lock, "not me", report, cancel, delete, deny, revoke,
     logout, approve, allow, authorize, consent, invite, join, settings, help
     and their Japanese equivalents;
   - at most three links per mail. A token carried only in the fragment is
     dropped.
7. **`authenticatedDomain`**, a grantable offer field: the From domain when fumi
   itself verifies a DKIM signature of the original (RFC 6376) that is aligned
   with it (the same domain or a parent of it), signs `From` and `To`, covers
   the whole body (no `l=`), and uses `rsa-sha256` or `ed25519-sha256`. Keys
   come from DNS over HTTPS and are cached. Only live mail with exactly one From
   mailbox qualifies. Anything else, SMS included, gives `null`. Cloudflare's
   `Authentication-Results` and SPF are not used. (Replaced on 2026-12-12: see
   the amendment "Cloudflare's verdict replaces fumi's own DKIM check".)
8. **When an owner granted `signIn` is offered.** Only when `signIn` has a code
   or a link, so Pateat sees only code and sign-in mail. Links are included only
   when `authenticatedDomain` is not `null`. A source that already has an outbox
   row for the owner is decided by that row, as today. `authenticatedDomain` is
   computed only for an owner granted it that will be offered the source.
9. **Offered codes and links are kept briefly.** The outbox row's frozen payload
   loses `signIn` and `text` in the same write that saves a terminal receipt,
   and a row carrying `signIn` that is not finished 15 minutes after it was
   created stops retrying and is scrubbed the same way. A scrubbed row is never
   sent again; its request hash stays, so a receipt lookup still works. They are
   never logged, never in a notification and never in an MCP result.
10. **An owner failure is always notified.** For every exclusive owner, Kogane
    included: a lane that ends `rejected` or `dead` (retries exhausted,
    including an owner that kept answering `retryable_error`), an `uncertain`
    lane whose reconciliation is exhausted, or a lane not settled 15 minutes
    after receipt. The source is notified once, marked as an owner failure and
    not urgent, like a failed MIME outcome (ADR 0007): no rule or classifier
    runs, and the cutoff and destination still apply. A `handled` or
    `not_applicable` lane is unchanged. (Replaced on 2026-12-31: see the
    amendment below.)
11. **Latency is recorded** for SMS, from receipt to the owner's answer, in
    [plugins](../plugins.md), beside Kogane's sixty-second note; for mail it is
    measured with ADR 0012's handler offers (the `owner_ingress` log).

Added by agents and not confirmed by the owner: the deployment variable's shape
and the binding names, the classification of the failure notification
(`{outcome: "review", category: "owner_failed", urgent: false}` with its own
evidence code), and the 15-minute limits.

## Consequences

- Codes, sign-in link URLs and the authenticated domain leave fumi only to an
  owner whose manifest, adoption and owner entry grant them, and only for code
  or sign-in mail. Revoking the adoption stops them at once.
- D1 holds a frozen payload with a code or link for at most about 15 minutes; D1
  Time Travel keeps earlier values for its retention period, and anyone with D1
  API access can read a live row in that window.
- A forwarded genuine mail keeps its DKIM signature, so a valid
  `authenticatedDomain` does not prove the mail was sent to the owner (login
  CSRF). Pateat answers `handled` only when the domain belongs to the site, the
  header `To` contains the account's address, the mail arrived after Pateat
  asked, and a link's host belongs to the site; it opens a link only in the
  browser session that started the login, and takes only codes from SMS.
- Mail whose signature did not survive Gmail forwarding, or whose sender signs
  with another domain, gives `null` and no links; its code is still offered.
- The DKIM check reads the original from R2 and makes one cached DNS lookup per
  key, only for mail that is offered.
- Kogane's and Pateat's failures now produce a notification that the owner can
  ignore, instead of holding the mail silently. A failure answered `handled`
  later (an unknown result reconciled after the notification) leaves both.
- A code mail that Pateat or Kogane handles ends in an owner lane, so the web
  client's code push (ADR 0011) skips it; a failed owner's mail is notified
  instead.
- Schema limits grow: input fields 4 to 5, offer fields 6 to 9. Code that
  accepts the new names deploys before any manifest or adoption uses them.

## Alternatives

- **Read Cloudflare's `Authentication-Results`** by its position in the header
  block. No cryptography or DNS, but a sender can write the same header, it is
  not fail-closed if Cloudflare ever omits its block, it can rest on Gmail's
  ARC, and it does not say whether `To` was signed.
- **Verify Cloudflare's ARC seal.** The seal signs only the ARC headers, not
  `From` or the body, so a copied set could front a forged `From`.
- **Also offer email-address verification links**, or **codes only, no links**.
  Verification links confirm an account rather than sign in; codes only would
  leave Pateat unable to finish link sign-ins.
- **Encrypt `signIn` at rest** with a new Worker secret. More moving parts for a
  value kept 15 minutes.
- **Let the next owner or the ordinary rules take a failed owner's mail.**
  Replaced by the owner's decision to always notify a failure.
- **Run the whole routing for an SMS at once.** The classifier and the
  notification gain little from it and would duplicate the scheduled pass.

## Amendment 2026-12-11: a stricter sign-in link rule (agent)

Not confirmed by the owner. Six independent reviews of the implementation found
that decision 6 as written offers destructive links, and that every rule that
trusted a neutral label ("Click here", "Continue", `こちら`) together with a
sign-in path segment could be fooled by ordinary layouts such as "Not you? Click
here", an "approve this sign-in" mail or spacer markup that pushes the warning
away from the button. The implementation is stricter, always on the side of
offering fewer links:

- A link is offered only when one of its labels is a sign-in phrase ("Sign in",
  "Log in", `ログイン`, "Sign in to <name>" where the subject names `<name>`)
  and every other label is one too or neutral. The path no longer makes a link a
  sign-in link, and a link labelled only "Click here" is never offered.
- The exclusion words (action and identity words, now also "was this you",
  protect, fraud, `ご自身`, `不正`, ...) refuse a link when they appear in its
  path and query (tokens included), any label or image file name, or the text
  around it: 200 characters of visible text before a hyperlink and up to 200
  after it within its block, or the two lines before a text URL and the one
  after. This refuses a "Sign in" button under "If you didn't request this,
  ignore this mail." too.
- A mail whose subject or text mentions a device, another browser, approving a
  sign-in or "was this you" offers no link at all: a link that approves another
  device's sign-in looks exactly like a magic link.
- An owner granted `signIn` must open a link only for a sign-in it started
  itself on that service a few minutes earlier. Wording rules lower the risk of
  an approval link but cannot remove it.
- A URL is offered only when no occurrence is excluded, under any spelling of
  its host, path and query. A URL that is also an HTML hyperlink qualifies by
  its hyperlinks only, but its text occurrences can still exclude it. A mail
  with a part over 512 KiB or more than 128 URL occurrences offers none.

Over the same 521 live mails the rule offers 6 genuine sign-in links and no
other link. All genuine links found by any version were labelled with a sign-in
phrase. It refuses one genuine link because of its surrounding text, and one
sender's links (3 mails) labelled "Confirm Login": `confirm` is a link-policy
action word, and the same wording is used to approve another device's sign-in.
Details are in
[sign-in links](../sign-in-links.md).

## Amendment 2026-12-11: sign-in offers only for fresh mail, and a recorded decline (agent)

Not confirmed by the owner. An independent review of the `signIn` wiring found
two gaps, closed on the side of offering less:

- Decision 8 offered a source whenever it has a code or a link, so adopting
  Pateat would offer it the codes and links of every older mail whose routing is
  redone after the configuration revision changes. An owner granted `signIn` is
  now offered only mail received less than 15 minutes earlier, the same time a
  frozen offer is kept (decision 9).
- A source without a code or link was passed over afresh on every pass, so a
  DKIM lookup that failed once and succeeded later could offer a sign-in link to
  Pateat after a lower-priority owner had already been offered the mail. The
  decline is now recorded as the owner's row (`not_applicable`, `no_sign_in`, no
  payload) and decides later passes, like any row.

See [sign-in offers](../routing-dispatch.md#sign-in-offers).

## Amendment 2026-12-11: grants come from the owner's manifest

Accepted by the owner at 12:29 UTC in
[ADR 0015](0015-name-owners-once-and-trust-their-manifests.md): an owner is
named once in the dispatch artifact and its manifest alone decides what it is
offered. Where this ADR says a field is offered to an owner "whose manifest,
adoption and owner entry grant them", read "whose manifest lists them" for an
owner named once under ADR 0015.

## Amendment 2026-12-11: secure-link subjects, fragment tokens and the ignore notice

Accepted by the owner at 16:18 UTC ("yes, fix it first"), after being told that
no Anthropic sign-in link was ever found: the stricter rule above refused every
one of them three times over. Over the live mail of 2026-11-11 to 2026-12-11 the
mail from `mail.anthropic.com` with the subject "Your secure link to Claude is
here" (and "… to the Claude Console …") carried 10 magic links, more than all
other senders together. The rule changes, still with fixed rules and no model:

- **Subject.** `secure link` counts as sign-in wording.
- **Fragment token.** A URL whose token is only in its fragment, such as
  `https://claude.ai/magic-link#<32 hex>:<20 hex>`, has that token, and the
  offered URL keeps the fragment: the page reads it in the browser, so the link
  does not work without it. The fragment is then read for exclusion words with
  the path and query. A URL with a token in its path or query still loses its
  fragment.
- **The ignore notice.** "If you didn't request this email, you can safely
  ignore it." and `お心当たりがない場合は、このメールを破棄してください。` no
  longer refuse the link beside them. Only the whole notice is taken out of the
  text around a link, and only when it says to ignore, disregard or delete the
  mail itself; "If you didn't request this, reset your password", "Not you?" or
  "If you didn't try to sign in, [Sign in]" still refuse it.
- **Signing in elsewhere.** With the notice no longer refusing a link, "If you
  didn't try to sign in, ignore this email." beside an approval link for a TV or
  tablet would pass, so smart TV, your TV, your tablet, `テレビ` and
  `タブレット` join the cross-device words (agent addition from review).

Measured with an approximation of the rule over the 557 live mails of the period
whose subject has sign-in, link or code wording: 7 mails offered a link before,
17 after (the 10 Anthropic mails added, links to `claude.ai` and
`platform.claude.com`), and no other link. See
[sign-in links](../sign-in-links.md).

## Amendment 2026-12-11: sign-in links in the owner's web client

Accepted by the owner: asked at 16:03 UTC ("make magic links copyable or
openable too"), answered at 16:13-17:37 UTC and approved at 17:38 UTC
(card "go ahead with v2"). The design was reviewed by an independent subagent
before it went to the owner. Besides owners granted `signIn`, the owner's own
web client now shows sign-in links:

- **The list** shows the strict rule's link when the mail has exactly one,
  fumi's own DKIM check verifies the From domain on the routed original, and the
  signed `To` holds the envelope recipient. It is kept in D1 only until the link
  expires, not about 15 minutes as in decision 9: the owner, not an automated
  owner, taps it.
- **The mail page** also shows the looser candidates of
  [sign-in links](../sign-in-links.md#in-the-web-client), with the exclusion or
  cross-device word as a warning, and an unverified sender as a warning (owner,
  17:36 and 17:37 UTC: the strict rule is too strict for a page the owner
  reads).
- **Expiry.** The link is shown until the expiry the mail states (fixed
  patterns), then 15 minutes as expired without Open or Copy, then not at all;
  with no stated expiry, 30 minutes after receipt (owner, 16:20 UTC). The time
  since receipt is shown small. Changed 2026-12-12 05:34 UTC: the expired line
  stays 12 hours instead of 15 minutes (owner), and a link without a stated
  expiry is shown as likely expired for the same 12 hours (owner, 09:51 UTC);
  see [sign-in links](../sign-in-links.md#in-the-web-client).
- Shown whether or not an owner lane handled the mail: an owner's use may have
  failed (owner, 16:18 UTC).

Agent decisions in the implementation (not owner-confirmed):

- For mail Gmail relayed back to fumi, the address the mail was delivered to is
  the Gmail address fumi forwards to (`FORWARD_TO`), since the envelope
  recipient is then fumi's own. The relay is recognised by an unauthenticated
  envelope sender, so a sender can choose that comparison; it still needs a mail
  that the service signed for the owner's own Gmail address.
- On the mail page, a mail whose `To` does not hold that address is a warning
  ("not addressed to you"), and `offered` marks only the list's link.
- A DKIM key lookup that fails or times out leaves the candidates on the page as
  unverified while the Workflow step tries again (about two and a half minutes).
- The link host is not tied to the verified sender domain (the list shows both):
  half of the genuine links point at another host (Cloudflare Access, Firebase,
  Stytch, `claude.ai` from `mail.anthropic.com`). A known limit: a platform that
  signs mail carrying text its users wrote, with sign-in wording in the subject
  and a line "Sign in: <URL>", gets the platform's verified domain beside
  another host.

Measured over 300 live mails of 2026-11-11 to 2026-12-11 with sign-in wording in
the subject: 14 had a link with a sign-in label, none of which an exclusion or
cross-device word refused; the other links were labelled "this wasn't me",
"reset your password", "reactivate your account" or "remove", or only with the
URL (one sender, 3 mails).

## Amendment 2026-12-12: Cloudflare's verdict replaces fumi's own DKIM check (owner)

The owner asked to drop fumi's own DKIM verification (2026-12-12 04:11 UTC:
"couldn't fumi's own DKIM verification be dropped too? Being strict is fine, but
we don't need to go this far"), said Google's ARC may be trusted (04:19 UTC:
"I think Google can be trusted"), and, offered "Cloudflare's verdict only" or
"Cloudflare's verdict, plus a check of the signature's tags for links", chose
the second (04:44 UTC). Decision 7 now reads:

- **`authenticatedDomain`** is the From domain when Cloudflare's
  `Authentication-Results`, read by position as the web client reads it, holds
  exactly one `dmarc` result for that domain and it is `pass` with an aligned
  `dkim=pass` or `spf=pass` (the same domain, a parent or a child), or `pass`
  for mail Google forwarded (Gmail's forward back to fumi) whose ARC set below
  Cloudflare's was sealed by `google.com`, or `none` with a `dkim=pass` by the
  From domain or a parent of it. The header must still have exactly one `From`
  field with one mailbox. Details: [sender authentication](../dkim.md).
- **Sign-in links** (to owners and on the web client's list) need, besides the
  domain, an aligned `dkim=pass`, a Cloudflare field that does not end its run
  of fields, and readable tags on every signature, and on every aligned one (at
  least one of them passing) tags that sign `from` and `to`, list each listed
  name at least as many times as the header has it, and have no `l=`. fumi
  checks no signature and looks up no key: Cloudflare did.

The alternative this ADR first rejected ("Read Cloudflare's
`Authentication-Results`") is answered as follows. A sender's own field cannot
replace Cloudflare's, because the field is taken by position and two `dmarc`
results read nothing; the check fails closed when Cloudflare's block is missing;
a pass resting on ARC is accepted only from Google, as the owner chose; and
whether `To` was signed comes from the tags of the signatures Cloudflare
reported as passing.

Consequences, measured over 2,638 live mails of 2026-11-11 to 2026-12-11: 56
mails that pass DMARC by SPF alone and 29 signed by a subdomain of the From
domain now get a domain, as do 95 whose signature leaves `To` unsigned or has
`l=` (without a list link). Owners `pateat` and `kogane-login-notice`, which
request the field, see these. The Worker no longer looks up DKIM keys (no DNS
over HTTPS on the dispatch path, no 5-second timeout), and a sign-in link row is
no longer written "pending" when a lookup fails.

## Amendment 2026-12-24: exclusion words read in their phrases (owner)

The owner asked at 12:02 UTC ("review the exclusion words against real mail and
fix them, without false detections") after a Slack mail's "Confirm and Sign In"
link was refused for its "confirm" and for "copy it into the open browser
window". How to do so was the agent's choice:

- No exclusion word was dropped or made looser in general. Two whole sentences
  seen in genuine mail are taken out first, like the ignore notice: "Sign in
  with the secure link below", and Slack's "Here's your confirmation code. You
  can copy it into the open browser window or click the link below to confirm
  this email address." The ignore notice may also say "there's nothing to worry
  about".
- "Confirm and sign in" is a sign-in phrase only beside that sentence, under a
  subject "<name> confirmation code". "Confirm login" stays refused: the same
  wording approves another device's sign-in.
- "Sign in to <name>" also counts under "Your <name> sign-in code" and "Your
  <name> login link".
- A text part's "Sign in (<URL>)" reads as the label "Sign in".
- New refusal: a mail whose subject reports a sign-in or an attempt at one ("New
  sign-in to Example", `ログインのお知らせ`) has no sign-in link, not even one
  shown with a warning on the mail page, unless the subject also names a link or
  a code.
- The subject's English words count only whole ("encode" and "Codex" are not
  "code"), promo, coupon and source codes and barcodes do not count, and a mail
  whose subject announces, asks for or reports a change to signing in
  (`二要素認証導入のお知らせ`) has no sign-in link either. Both were added after
  a wider run over real mail found one wrong link of each kind.

Rejected: taking out the shorter phrases "secure link", "verification code" and
"paste this link into your browser" wherever they stand. Two independent reviews
showed that these words were often the only ones that refused an approval of
another device's sign-in, a closed account or an email change. A genuine mail
with such a phrase still has its link on the mail page, with the word as a
warning.

Links that confirm a request (Magic), or whose mail describes a device (Socket),
stay refused. The comparison over real
mail is in [sign-in links](../sign-in-links.md#evaluation).

On 2026-12-25 the Pateat project asked whether fumi should offer the link of
Beem's "Login to Beem" mail, a "Confirm Login" button. An agent decided against
an exception (not confirmed by the owner), because the link confirms a login for
the page that asked for it and does not sign in the browser that opens it:

- `https://wallet.beemit.com.au/login` holds a login token in the page's memory
  and asks its server every 5 seconds whether the email step is `verified`, then
  asks for an SMS code (the site's public script, read on 2026-12-25).
- Pateat saw the same once: the link opened a marketing page in a new tab, and
  the first tab moved on to the SMS code by itself.
- Whether the server also requires the same browser or device is not known.

The owner opens such a link themselves.

## Amendment 2026-12-30: mail whose subject names a code that is not found (owner)

ANA mails its one-time password as a picture
([pateat#2553](https://github.com/risu729/pateat/issues/2553)). The extractor
finds no code in it, so under decision 8 fumi declined the mail as `no_sign_in`
and Pateat never learned that it had arrived. Asked whether to offer such mail
by its subject, without a condition for ANA, the owner answered "fine"
(2026-12-30 06:21 UTC). Decision 8 now reads:

- An owner granted `signIn` is offered a source when `signIn` has a code or a
  link, **or when a mail's subject names a one-time code**. In the second case
  `signIn` is `{"codes": [], "links": []}`. No new field tells the two apart.
- Only the subject counts. A mail that mentions a code only in its body is
  declined as before. So are a reply, a forward and a mail with no text and no
  HTML part (agent, from review).
- The 15-minute limit, the recorded decline, the scrub of `text` and the sender
  check are unchanged, and the offer at ingress and the later pass decide with
  the same function. An SMS has no subject, so nothing changes for SMS.

Measured in production over the mail declined as `no_sign_in` within 15 minutes
of receipt, 2026-12-11 to 12-30 (about 1,400): 4 subjects have such a word, 1
from ANA, 2 from ビューカード and 1 notice that a passcode was registered, which
the rule refuses. Counting the body too gave 58, mostly notices of successful
sign-ins.

Consequences:

- Pateat gets the subject, text, sender, sender domain and recipient of a few
  mails a month in which fumi found nothing to fill. It answers `not_applicable`
  unless it can use one, and the mail goes on to the next owner and the rules.
- When Pateat fails, or the mail's text is over 16 KiB, the owner is notified of
  an owner failure (decision 10) for a mail that might not have been notified
  before, and no later owner is offered it. The owner was told this before
  answering.
- fumi does not fetch or read the picture.

Rejected: a separate owner for ANA's mail alone (a special case that helps no
other site), and counting the body (see the measurement).

## Amendment 2026-12-31: owner failures fall through to ordinary routing and report to Workers Logs (owner)

The owner decided on 2026-12-31
([#807](https://github.com/risu729/fumi/issues/807)) that adding an exclusive
owner should only change a message's routing outcome when that owner explicitly
returns `handled`, decoupling mail triage from plugin operational health.
Decision 10 now reads:

- **Fall through on owner failure.** When an exclusive owner lane ends
  `rejected` or guaranteed-no-effect `dead` (`retry_exhausted`,
  `sign_in_expired`, `input_unavailable`), or its binding stays unavailable past
  15 minutes (`owner_unavailable_timeout`), routing treats the owner as not
  handling the message and continues to the next matching exclusive owner, then
  to ordinary CEL rules and the classifier. When an `uncertain` or previously
  sent lane exhausts status reconciliation (`reconciliation_exhausted`) or stays
  unsettled 15 minutes after the later of receipt and lane creation
  (`owner_settle_timeout`), routing skips subsequent exclusive owners (to avoid
  double-consuming a single-use code or link) and still falls through to
  ordinary CEL rules and the classifier.
- **No synthetic `owner_failed` notification.** The forced
  `{outcome: "review", category: "owner_failed", urgent: false}` notification
  path and the reserved `owner_failed` category are removed. Web Push gates
  mirror this: a failed owner lane no longer bypasses an `ignore` rule.
  Historical outbox rows and already-sent notifications retain their recorded
  evidence and retry their frozen payloads unchanged.
- **Operational error reporting.** Exclusive owner failures (`rejected`, `dead`,
  `uncertain`, `reconciliation_exhausted`, `sign_in_expired`,
  `input_unavailable`, `owner_unavailable_timeout`, `owner_settle_timeout`) and
  observer failures (`adapter_rejected`, `retryable_error`, `outcome_uncertain`,
  `input_deferred`, `input_unavailable`, `retry_expired`) emit structured
  `console.error` diagnostics (`pluginId`, `mode`, `failureCode` — never mail
  content or tokens) for Cloudflare Workers Logs and Workers Issues, and remain
  recorded in `routing_dispatch_outbox` / `plugin_deliveries` for
  `explain_routing`.

## Amendment 2027-01-02: an SMS is routed at once, not only offered

Decision 4 left the classifier and the ordinary notification of an SMS to the
scheduled pass, and "Run the whole routing for an SMS at once" was rejected as
duplicating that pass. [#788](https://github.com/risu729/fumi/issues/788)
replaces this: an SMS that no owner handles waited up to five minutes for its
notification, and since [#773](https://github.com/risu729/fumi/issues/773) a
mail does not. The owner lanes still run in `ctx.waitUntil` as decided. When
they end, a Workflow instance runs the rest of the routing through the same
function as a mail's, and the scheduled pass only repairs what that did not
finish
([processing](../processing-workflows.md#sms)).

## Amendment 2027-01-02: one reading, and matches may use it (owner)

Approved by the owner in [#809](https://github.com/risu729/fumi/issues/809).

- **One reading.** fumi reads the code and the sign-in links of a message once,
  before routing. The offer carries that result instead of one that the offer
  code extracts again, so an owner, the web client and a rule cannot see
  different codes.
- **Matches may use it.** Every rule and manifest may read `hasCode`,
  `hasSignInLink` and `signInLinkHost` ([fields](../plugins.md#fields)), and the
  classifier gets them in `fumiChecks`. A code or a link's address is still
  never in a match, a log or the notification to tayori. This also ends the
  limit of [ADR 0017](0017-track-what-is-still-owed-on-each-mail.md) item 15
  that only a push-only rule reads `hasCode` and `hasSignInLink`.
- **Amends decision 8** (an agent's choice, not confirmed by the owner): an
  owner whose own `match` names one of these fields is offered fresh mail
  without a code or a link too, with empty lists. fumi's decline (`no_sign_in`)
  is for owners that cannot say this themselves.
- **Observers** may ask for `signIn` too, after the owners and under the same
  limits ([ADR 0031](0031-give-observers-a-copy-of-mail.md), last amendment).

## Amendment 2027-01-02: a look removes codes and links, not a cron

Decision 9 is unchanged: an offered code or link leaves D1 15 minutes after its
row was created. [#778](https://github.com/risu729/fumi/issues/778) changes what
does it. A [look at the message](../mail-tasks.md#a-look-at-one-message) is
queued for that time, where a five-minute cron searched for such rows before.
That holds for an offer made at receipt, by a Workflow, by the sweep of messages
and by an operator's retry. A look that was lost is made up for by the hourly
sweep, so in that case the code can stay for up to an hour longer.
