// What fumi shows of a mail's S/MIME check (ADR 0024 decisions 5 and 6, docs/smime.md):
// the record of one mail as the web client and `read_messages` show it, and which part is
// its signature. The check itself is src/security/smime.ts; this module reads `mail_smime` only, so
// the web client never loads the certificate code.

import type { SmimeSigner } from "./smime.ts";
import type { MailSmime } from "../shared/mail-facts.ts";

/** What `attachments_json` of an extraction is LIKE when it has a PKCS #7 signature part:
 * only such mail is checked. */
export const SIGNATURE_PART = "%pkcs7-signature%";

/**
 * Results whose signature part is the one checked: the mail is a top-level
 * `multipart/signed` whose two parts fumi read as the MIME extraction did, so that part
 * leaves the attachments (decision 6). `bad_structure` is not one: the mail may not be
 * what it claims, so every part stays.
 */
const READ_RESULTS = [
  "signed",
  "address_mismatch",
  "revoked",
  "expired",
  "untrusted",
  "weak_algorithm",
  "bad_signature",
  "content_changed",
];

/** Results whose path to a trusted root passed: the signer's facts are the CA's. */
const PATH_PASSED = new Set(["signed", "address_mismatch"]);

/**
 * SQL of the SHA-256 of the signature part a mail hides, for an archive source aliased
 * `alias`; null when it hides none.
 */
export const smimeSignatureSql = (alias: string) =>
  `(SELECT ms.signature_sha256 FROM mail_smime ms WHERE ms.raw_key=${alias}.raw_key
     AND ms.result IN (${READ_RESULTS.map((result) => `'${result}'`).join(",")}))`;

/** Whether an attachment is the signature part a mail hides (`smimeSignatureSql`). */
export function isSmimeSignature(
  entry: { mimeType: string; sha256?: string | null },
  signatureSha256: string | null,
) {
  return (
    signatureSha256 !== null &&
    entry.sha256 === signatureSha256 &&
    /^application\/(?:x-)?pkcs7-signature$/i.test(entry.mimeType)
  );
}

interface SmimeRow {
  result: string;
  signer_json: string | null;
  signed_at: string | null;
  revocation: "good" | "revoked" | "unchecked" | null;
  revocation_checked_at: string | null;
  key_compromise_later: number;
  checked_at: number;
  after_receipt: number;
}

/**
 * The S/MIME record of one mail as it was checked, live or imported; null when it has
 * none (no signature part, not a top-level `multipart/signed`, not checked yet, or a
 * check still failing for now, which says nothing). The signer's facts, the signing time
 * and the revocation only when the path to a trusted root passed: a signature that failed
 * shows none of its words.
 */
export async function readMailSmime(db: D1Database, rawKey: string): Promise<MailSmime | null> {
  const row = await db
    .prepare(
      `SELECT result,signer_json,signed_at,revocation,revocation_checked_at,
         key_compromise_later,checked_at,after_receipt
       FROM mail_smime WHERE raw_key=? AND result NOT IN ('check_failed','not_signed')`,
    )
    .bind(rawKey)
    .first<SmimeRow>();
  if (!row) return null;
  const signer =
    PATH_PASSED.has(row.result) && row.signer_json
      ? (JSON.parse(row.signer_json) as SmimeSigner)
      : null;
  return {
    result: row.result,
    signer: signer && {
      organization: signer.organization,
      country: signer.country,
      commonName: signer.commonName,
      emails: signer.emails,
      validation: signer.validation,
      issuer: signer.issuer,
      root: signer.root,
      notBefore: signer.notBefore,
      notAfter: signer.notAfter,
    },
    signedAt: signer ? row.signed_at : null,
    revocation: signer ? row.revocation : null,
    revocationCheckedAt: signer ? row.revocation_checked_at : null,
    keyCompromiseLater: signer !== null && row.key_compromise_later === 1,
    checkedAt: new Date(row.checked_at).toISOString(),
    afterReceipt: row.after_receipt === 1,
  };
}

/** The record as `read_messages` carries it (ADR 0024 decision 5), in its snake case. */
export function smimeForMcp(smime: MailSmime | null) {
  if (!smime) return null;
  const signer = smime.signer;
  return {
    result: smime.result,
    /** The signature covers the body only, never Subject, From, To or Date. */
    covers: "body" as const,
    signer: signer && {
      organization: signer.organization,
      country: signer.country,
      common_name: signer.commonName,
      emails: signer.emails,
      validation: signer.validation,
      issuer: signer.issuer,
      root: signer.root,
      not_before: signer.notBefore,
      not_after: signer.notAfter,
    },
    signed_at: smime.signedAt,
    revocation: smime.revocation,
    revocation_checked_at: smime.revocationCheckedAt,
    key_compromise_later: smime.keyCompromiseLater,
    checked_at: smime.checkedAt,
    after_receipt: smime.afterReceipt,
  };
}
