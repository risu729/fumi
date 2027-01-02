# ADR 0024: Verify S/MIME signatures and show who signed the body

Status: accepted by the owner on 2026-12-18. On 2026-12-12 at 04:57 UTC the
owner asked for S/MIME support to start on 2026-12-18 16:00 JST ("implement
S/MIME support once it is Fri 4 pm JST, because of the token limit"). Shown a
reviewed proposal, the owner chose at 16:56 UTC the recommended option
("go ahead as recommended"): check imported mail as well as live mail, and trust
the roots of Mozilla's root store that carry the Email trust bit. The check
order, the limits, the storage, the wording and the points marked (agent) were
chosen by agents and are not confirmed by the owner. Implemented: the check, its
storage, the roots refresh and the display ([S/MIME signatures](../smime.md)).

Date: 2026-12-18

## Context

- S/MIME (Secure/MIME, [RFC 8551](https://www.rfc-editor.org/rfc/rfc8551.html))
  signs a mail with an X.509 certificate. The common form is `multipart/signed`:
  the first part is the signed content, the second an
  `application/pkcs7-signature` part (`smime.p7s`) holding a CMS (Cryptographic
  Message Syntax, [RFC 5652](https://www.rfc-editor.org/rfc/rfc5652.html))
  `SignedData` with the signer's certificate and its CAs (certificate
  authorities). The signature covers only the signed part: the outer `Subject`,
  `From`, `To` and `Date` are not signed.
- fumi did not check S/MIME. The web client and `read_email` listed `smime.p7s`
  as an attachment.
- Measured on production on 2026-12-18:
  - Mail with an `application/pkcs7-signature` part: 110 live (of 3,076), 2,052
    imported from Gmail (of 48,563), none from the Outlook PST. No
    `application/pkcs7-mime` (opaque signed or encrypted) mail.
  - The senders are financial institutions and government services. Three CA
    companies issue all of them: Cybertrust Japan (root SECOM Security
    Communication RootCA2), GlobalSign (GlobalSign Secure Mail Root R45) and
    DigiCert (DigiCert Assured ID Root G2), all with organization certificates
    whose subject names the company, its corporate number and the mailbox. All
    three roots are in Mozilla's store with the Email trust bit. Every sample
    carries its intermediate CA.
  - The signed part as stored in R2 hashes to the signature's `messageDigest` in
    10 of 10 live samples (one per sender) and 16 of 16 random imported samples,
    all with SHA-256 and CRLF line ends.
  - The From address is in the signer's certificate for 13 of 13 live From
    addresses and 31 of 33 imported ones; the two others carry another sender's
    signature.
  - `pkijs`, already used for BIMI
    ([ADR 0018](0018-show-bimi-logos-verified-by-fumi.md)), reads these
    signatures, including the BER indefinite-length encoding most senders use,
    and the signature verifies.
  - CRLs (certificate revocation lists): Cybertrust 557 B, DigiCert 128 KB
    (2,936 entries), GlobalSign 674 KB (16,035 entries), each renewed weekly.
    Cybertrust's certificates name no OCSP responder.
  - Mozilla sets a root's "Distrust for S/MIME After" date 18 years after its
    key was made, which puts SECOM Security Communication RootCA2 (2009) at
    about 2027-05.

## Decision

1. **Which mail.** Any archived mail, live or imported (owner, 16:56 UTC), whose
   top-level header has exactly one `Content-Type`, which is `multipart/signed`
   with one `boundary` and `protocol` `application/pkcs7-signature` (or
   `application/x-pkcs7-signature`), no top-level `Content-Transfer-Encoding`
   other than `7bit`, `8bit` or `binary`, and exactly two parts followed by the
   closing delimiter, the second typed `application/pkcs7-signature` or
   `application/x-pkcs7-signature`. A signed part nested deeper and
   `application/pkcs7-mime` are not checked (agent).
2. **The checks** (agent), on the raw bytes; each failure is the stored result:
   1. **Structure.** The signed content is the exact bytes between the CRLF
      ending the first boundary line and the CRLF before the second, with no
      line-end repair. The body parts and attachments fumi shows from MIME
      extraction lie inside the signed range (`bad_structure` otherwise).
   2. **CMS.** `SignedData`, detached, `eContentType` `id-data`, exactly one
      `SignerInfo` (`bad_structure`).
   3. **Signature.** Signed attributes with `contentType` `id-data` and exactly
      one `messageDigest`, equal to the digest of the signed content under the
      `SignerInfo`'s `digestAlgorithm` (SHA-256, SHA-384 or SHA-512). The signer
      certificate is the one the `SignerInfo`'s `sid` names (issuer and serial
      number, or subject key identifier), never chosen by position; its key
      verifies the signature over the signed attributes: RSA of 2,048 to 8,192
      bits (PKCS #1 v1.5 or PSS) or ECDSA P-256 or P-384. Results
      `content_changed` (digest), `bad_signature`, `weak_algorithm` (SHA-1, MD5
      or a smaller key).
   4. **Path.** At most five certificates from the signer certificate to a root
      of Mozilla's store with the Email trust bit (owner, 16:56 UTC), using only
      the certificates in the signature and trying every candidate issuer. CAs
      have `cA` true, their path length and `keyCertSign`, and `emailProtection`
      if they carry an extended key usage; the signer certificate has
      `emailProtection` (S/MIME Baseline Requirements 7.1.2.3) and
      `digitalSignature` or `nonRepudiation`, and is not a CA. A root's
      "Distrust for S/MIME After" date is compared with the signer certificate's
      `notBefore`. Result `untrusted`.
   5. **Time.** Every certificate in the path is inside its validity period at
      the time fumi received the mail: arrival for live mail, the receive time
      Gmail recorded for imported mail (`archive_sources.received_at`). Not the
      time of the check, and not the sender-written `signingTime`. Result
      `expired`.
   6. **Address.** The single `From` mailbox, read on the raw header as BIMI
      reads it, equals an `rfc822Name` of the signer certificate (or its subject
      email address when it has none), compared without regard to case.
      Otherwise `address_mismatch`: the body's signature is good, but the
      certificate is another address's.
   7. **Revocation.** The signer certificate and each CA below the root against
      the CRLs their distribution points name, with the CRL code of ADR 0018
      extended to keep each entry's revocation date and reason. A certificate
      counts as `revoked` only when its revocation date is at or before the
      receive time, since senders revoke a replaced certificate ("superseded")
      and older mail stays good; a later revocation for `keyCompromise` is shown
      as a warning beside a passing result. A CRL that cannot be had leaves a
      passing result with revocation "not checked" and is retried; a certificate
      already expired when checked is no longer on its CRL, so its revocation
      stays "not checked".
3. **Checked once and kept** (agent). A step of the receipt workflow checks live
   mail after the steps that the notification and search wait on, with short
   retries. A scheduled repair pass retries temporary failures and checks the
   mail already in the archive (live and imported), a few dozen at a time,
   newest first, marking those records as checked after receipt. D1 keeps per
   mail the result, the signer certificate's facts, the path, the revocation
   state, the SHA-256 of the signature part and the time of the check.
4. **Roots** (agent). A generated file lists the roots with Mozilla's Email
   trust bit from CCADB's report of Mozilla's included CAs, with their SHA-256
   and S/MIME distrust dates; a test checks each SHA-256 against its
   certificate. A monthly GitHub Actions job compares the file with CCADB's
   current report and opens an issue when the store changed, for an agent to
   regenerate it in a reviewed pull request.
5. **Showing it.** "How it arrived" on the mail page gets an S/MIME row in the
   layout of the BIMI certificate facts: "Body signed by" the subject's
   organization and country with the certificate's address, the validation type
   from the S/MIME Baseline Requirements policy OID (mailbox, organization,
   sponsor or individual validated; none shown for older certificates without
   one), the issuer and root, the validity period, the revocation state, the
   sender-written signing time, when fumi checked it, and the sentence "Subject,
   From and Date are not covered by the signature." A failure is one line with
   its reason. `read_email` (`full` and `metadata`) carries `smime` with the
   same facts and `covers: "body"`; null for mail without a signature.
6. **Hiding `smime.p7s`.** The signature part of a mail that passed decision 1,
   matched by the stored SHA-256, leaves the mail page's attachments, the mail
   list's attachment mark and count, and `read_email`'s attachments. A `.p7s`
   sent as an ordinary file stays. The raw original keeps every part.
   `attachment_count`, the routing input `hasAttachments` and the
   `has:attachment` search do not change (agent).
7. **Shown, not used.** No routing rule, classifier or owner reads the result,
   as for BIMI (ADR 0018 decision 6). It can become a rule input by a later
   decision.

## Consequences

- A signed mail shows the sender's verified company name. Because the signature
  covers only the body, a body copied from a genuine signed mail into a new mail
  with another Subject and Date still shows as signed; the row says so, and for
  live mail DKIM and DMARC still judge the From domain.
- Imported mail gets the same check without any fetch except CRLs; its
  revocation is mostly "not checked", since expired certificates leave their
  CRLs.
- The Worker grows by the roots file (about 83 roots, some 120 KB of DER).
- The GlobalSign CRL (674 KB) is the largest object read; its entries are stored
  in D1 rows, not one value, and it is fetched about once a week.
- When Mozilla removes a root or sets its distrust date, mail checked later
  follows the regenerated file; mail already checked keeps its record.
- `has:attachment` and the routing input still count the signature part, while
  the list no longer shows a mark for it.

## Alternatives

- **Pinning the three roots seen today**, as BIMI pins its issuers: a sender
  with another CA, or a sender moving to SECOM's newer S/MIME root, would show
  `untrusted` until the pin is edited.
- **Live mail only**: the owner chose to check imported mail too.
- **Checking at view time**: no storage, but the mail page and every
  `read_email` would read the whole original and the CRLs, and a result would
  change with today's CRLs.
- **Validity at `signingTime` or at the time of the check**: `signingTime` is
  written by the sender; the time of the check would mark every older mail
  expired.
- **Hiding every `application/pkcs7-signature` part**: would hide detached
  signatures sent as files (for a PDF, say).

## Amendment 2027-01-02: CRLs stay in D1

[#774](https://github.com/risu729/fumi/issues/774) moved the BIMI logos to R2
and asked whether the CRLs should follow. The owner decided on 2027-01-02 08:17
UTC that they stay in D1:

- **They are small.** Production had 9 CRLs with 19,091 entries in all at that
  time, 16,185 of them from one GlobalSign CRL. From the lengths of their text
  that is an estimated 1.2 MB, about 0.1% of the 917 MB in D1.
- **They are searched, not read whole.** A check looks up one serial by the
  primary key of `smime_crl_entries`. An object in R2 would have to be read and
  searched for every check, or need an index of its own.
- **They are replaced.** A new CRL takes the place of the old one in one batch.
  In R2 that would need a new object for each version and a cleanup of old ones.

A logo is the opposite: read whole, never changed, and never searched.
