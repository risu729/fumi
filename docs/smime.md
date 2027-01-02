# S/MIME signatures

Decision: [ADR 0024](adr/0024-verify-smime-signatures.md) (owner, 2026-12-12
04:57 UTC and 2026-12-18 16:56 UTC).

## Status

- Implemented: the check of each mail with a PKCS #7 signature part on arrival
  (`src/security/smime.ts`, `src/security/smime-check.ts`, the step
  `check-smime-v1` of the
  [enrichment Workflow](processing-workflows.md#enrichment)), the per-mail
  record in D1, the [task](mail-tasks.md#a-stage-of-a-mail) that retries a
  temporary failure, the hourly pass that checks live and imported mail received
  before the check started, the roots file and its monthly check.
- Implemented: what shows it (below): the S/MIME row under "How it arrived",
  `smime` in `read_email`, and the signature part left out of the attachments.

## Which mail

Mail whose MIME extraction found an attachment of type
`application/pkcs7-signature` or `application/x-pkcs7-signature`, from any
source: live, Gmail import or PST import. Encrypted mail
(`application/pkcs7-mime`) is not read. The signature covers the body (the first
part of `multipart/signed`) only, never the outer `Subject`, `From`, `Date` or
`To`.

## The check

`checkSmime(raw, input)` reads the original's bytes. Each step that fails ends
the check with its result:

| Step | Result when it fails |
| --- | --- |
| Exactly one top-level `Content-Type`, `multipart/signed` with a `protocol` of `application/(x-)pkcs7-signature` | `not_signed` (kept, so the mail is not read again) |
| A strict `Content-Type` (below); a boundary of 1 to 70 RFC 2046 `bchars` without trailing space; `7bit`, `8bit` or `binary`; CRLF lines with no bare CR or LF; exactly two parts; the second `application/(x-)pkcs7-signature` in `base64` or binary, at most 64 KiB | `bad_structure` |
| CMS `SignedData` (RFC 5652), detached `id-data`, one `SignerInfo`, 1 to 10 certificates, exactly one of them named by the `SignerInfo`'s `sid`, one `contentType` and one `messageDigest` attribute | `bad_structure` |
| Digest SHA-256, SHA-384 or SHA-512 (SHA-1 and MD5 refused) | `weak_algorithm`, `bad_signature` |
| `messageDigest` equal to the digest of the body part's bytes | `content_changed` |
| The signature over the signed attributes with the signer's key: RSA PKCS #1 v1.5 or PSS (2,048 to 8,192 bits), ECDSA P-256 or P-384 | `bad_signature` |
| A path to a root (below) | `untrusted`, `expired`, `weak_algorithm` |
| Revocation (below) | `revoked` |
| The single `From` mailbox (`singleFromMailbox` in `src/security/dkim.ts`, first 256 KiB) among the signer's addresses | `address_mismatch` |

All passed gives `signed`. Any unexpected error gives `bad_structure`; a read of
the original or a CRL that fails for now gives `check_failed` (below).

- **MIME.** The check reads the parts itself, so it refuses anything postal-mime
  (which extracts what the web client and `read_email` show) could split
  elsewhere: a `Content-Type` with a non-ASCII character, a comment, a value
  that is not exactly one token or one quoted string, a parameter given twice,
  or an RFC 2231 form of `boundary` or `protocol`; and a bare CR, which
  postal-mime drops before a line's LF. A folded header is unfolded by removing
  only the line break, as postal-mime does, so a tab folded into a boundary is
  refused rather than read as a space. A line is a delimiter when it is `--` and
  the boundary, optionally `--`, then optional spaces or tabs, as postal-mime
  reads it. A test runs both on the same mail.
- **Path.** From the signer through the signature's other certificates (in any
  order, self-issued ones left out) to one of the roots in
  `src/security/smime-roots.ts`, depth first, trying each candidate issuer (each
  pair verified once), at most 5 certificates; the first path that passes
  counts. Every certificate in the path and the root is inside its validity
  period at receipt (`archive_sources.received_at`), not at the check.
  Certificate signatures are RSA, RSA-PSS or ECDSA with SHA-256, SHA-384 or
  SHA-512 (SHA-1 and MD5 give `weak_algorithm`). No unknown critical extension.
  The signer is not a CA, has the `emailProtection` extended key usage and may
  sign (`digitalSignature` or `nonRepudiation`, or no key usage). Each CA has
  `cA` true, `keyCertSign`, its path length (the root's too), and, when it has
  an extended key usage, `emailProtection` or `anyExtendedKeyUsage`. The
  signer's addresses are within each CA's and the root's `rfc822Name` name
  constraints. A root with a "Distrust for S/MIME After" date trusts only
  signers whose `notBefore` is not later than that date.
- **Roots.** `src/security/smime-roots.ts` holds the roots of Mozilla's root
  store with the Email trust bit, from CCADB's report
  (`IncludedCACertificateReportPEMCSV`), with each one's SHA-256 (checked
  against the DER by the script and by a test) and distrust date.
  `mise run smime:roots` writes it again. The workflow `S/MIME roots` runs
  `node tools/smime-roots.mjs --check` on the 3rd of each month and opens (or
  updates) the issue "Update the S/MIME roots from Mozilla's root store" listing
  the roots added, removed or with a changed distrust date; it never changes the
  code.
- **Revocation.** The signer and each CA below the root against the CRLs their
  distribution points name, tried in order until one answers. A CRL counts when
  it is signed by the certificate's issuer, which may sign CRLs; it is complete
  (as for BIMI: no delta CRL, no unknown critical extension, an issuing
  distribution point naming addresses only); its `thisUpdate` is not in the
  future and its `nextUpdate` is (read by `parseCrl`: pkijs reads the list
  without its entries and checks the signature over the bytes as sent, then a
  DER walker reads each entry's serial, date, reason and critical mark, at most
  100,000; asn1js stops at 10,000 nodes, about 1,000 entries, and a whole
  16,000-entry list took over 100 MB; an entry with a critical extension refuses
  the list); and an issuing distribution point naming addresses names the one
  fetched (RFC 5280 6.3.3), since a list fetched over `http` could be another
  partition of the same CA. A certificate is `revoked` only when its
  `revocationDate` is at or before receipt; one revoked later for key compromise
  (reason 1) sets `key_compromise_later`, and the result stays as it is. A
  certificate already expired at the check (no longer listed by its CA) or
  without a distribution point makes the revocation `unchecked`, and so does a
  CRL that cannot be had; only a failure for now (network, timeout, HTTP 5xx,
  408 or 429) sets `revocation_retry`, and so does a lookup that throws (a
  catalog error). All checked gives `good`, with the oldest `thisUpdate` read.
- **Fetching.** `fetchLinkFile` with `checkBimiUrl` (`http` allowed), at most 5
  redirects each checked, 15 seconds, 4 MiB;
  `User-Agent: fumi-smime/1 (+https://github.com/risu729/fumi)`. A CRL read is
  kept in `smime_crls` with its entries in `smime_crl_entries` (serial,
  `revoked_at`, reason) until its `nextUpdate`, written in one batch so a list
  is never kept with only some of its entries; one pass reads each CRL once. The
  hourly pass drops a CRL a week past its `nextUpdate`. They stay in D1, not
  R2, because a check looks up one serial
  ([ADR 0024](adr/0024-verify-smime-signatures.md#amendment-2027-01-02-crls-stay-in-d1)).

## What is stored

`mail_smime` (migration `0058_smime.sql`) keeps per mail what held when it was
checked: `result`, `signature_sha256` (the SHA-256 of the signature part's
bytes, the attachment's `sha256`), `signer_json` (`organization`, `country`,
`commonName`, `emails` (at most 10), `validation` (`mailbox`, `organization`,
`sponsor` or `individual`, from the policy OID `2.23.140.1.5.x`), `issuer`,
`root`, `notBefore`, `notAfter`, `serial`, `sha256`), `signed_at` (the sender's
`signingTime`, by the sender's clock), `revocation`, `revocation_checked_at`,
`revocation_retry`, `key_compromise_later`, `checked_at`, `after_receipt` and
`attempts`.

The row is written as `check_failed` with `attempts` counted before any read, so
a check that never ends still counts; it is checked again only while it is
`check_failed` or has `revocation_retry` 1, at most 5 times, and a failure for
now leaves an earlier result as it was. The signature part checked must be the
one the MIME extraction saw: exactly one PKCS #7 signature attachment with that
SHA-256, else `bad_structure`.

## Scheduled pass

A temporary failure is tried again after 10 minutes by a
[task](mail-tasks.md#a-stage-of-a-mail). `repairMailSmime` runs in the hourly
sweep, after the BIMI pass, for what no task did: up to 5 mails of any
source whose record is to be checked again (original present, extraction
complete), last checked over 10 minutes ago; up to 5 live mails received since
`smime_settings.started_at` (the time the migration ran), between two days and
10 minutes ago, with no record or one to check again; then up to 30 mails of any
source received before `started_at`, newest first, recorded with `after_receipt`
1 (owner, 2026-12-18 16:56 UTC). It starts no further mail after 90 seconds.
Once none of those is left (a mail out of attempts counts as done),
`backfilled_at` is set and the pass stops looking for them. Until then each pass
reads every complete extraction's `attachments_json` to find signed mail (about
50,000 rows in 2026-12), about 70 passes for the 2,162 signed mails measured on
2026-12-18; afterwards the query stops at `smime_settings`. The log has
`mail_smime` with `checked`, `failed` and `backfilled`. The Workflow step has a
3 minute timeout and one retry.

## Showing it

`src/security/smime-view.ts` reads `mail_smime`; it never loads the certificate
code. A mail whose check still fails for now, was not checked yet, or is
`not_signed` shows nothing.

- **Details.** "How it arrived" (the mail page's details) ends with an S/MIME
  row (`MailSender.smime`), below BIMI, for live and imported mail: "Body signed
  by" the certificate's organization and country (else its first email address:
  a common name may be one the CA did not validate) for `signed`, else one line
  with the reason (for example "The body was changed after it was signed.").
  When the path to a trusted root passed (`signed`, `address_mismatch`), the
  certificate's addresses, its validation type ("Organization validated", from
  the policy OID), "Issued by" the issuing CA and the root, the validity period,
  the revocation state, and a key compromise revoked after the mail arrived,
  then "Signed … (sender's clock)" from `signingTime`, when fumi checked it (on
  arrival or after), and "Subject, From, To and Date are not covered by the
  signature." Any other failure is its one line: a signature that failed shows
  none of its words.
- **Attachments.** The signature part leaves the mail page's files,
  the list's `files` count and paperclip, and `read_email`'s `attachments`,
  matched by `signature_sha256` and the PKCS #7 type, for results that read the
  mail as a `multipart/signed` (all but `bad_structure`, `not_signed` and
  `check_failed`: a malformed mail keeps every part) (ADR 0024 decision 6). The
  part can still be fetched by its index, and the original keeps it.
  `attachment_count`, the routing input `hasAttachments` and `has:attachment`
  still count it.
- **MCP.** `read_email` (`full` and `metadata`, and the tools that read mail as
  it does) carries `smime`: `result`, `covers` (`"body"`), `signer`
  (`organization`, `country`, `common_name`, `emails`, `validation`, `issuer`,
  `root`, `not_before`, `not_after`; null unless the path passed), `signed_at`,
  `revocation`, `revocation_checked_at`, `key_compromise_later`, `checked_at`
  and `after_receipt`; null for a mail with nothing to show.
