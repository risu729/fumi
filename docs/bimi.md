# BIMI logos

Decision: [ADR 0018](adr/0018-show-bimi-logos-verified-by-fumi.md) (owner,
2026-12-12 04:11, 04:29 and 04:42 UTC).

## Status

- Implemented: the check of each live mail on arrival (`src/security/bimi.ts`,
  the step `check-bimi-v1` of the
  [enrichment Workflow](processing-workflows.md#enrichment)), the per-mail
  record in D1, the [task](mail-tasks.md#a-stage-of-a-mail) that retries a
  temporary failure, the hourly pass that checks live mail received before the
  check started, and what shows it (below).

## The check

`checkMailBimi(env, rawKey)` runs for live mail (`email_routing`) only, once per
mail. Each step below that fails ends the check with the reason in
`mail_bimi.result`:

| Step | Reads | Result when it fails |
| --- | --- | --- |
| Mail Gmail forwarded to fumi | the receipt's `forward.reason` | `forwarded` |
| Cloudflare's `Authentication-Results`, found by position as [web client: authentication](web-client.md#authentication) finds it | the first 64 KiB of the original | `no_authentication` |
| Exactly one `From` field with exactly one mailbox, on the raw bytes (`singleFromDomain` in `src/security/dkim.ts`) | the same bytes | `from_unusable` |
| `dmarc=pass` with `header.from` equal to that domain | Cloudflare's field | `dmarc_not_pass` |
| DMARC enforced under RFC 9989 (`dmarcFacts` in `src/security/bimi-dns.ts`) | `_dmarc` TXT records up the tree, at most 8 names, never the TLD alone | `dmarc_not_enforced` |
| A `dkim=pass` or `spf=pass` whose domain is under the From domain's organizational domain | Cloudflare's field | `not_aligned` |
| The record at `default._bimi.<From domain>`, else at the organizational domain (`discoverBimi`) | TXT | `no_record`, `declined`, `ambiguous_record` |
| With `a=`: the certificate (`checkMarkCertificate` in `src/security/bimi-certificate.ts`) and its revocation lists (`checkRevocation`) | the PEM, the CRLs | `certificate_revoked`; any other failure goes on to `l=` |
| The logo: the certificate's, else the record's `l=` | the SVG | `no_logo`, `logo_unavailable`, `logo_not_svg`, `logo_not_tiny_ps`, `logo_unsafe`, `logo_too_complex`, `logo_render` |

A logo that shows gives `vmc`, `cmc` or `self_asserted`. A DNS lookup or fetch
that fails for now (network, timeout, HTTP 5xx, 408 or 429), or any other error,
gives `check_failed`. The DMARC lookups come before the alignment step, which
needs the organizational domain; no BIMI lookup or fetch happens before both
pass. A declination is a record whose `l=` and `a=` are both empty; an empty
`l=` beside a certificate is not one. The DMARC policy is read again for every
mail, also when the domain's result is cached, so a domain that drops to
`p=none` shows no logo from then on.

- **DMARC.** The policy record is the first one the walk finds: its `p` for the
  From domain itself, else its `sp`, else `p`. The organizational domain is the
  one with `psd=n`, else one label below `psd=y` on the From domain's side (a
  `psd=y` on the From domain's own record is passed over; a name the walk
  skipped is asked by itself), else the shortest name with a record. Enforced
  when that policy and the organizational domain's own `p` are `quarantine` or
  `reject`, neither record has `t=y`, and neither has a legacy `pct` below 100.
- **Certificate.** A path of at most four certificates to one of the roots
  pinned in `src/security/bimi-roots.ts` (DigiCert, GlobalSign, SSL.com RSA and
  ECC, from the BIMI Group's list of 2026-12-12; a test checks each SHA-256
  against its PEM). The PEM may leave the root out. Every certificate in the
  path is inside its validity period; the CAs have `cA` true, their path length
  and `keyCertSign`; the leaf is not a CA; signatures are RSA (2,048 to 8,192
  bits) or ECDSA P-256/P-384, with SHA-256 or SHA-384; the leaf and its issuing
  CA carry the BIMI usage `1.3.6.1.5.5.7.3.31`; no unknown critical extension;
  the mark type `Registered Mark` or `Government Mark` (VMC, without the CMC
  pilot extension) or `Prior Use Mark` or `Modified Registered Mark` (CMC); a
  DNS name equal to the From domain, the record's domain, the organizational
  domain or `default._bimi.` before one of them; embedded SCTs present (not
  verified). The logo is the logotype extension's `subjectLogo` (RFC 3709), a
  `data:image/svg+xml;base64,` URI, gunzipped to at most 32 KiB, whose SHA-1 or
  SHA-256 hashes must all match.
- **Revocation.** The leaf and each CA below the root against the CRLs their
  distribution points name, signature checked against the issuer, which must be
  allowed to sign CRLs (`cRLSign`, or no key usage). Only a complete CRL counts:
  issued by now, not a delta CRL, no unknown critical extension (on the list or
  an entry), and an issuing distribution point, if any, that only names
  addresses (no `onlyContainsUserCerts`, `onlyContainsCACerts`,
  `onlySomeReasons`, `indirectCRL` or `onlyContainsAttributeCerts`). A checked
  CRL is kept in `bimi_crls` until its `nextUpdate`. Any CRL that cannot be had,
  or is past its `nextUpdate`, makes the revocation `unchecked`; the logo still
  shows. A CRL that failed for now keeps the domain's result for 10 minutes
  instead of a day.
- **Logo.** `checkTinyPs` (`src/security/bimi-logo.ts`) reads the SVG with
  fumi's own strict XML reader: no DTD, entity other than the predefined and
  numeric ones, processing instruction (the XML declaration aside) or CDATA; a
  `svg` root in the SVG namespace with `baseProfile="tiny-ps"` and a `title`.
  `script`, `foreignObject`, `image`, animation, `style`, `a` and event
  attributes reject the logo; other unknown elements and attributes are dropped,
  and so is any address other than `#id` (the attribute is dropped, the logo
  kept); `xmlns` is kept on the root only. A logo that would draw more than
  2,000 elements with every `use` expanded, or has a `use` that refers to
  itself, gives `logo_too_complex`. The checked tree is written out again and
  drawn by `@resvg/resvg-wasm` into a PNG whose longer side is 256 px (a square
  logo gives 256 × 256), stored in the private bucket as
  `derived/bimi-v1/logo/<sha256>.png`. No font is
  loaded, so `text` is not drawn.
- **Fetching.** `fetchLinkFile` with `checkBimiUrl`
  (`src/extraction/link-policy.ts`): the link policy's destination rules without
  its action-word rule, `https` only (`http` for CRLs), no user name; at most 5
  redirects each checked, 10 seconds, 64 KiB of PEM, 32 KiB of SVG, 1 MiB of
  CRL, and all of one domain's fetches within 40 seconds;
  `User-Agent: fumi-bimi/1 (+https://github.com/risu729/fumi)`. DNS through the
  DNS over HTTPS resolver of `src/security/dkim.ts`.
- **Caches.** One From domain's DNS and fetch results are kept in `bimi_domains`
  for 24 hours; a check that failed is kept as `check_failed` for 10 minutes, so
  later mail of that domain waits for the retry instead of fetching again.

## What is stored

`mail_bimi` (migration `0043_bimi.sql`) keeps per mail what held when it was
checked: `result`, `from_domain`, `record_domain`, `certificate_sha256` (also of
a certificate that failed), `certificate_failure` (the reason a certificate did
not count, beside a self-asserted logo), `logo_sha256`, `revocation`,
`revocation_checked_at` (the oldest CRL's `thisUpdate`), `dmarc_json`
(`policyDomain`, `policy`, `organizationalDomain`, `organizationalPolicy`,
`enforced`), `checked_at`, `after_receipt` and `attempts`. The row is written as
`check_failed` with `attempts` counted before any lookup, so a check that never
ends (the isolate stopped) still counts; it is rewritten only while it is
`check_failed`, and a mail is checked at most 5 times. `bimi_certificates` keeps
each certificate PEM read, keyed by the SHA-256 of its first certificate's DER,
with the summary shown (`kind`, `markType`, `holder`, `country`,
`trademarkOffice`, `trademarkCountry`, `trademarkNumber`, `priorUseEvidence`,
`issuer`, `root`, `notBefore`, `notAfter`, `domains`, `serial`). A row read only
from a failing copy has no summary; a later passing read fills it, and nothing
else changes a row.

A logo's PNG is in R2 (`MAIL_ARCHIVE`), under its own SHA-256 and written before
any row names it, so a `logo_sha256` always has its object. Until 2027-01-02 it
was a `BLOB` in the table `bimi_logos`, which migration
`0089_drop_bimi_logos.sql` dropped
([ADR 0018](adr/0018-show-bimi-logos-verified-by-fumi.md#amendment-2027-01-02-logos-in-r2)).

## Scheduled pass

A temporary failure is tried again after 10 minutes by a
[task](mail-tasks.md#a-stage-of-a-mail), with at most 5 attempts.
`repairMailBimi` runs in the hourly sweep for what no task did: up to 5
live mails received since `bimi_settings.started_at` (the time the migration
ran), between two days and 10 minutes ago (fresher mail is its Workflow step's),
that have no record, or a `check_failed` one older than 10 minutes with fewer
than 5 attempts; then up to 20 live mails received before `started_at`, newest
first, recorded with `after_receipt` 1 (owner, 2026-12-12 04:42 UTC: "you can do
it for live mail"). It starts no further mail after 90 seconds. Once none of
those is left unchecked (a mail out of attempts counts as done), `backfilled_at`
is set and the pass stops looking for them. The log has `mail_bimi` with
`checked`, `failed` and `backfilled`.

## Showing it

`src/security/bimi-view.ts` reads the records; it never loads the certificate or
SVG code.

- **Logo route.** `/api/web/bimi/<sha256>.png` serves a logo from the bucket
  under `mail:read`, only to an image request of fumi's own pages
  (`Sec-Fetch-Dest: image`, `Sec-Fetch-Site: same-origin`), as `image/png` with
  `Content-Disposition: attachment`,
  `Content-Security-Policy: default-src 'none'; sandbox`,
  `Cross-Origin-Resource-Policy: same-origin`, `nosniff` and
  `Cache-Control: private, max-age=31536000, immutable` (its address is its
  hash).
- **Icon.** The rows of the lists, the codes and links of To do and the mail
  page put the logo (`logo`, the route's path, on `MailListRow` and `MailPage`)
  before the sender's name: 20 px on a white rounded square with a hairline
  border, so a logo on a clear ground reads in the dark theme too
  (`web/sender-logo.tsx`), decorative beside the name. The same icon for a
  verified mark, a common mark and a self-asserted logo.
- **Details.** "How it arrived" (the mail page's details) ends with a BIMI row
  (`MailSender.bimi`): the logo at 64 px; its kind ("Verified mark (VMC)",
  "Common mark (CMC)", "Self-asserted, no certificate", or "Self-asserted: the
  certificate …" with why it did not count) and the record's domain; for a
  certificate that passed, its holder and country, mark type, trademark office
  and number, a CMC's prior-use evidence as text, issuer and root, the end of
  validity, the first ten domains, the revocation state and "Logged (SCTs
  present; not verified)"; then when it was checked, on arrival or after. A
  certificate's facts show only when it counted for this mail: a failing one
  (another domain's, one expired by then) shows none, though a passing read
  elsewhere filled its summary. Without a logo, one line with the reason, and
  why a certificate did not count when one was read. The row stands below
  Cloudflare's record, as fumi's own check. A mail whose check still fails for
  now, or that was not checked yet, shows no row.
- **MCP.** `read_email` (`full` and `metadata`, and the tools that read mail as
  it does) carries `bimi` for live mail: `result`, `kind`, `record_domain`,
  `certificate_failure`, `holder`, `mark_type`, `trademark` (`office`,
  `country`, `number`), `issuer`, `not_after`, `revocation`, `checked_at` and
  `after_receipt`; null for imported mail and a mail not checked yet.
