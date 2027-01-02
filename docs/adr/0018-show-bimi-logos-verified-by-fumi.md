# ADR 0018: Show BIMI logos that fumi verified itself, with or without a mark certificate

Status: accepted by the owner on 2026-12-12. At 04:11 UTC the owner asked fumi
to support BIMI, VMC and CMC, with a small logo in the UI and each item's
verification details in the expanded details ("support BIMI, VMC and CMC in
fumi. For BIMI a small icon in the UI is enough, though the expanded details
should show something like the verification information for each").
Shown a reviewed proposal that showed logos only with a valid certificate, the
owner chose at 04:29 UTC to show logos without a certificate too
("show logos without a certificate too"). At 04:42 UTC the owner approved
checking live mail received before the change too ("you can do it for live
mail"). The check order, the limits, the storage and the rasterization below
were chosen by agents and are not confirmed by the owner. Implemented:
[docs/bimi.md](../bimi.md) describes the check and what shows it. Amends
[ADR 0016](0016-remote-mail-images-through-fumi.md) (the link fetcher gains a
BIMI policy and a `User-Agent`) and the "shown, never trusted" rule of
[web client: authentication](../web-client.md#authentication).

Date: 2026-12-12

## Context

- BIMI (Brand Indicators for Message Identification,
  [draft-brand-indicators-for-message-identification](https://datatracker.ietf.org/doc/html/draft-brand-indicators-for-message-identification))
  lets a domain whose mail passes an enforced DMARC (Domain-based Message
  Authentication, Reporting and Conformance) policy publish a logo in DNS:
  `default._bimi.example.com TXT "v=BIMI1; l=https://example.com/logo.svg;
  a=https://example.com/vmc.pem"`. `l=` is an SVG Tiny PS logo; `a=` is a mark
  certificate whose logotype extension (RFC 3709) carries the same logo.
- A VMC (Verified Mark Certificate) states that the logo is a registered
  trademark (mark type `Registered Mark` or `Government Mark`). A CMC (Common
  Mark Certificate) states that it was in public use for at least 12 months
  (`Prior Use Mark`) or is a modified registered mark
  (`Modified Registered Mark`). The BIMI Group lists DigiCert, GlobalSign and
  SSL.com as issuers (2026-12-12). Gmail shows a logo only with a VMC or CMC;
  Apple Mail only with a VMC.
- Cloudflare Email Routing does no BIMI check and adds no `BIMI-Location` or
  `BIMI-Indicator` field (checked on 2026-12-12). fumi already reads
  Cloudflare's own `Authentication-Results` from the archived original
  ([web client: authentication](../web-client.md#authentication)), for example
  `dmarc=pass header.from=example.com policy.dmarc=reject`, and shows it without
  trusting it.
- Measured on 200 live mails of the month before 2026-12-12 (80 From domains):
  32 domains, carrying 38% of the mails, publish a BIMI record; 29 of those
  records name a certificate (28 VMCs, one CMC, one of them expired), one has
  none, and one declines a logo. Every certificate embeds its logo and
  Certificate Transparency SCTs (Signed Certificate Timestamps); two of the
  logos at `l=` differ from the certificate's. Two certificate hosts refuse a
  request with a library's default `User-Agent`. The DigiCert CRL (certificate
  revocation list) is 15 KB, GlobalSign's 1.4 KB, each renewed weekly.
- The mail list reads only D1, never an original, so a logo on a row needs a
  stored result per mail.

## Decision

1. **When a logo shows.** Checked in this order, with no DNS lookup or fetch
   before steps a to c pass, except the DMARC lookups of step d, which come
   first because step c's alignment needs the organizational domain:
   1. Live mail received by Email Routing directly: not mail Gmail forwarded
      (Cloudflare judged Gmail's delivery) and not imported mail (no Cloudflare
      record).
   2. The raw header has exactly one `From` field with exactly one mailbox, read
      on the raw bytes as fumi's header reader ([`src/dkim.ts`](../dkim.md))
      reads it, not on the MIME parser's result.
   3. Cloudflare's `Authentication-Results` (the field fumi already finds by
      position) says `dmarc=pass` with `header.from` equal to that From domain,
      and has an aligned `dkim=pass` or `spf=pass` (`header.d` or the
      `smtp.mailfrom` domain under the From domain's organizational domain:
      DMARC's relaxed alignment). `dmarc=pass` alone is not enough, since
      Cloudflare can base it on ARC (Authenticated Received Chain) or a local
      override.
   4. DMARC is enforced, judged by fumi from DNS under
      [RFC 9989](https://www.rfc-editor.org/rfc/rfc9989.html): the first record
      the tree walk finds (its `p` for the From domain itself, else its `sp`,
      else `p`) is `quarantine` or `reject`, and the organizational domain's own
      `p` is not `none`. `t=y` and a legacy `pct` below 100 count as not
      enforced. The organizational domain is found by RFC 9989's DNS tree walk.
   5. The BIMI record (draft section 7.3): `default._bimi.<From domain>`, and
      only when that name has no `v=BIMI1` record at all,
      `default._bimi.<organizational domain>`. Two or more records, or a
      declination (`l=` and `a=` both empty), end with no logo.
   6. With `a=` (an `https` URL, HTTPS on every redirect, at most 64 KiB of
      PEM), fumi checks the certificate itself: a path of at most four
      certificates to a root pinned in the repository by SHA-256 (the BIMI
      Group's issuers); every certificate inside its validity period; CA
      certificates with `cA` true, their path length and `keyCertSign`; the leaf
      with `cA` false; RSA of at least 2,048 bits or ECDSA P-256 or P-384, with
      SHA-256 or SHA-384; the BIMI extended key usage (`1.3.6.1.5.5.7.3.31`) on
      the leaf and on its issuing CA; no unknown critical extension except the
      CMC pilot extension `1.3.6.1.4.1.53087.4.1`, which only a CMC may carry
      (the one CMC measured carries none, so it is not required); the mark type
      (`1.3.6.1.4.1.53087.1.13`) telling VMC from CMC; a leaf without basic
      constraints counts as not a CA; a subject alternative name equal to the
      From domain, the record's domain, the organizational domain or
      `default._bimi.` before one of them (IDNs compared in punycode); embedded
      SCTs present; the leaf and the intermediate not on their CAs' CRLs
      (signatures checked, each CRL kept in D1 until its `nextUpdate`). The logo
      is the one in the certificate's logotype extension, gunzipped as a stream
      that stops at 32 KiB, its logotype hash checked. `l=` is not fetched then.
   7. **Without a certificate, or with one that fails a check of step f other
      than revocation**, the logo is the SVG at `l=` (an `https` URL, HTTPS on
      every redirect, at most 32 KiB): a self-asserted logo (owner, 04:29 UTC).
      A revoked certificate shows no logo: its issuer withdrew the mark.
   8. The SVG, from either source, passes a strict SVG Tiny PS check (root
      `baseProfile="tiny-ps"` with a `title`, allow-listed elements and
      attributes, no DTD or entity beyond the predefined and numeric ones, no
      processing instruction, no `script`, `foreignObject`, animation or event
      attribute, an `href` other than `#id` dropped, at most 2,000 elements
      drawn with every `use` expanded), and is drawn once into a PNG whose
      longer side is 256 px (256 × 256 for a square logo) on the Worker. fumi
      stores and serves only the PNG.
2. **Checked on arrival, kept as it was then.** A step of the mail processing
   Workflow runs the check for live mail, after the steps that the preview, the
   code, the notification, the reply links, the address suggestions and search
   wait on, with short retries. D1 keeps per mail an immutable record of what
   held at receipt: the result (`vmc`, `cmc`, `self_asserted`, or the reason
   there is no logo), the certificate's SHA-256, the logo's SHA-256, the DMARC
   facts used, the revocation state and the time of the check. Certificates (PEM
   and a summary) are stored once, keyed by their SHA-256, so a renewal adds a
   row and older mail keeps what it was shown; only a row read from a failing
   copy of a leaf, which has no summary, is filled by a later passing read. A
   mail is checked at most five times. A per-From-domain cache of the DNS and
   fetch results (24 hours, 10 minutes after a temporary failure) is separate
   from those records. A scheduled pass retries a check that failed for a
   temporary reason, and checks live mail received before the change (owner,
   04:42 UTC), a few dozen at a time, newest first; such a record is marked as
   checked after receipt.
3. **Fetching.** A BIMI fetch policy keeps the link policy's destination rules
   (no private or reserved addresses, fumi's zone, `workers.dev`, ports or user
   names) but not its rule against action words in paths, which refuses
   DigiCert's CRL (`…VerifiedMark…crl`); it allows `http` only for CRLs. At most
   five redirects, 10 seconds, 64 KiB of PEM, 32 KiB of SVG and 1 MiB of CRL.
   The fetcher sends a `User-Agent` naming fumi. DNS uses the DNS over HTTPS
   resolver in `src/dkim.ts`.
4. **Showing it.** A 20 px logo, clipped to a rounded square, before the
   sender's name in the mail list, the search results, the mail page and the
   sender sheet, the same for every kind (owner:
   "a small icon is enough"). It is served from `/api/web/bimi/<sha256>.png`
   under `mail:read`, only for `Sec-Fetch-Dest: image` from the same origin,
   with `Content-Disposition: attachment`, `nosniff`,
   `Content-Security-Policy: default-src 'none'; sandbox`,
   `Cross-Origin-Resource-Policy: same-origin` and a year-long private,
   immutable cache. "How it arrived" shows a BIMI group: the kind ("Verified
   mark (VMC)", "Common mark (CMC)", "Self-asserted, no certificate", or
   "Self-asserted: the certificate …" with its failure), the domain of the
   record and the time of the check, the logo at 64 px; with a certificate, the
   holder (subject organization and country), the mark type with the trademark
   office and number when stated (a CMC's prior-use evidence URL as text, not a
   link), the issuer and root, the end of validity, the certificate's domains
   (the first ten), the revocation state and "Logged (SCTs present; not
   verified)". Without a logo, one line with the reason.
5. **MCP.** `read_email` (`full` and `metadata`) carries `bimi` beside
   `authentication`: the result, the kind, the record's domain, the holder, the
   mark type, the trademark, the issuer, the end of validity, the revocation
   state and the time of the check.
6. **Shown, not used.** The logo is a trust signal fumi decides from
   Cloudflare's field and its own checks, which amends the rule that no decision
   of fumi reads that field. No routing, classifier or owner decision reads the
   BIMI result.

## Consequences

- A look-alike domain that passes an enforced DMARC can show any logo it
  publishes without a certificate, and that logo looks like a verified one in
  the list. The details tell them apart, with the domain. Gmail and Apple Mail
  would show no logo there.
- Deviations from the specifications, by design: `l=` is not compared with the
  certificate's logo (the BIMI draft section 7.9 requires them to be identical;
  the VMC validation draft makes it optional); SCT signatures are not verified
  (the VMC validation draft section 5.1 asks for it); a CRL that cannot be
  fetched, or is past its `nextUpdate`, still shows the logo with "revocation
  not checked"; the `BIMI-Selector` field is not read, since Cloudflare does not
  say whether the aligned DKIM signature covered it, so a non-default selector
  is never used; a local-part selector (`lps=`) is not read, so a selector that
  declines a logo for some senders is not honored; `pct` below 100 is refused
  even with `p=reject` (stricter, as Gmail).
- A mail keeps its logo after its certificate expires or is revoked: it is what
  held at receipt.
- The certificate host and the sender's DNS see a lookup from Cloudflare's
  network at most once a day per From domain; fetches carry the
  `CF-Worker: takuk.me` header that ADR 0016 notes. A sender that uses a
  different From subdomain for each recipient can learn that the mail arrived,
  as from any receiver that checks BIMI.
- Logos drawn in the PNG lose any `text` element without a font on the Worker
  (SVG Tiny PS logos usually draw text as paths).
- The Worker grows by the rasterizer's WebAssembly (about 2.4 MB, 0.95 MB
  compressed). If that is too large, the fallback is to serve fumi's own
  re-serialization of the checked SVG tree (never the original bytes) as a
  sandboxed image; the implementing PR records which.
- Imported mail and Gmail-forwarded mail show no logo. Live mail received before
  the change is checked with the DNS and certificates of the day of the check,
  not of receipt: a certificate that expired in between gives that mail no
  certificate-backed logo, and the details say "Checked after receipt".

## Alternatives

- **Logos only with a VMC or CMC** (the reviewed proposal, as Gmail): the owner
  chose to show self-asserted logos too.
- **Trusting `dmarc=pass` alone**: Cloudflare can pass DMARC on ARC or local
  policy, which a relay can satisfy for mail it changed.
- **Reading at view, as the authentication results are**: the list would read an
  original per row, and a logo would change with the domain's current DNS.
- **Serving the SVG itself in `<img>`**: an image context runs no script, but
  ADR 0016 refuses SVG, and a difference between fumi's parser and the browser's
  could let content past the check.
- **`@peculiar/x509` for the certificate path**: its path builder checks no
  dates, constraints, usage or revocation, and it needs a global `Reflect`
  polyfill; fumi writes those checks with `pkijs` and `asn1js`.
- **A Public Suffix List** for the organizational domain: RFC 9989 replaced it
  with a DNS tree walk.

## Amendment 2027-01-02: logos in R2

The owner approved moving the PNGs out of D1 (2027-01-01 16:42 UTC,
[#774](https://github.com/risu729/fumi/issues/774)). A drawn logo is stored in
the private bucket as `derived/bimi-v1/logo/<sha256>.png` before any row names
it, and the logo route reads it there, with the same checks and headers. D1 had
85 logos, 516 kB in all, on that day.

They are content-addressed and never change, so there is no reading from both
places. The stored ones are copied before the version that reads R2 goes live,
and once more after it for those drawn in between. Migration
`0088_drop_bimi_logos.sql` then drops `bimi_logos`. A logo that is missing in
between shows as no picture, and nothing else depends on it. A version from
before this needs that table. After going back to one, no logo shows, and a
check that has to draw a logo ends as `check_failed`. Making the table again
lets new checks work, and filling it from R2 brings the pictures back. A mail
that used up its five checks in between stays `check_failed` until its row is
reset. Nothing else needs the table.
