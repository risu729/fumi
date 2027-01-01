# Sender authentication

Status: implemented in [`src/security/dkim.ts`](../src/security/dkim.ts)
(2026-12-12), with tests on synthetic headers. It gives the
`authenticatedDomain` offer field of an exclusive owner offer
([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md), decision 7 and
its amendment of 2026-12-12;
[sign-in offers](routing-dispatch.md#sign-in-offers)) and decides whether the
web client's mail list offers a [sign-in link](sign-in-links.md). Owners
`pateat` and `kogane-login-notice` are granted the field in production. Its
domain is also the `authDomain` input of ordinary routing rules
([ADR 0017](adr/0017-track-what-is-still-owed-on-each-mail.md) item 9,
[routing rules](routing-shadow.md#cel-implementation-and-bounds)), so rules and
owners agree.

Until 2026-12-12 fumi verified DKIM signatures itself (RSA and Ed25519 keys
looked up over DNS over HTTPS). The owner asked to drop that ("couldn't fumi's
own DKIM verification be dropped too? Being strict is fine, but we don't need to
go this far", 04:11 UTC) and chose Cloudflare's verdict plus a check of the
signatures' tags for links (04:44 UTC). fumi now reads the
`Authentication-Results` field Cloudflare's MX wrote at receipt, by position,
the way the web client reads it
([web client: authentication](web-client.md#authentication)).

## What it answers

`senderAuthentication(raw)` reads the header of an original (bytes or a stream,
at most 256 KiB; a stream is cancelled after the header) and returns
`{ domain, signed }`.

`domain` is the From domain, such as `"example.com"`, when all of these hold,
else `null`:

- the header holds no bare CR and no NUL (a receiver that reads either as a line
  end could see fields fumi does not), and has exactly one `From` field with
  exactly one mailbox (no list, group, route or address literal), and no field
  name followed by whitespace before its colon (`From :`). The domain is
  lowercased and converted to punycode (`例え.example` gives
  `xn--r8jz45g.example`);
- Cloudflare's field holds exactly one `dmarc` result, whose `header.from` is
  that domain. A second `dmarc` result means text that is not Cloudflare's, and
  nothing is read;
- the result is `pass`, and the same field shows why DMARC passed, one of:
  - a `dkim=pass` listed before the `dmarc` result whose domain (`header.d`, or
    the domain of `header.i`, which Cloudflare sometimes writes alone) is
    aligned with the From domain: the same domain, a parent or a child of it
    (`d=mg.example.com` for a From of `example.com`). A sibling
    (`d=shop.example.com` for `mail.example.com`) is not;
  - an `spf=pass` listed after it whose `smtp.mailfrom` domain is aligned the
    same way;
  - exactly one `arc=pass`, and the ARC set just below Cloudflare's sealed by
    Google (mail Gmail forwarded back to fumi, but also any mail Google
    forwarded, such as a Google Group; Cloudflare's own `dmarc=pass` is still
    required): the top `ARC-Seal` is Cloudflare's own (`d=cloudflare-email.net`,
    instance `i=N`, at least 2) and exactly one `ARC-Seal` of instance `N-1` has
    `d=google.com`. The owner trusts Google's ARC (2026-12-12 04:19 UTC:
    "I think Google can be trusted"). Any other sealer counts for nothing;
- or the result is `none` (the domain publishes no DMARC record) and a
  `dkim=pass` before it names the From domain or a parent of it (not a child),
  in a field that does not end Cloudflare's run (see below). This keeps senders
  such as a booking site that signs with its own domain but has no DMARC record.

Cloudflare's field is found by position and fails closed: the original's first
field must be Cloudflare's `Received`, and the unbroken run of its own fields
after it must hold exactly one `Authentication-Results` with the authserv-id
`mx.cloudflare.net` (`cloudflareSenderResults` in `src/security/mail-auth.ts`).
A run with more than 64 results reads nothing. Cloudflare writes the field
before `X-CF-SpamH-Score`; on about 2% of live mail the score field is missing
and the field ends the run. A sender's first line that starts with whitespace
would then fold into it. Such text comes after Cloudflare's own `dmarc` result,
which every one of the 2,638 live mails measured had, so it can add only results
after it, and a second `dmarc` result reads nothing: a `dmarc=pass` still gives
the domain; `dmarc=none` and `signed` do not.

Cloudflare echoes sender text inside its field: the MAIL FROM address in its SPF
comment, and a signature's `header.i`. So no comment or quoted string may run
past a `;`: a `(` echoed in one result and a `)` in a later one would otherwise
turn Cloudflare's results in between into a comment. Such a field reads nothing,
on the mail page too.

`signed` is true when a sign-in link of the mail may be trusted as well:

- `domain` holds by an aligned `dkim=pass`, Cloudflare's field does not end its
  run, and the header has a `To` field;
- every `DKIM-Signature` has tags fumi can read and a host name in `d=` (one it
  cannot read could be the passing one), at least one aligned with the From
  domain has a domain Cloudflare reported as passing, and every one aligned with
  the From domain, passing or not (a forged one cannot stand in for the genuine
  one), signs `from` and `to` in `h=`, lists every name in `h=` at least as many
  times as the header has fields of that name, so an unsigned `To`, `Subject` or
  `Content-Type` cannot sit above a signed one (DKIM signs the bottom copy; a
  MIME parser may read the top one), has at most 100 names, does not list
  `dkim-signature`, and has no `l=` (the whole body is signed).

Cloudflare checked the signatures; fumi reads only their tags. When Cloudflare
names a passing signature only by `header.i` and that identity is a subdomain of
the signature's `d=`, no signature matches it and `signed` is false (fails
closed). Mail and the verdict's text are untrusted input: a malformed value
gives `null` / `false`, never an error. A read of the original that fails
throws: the sign-in link step then tries again rather than storing "not
authenticated", while an owner offer gets `null` (as a failed key lookup did
before).

What changed against fumi's own check, over 2,638 live mails of 2026-11-11 to
2026-12-11 (measured 2026-12-12): both give a domain for 2,417. Only the new
check gives one for 56 mails that pass DMARC by SPF alone, 29 signed by a
subdomain of the From domain, and 95 whose signature leaves `To` unsigned or has
`l=` (a domain, but no list link). About 36 get a domain from neither; the 7 or
so with `dmarc=none` and a signature by the From domain get one from both.

What a domain does not cover: fields the signer did not list. Many signers do
not sign `Cc`, so a holder of a genuine signed mail can add it. A consumer that
checks the recipient reads the signed `To` (only when `signed`), not `Cc` or
`Delivered-To`.

## Header helpers and DNS over HTTPS

`src/security/dkim.ts` also keeps the header reader (`headerEnd`,
`parseHeaderFields`, `singleMailboxDomain`, `asciiDomain`, `parseTags`) and the
DNS over HTTPS resolver (`createDohResolver`) for other checks of the original.
The resolver asks Cloudflare's JSON API
(`https://cloudflare-dns.com/dns-query?name=<name>&type=TXT`) with a 3-second
timeout, joins each record's strings, caches an answer in the isolate for its
TTL (at most one hour) and a missing record for one minute, and keeps at most
256 names. A failed lookup (HTTP error, `SERVFAIL`, timeout) is not cached.
