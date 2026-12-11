# DKIM verification

Status: implemented in [`src/dkim.ts`](../src/dkim.ts), with tests on synthetic keys and
messages and the RFC 8463 Appendix A example. It gives the `authenticatedDomain` offer
field of an exclusive owner offer
([ADR 0014](adr/0014-offer-sign-in-codes-and-links-to-pateat.md), decision 7;
[sign-in offers](routing-dispatch.md#sign-in-offers)). No adopted owner manifest
requests the field in production yet.

## What it answers

`authenticatedDomain(raw, { resolveTxt?, now?, timeoutMs? })` reads an original (bytes
or a stream) and returns its From domain, such as `"example.com"`, only when fumi itself
verifies a DKIM signature (RFC 6376, RFC 8463) that:

- is aligned with the From domain: `d=` is that domain or a parent of it. A From of
  `no-reply@mail.example.com` signed with `d=example.com` gives `"mail.example.com"`; a
  signature by a sibling (`d=shop.example.com`) or a child (`d=mail.example.com` for a
  From of `example.com`) gives `null`;
- signs `from` and `to` in `h=`, and lists every name in `h=` at least as many times as
  the header has fields of that name, so an unsigned `To`, `Subject` or `Content-Type`
  cannot sit above a signed one (DKIM signs the bottom copy; a MIME parser may read the
  top one). `h=` has at most 100 names and does not list `dkim-signature`;
- has no `l=`, uses `a=rsa-sha256` or `a=ed25519-sha256`, and has no `x=` in the past or
  not after `t=`;
- verifies with a key record of the same key type that is not revoked (`p=`), not in
  testing mode (`t=y`) and, with `t=s`, has an `i=` domain equal to `d=`; an RSA key has
  1,024 to 8,192 bits.

The header must have exactly one `From` field with exactly one mailbox (no list, group,
route or address literal) and at least one `To` field, and no field name followed by
whitespace before its colon (`From :`). The From domain is lowercased and
converted to punycode (`例え.example` gives `xn--r8jz45g.example`).

Everything else gives `null`: a malformed header or tag, a missing or unusable key, a
failed or slow DNS lookup, a header block over 256 KiB, an original over the 25 MiB
input limit, or the whole check taking longer than `timeoutMs` (10 seconds by default).
At most three aligned signatures are checked.

Cloudflare's `Authentication-Results`, ARC and SPF are not read here (see the ADR's
alternatives). The web client and `read_email` show Cloudflare's own
`Authentication-Results` for information only
([web client: authentication](web-client.md#authentication)); no decision reads it.

What a verified domain does not cover: fields the signer did not list. Many signers do
not sign `Content-Type` or `Cc`, so a holder of a genuine signed mail can add them; only
the body bytes and the listed fields are the signer's. A consumer that checks the
recipient reads the signed `To`, not `Cc` or `Delivered-To`.

## How it reads the original

1. The header block up to the first empty line. A CRLF or a bare LF ends a line.
2. The key of each candidate signature is looked up, and the header signature is checked
   first. The body is read only when a header signature verifies; otherwise a stream is
   cancelled unread.
3. The body is hashed while it streams, in pieces of at most 64 KiB, once per
   canonicalization the verified signatures use, with `crypto.DigestStream`.

## Key lookups

The default resolver asks Cloudflare's DNS over HTTPS JSON API
(`https://cloudflare-dns.com/dns-query?name=<selector>._domainkey.<domain>&type=TXT`)
with a 3-second timeout. It joins each record's strings, caches an answer in the
isolate for its TTL (at most one hour) and a missing record for one minute, keeps at
most 256 names. Concurrent lookups of one name are not shared, because a Worker request
cannot wait on another request's I/O. A failed
lookup (HTTP error, `SERVFAIL`, timeout) is not cached. Tests pass their own
`resolveTxt`.
