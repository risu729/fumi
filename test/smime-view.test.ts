import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readMail } from "../src/mail/mail-read.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { readMailSmime, smimeForMcp } from "../src/security/smime-view.ts";
import { webMail } from "../src/web/web-mail.ts";
import { clearMail, insertMail } from "./synthetic-live-mail.ts";

// Synthetic signers, addresses and hashes only.
const reader: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
const now = Date.parse("2026-12-18T09:00:00.000Z");
const mail = () => webMail(env, reader, "Asia/Tokyo", () => now);
const signature = "5".repeat(64);
const signer = {
  organization: "Example Bank Ltd.",
  country: "JP",
  commonName: "Example Bank notices",
  emails: ["notice@example.com"],
  validation: "organization",
  issuer: "Synthetic S/MIME CA",
  root: "Synthetic Email Root",
  notBefore: "2026-01-01T00:00:00.000Z",
  notAfter: "2027-01-01T00:00:00.000Z",
  serial: "01",
  sha256: "6".repeat(64),
};
const parts = [
  {
    index: 0,
    filename: "statement.pdf",
    mimeType: "application/pdf",
    key: "synthetic/part/0",
    size: 10,
    sha256: "7".repeat(64),
  },
  {
    index: 1,
    filename: "smime.p7s",
    mimeType: "application/pkcs7-signature",
    key: "synthetic/part/1",
    size: 20,
    sha256: signature,
  },
];

async function insertSmime(rawKey: string, result: string, afterReceipt = 0) {
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO mail_smime (raw_key,result,signature_sha256,signer_json,signed_at,revocation,
       revocation_checked_at,revocation_retry,key_compromise_later,checked_at,after_receipt,attempts)
     VALUES (?,?,?,?,'2026-12-11T02:59:00.000Z',?,?,0,0,?,?,1)`,
  )
    .bind(
      rawKey,
      result,
      result === "check_failed" ? null : signature,
      result === "check_failed" ? null : JSON.stringify(signer),
      result === "signed" ? "good" : null,
      result === "signed" ? "2026-12-10T00:00:00.000Z" : null,
      Date.parse("2026-12-11T03:01:00.000Z"),
      afterReceipt,
    )
    .run();
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
  // The body every synthetic mail names (test/synthetic-live-mail.ts).
  await env.MAIL_ARCHIVE.put(
    "synthetic/body-json",
    JSON.stringify({ text: "Synthetic notice.", html: null }),
  );
});

describe("S/MIME view", () => {
  it("reads a signed mail's record, and nothing for a pending or unsigned check", async () => {
    await insertSmime("ingest/signed/raw.eml", "signed");
    const smime = await readMailSmime(env.MAIL_CATALOG, "ingest/signed/raw.eml");
    expect(smime).toEqual({
      result: "signed",
      signer: {
        organization: "Example Bank Ltd.",
        country: "JP",
        commonName: "Example Bank notices",
        emails: ["notice@example.com"],
        validation: "organization",
        issuer: "Synthetic S/MIME CA",
        root: "Synthetic Email Root",
        notBefore: "2026-01-01T00:00:00.000Z",
        notAfter: "2027-01-01T00:00:00.000Z",
      },
      signedAt: "2026-12-11T02:59:00.000Z",
      revocation: "good",
      revocationCheckedAt: "2026-12-10T00:00:00.000Z",
      keyCompromiseLater: false,
      checkedAt: "2026-12-11T03:01:00.000Z",
      afterReceipt: false,
    });
    expect(smimeForMcp(smime)).toMatchObject({
      result: "signed",
      covers: "body",
      signer: { organization: "Example Bank Ltd.", common_name: "Example Bank notices" },
      revocation: "good",
    });
    await insertSmime("ingest/failing/raw.eml", "check_failed");
    await insertSmime("ingest/nested/raw.eml", "not_signed");
    expect(await readMailSmime(env.MAIL_CATALOG, "ingest/failing/raw.eml")).toBeNull();
    expect(await readMailSmime(env.MAIL_CATALOG, "ingest/nested/raw.eml")).toBeNull();
    expect(await readMailSmime(env.MAIL_CATALOG, "ingest/none/raw.eml")).toBeNull();
    expect(smimeForMcp(null)).toBeNull();
  });

  it("shows no signer facts when the certificate itself did not pass", async () => {
    await insertSmime("ingest/untrusted/raw.eml", "untrusted");
    // Words of a signature that failed are not shown, the signing time included.
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_smime SET key_compromise_later=1, revocation='good' WHERE raw_key=?",
    )
      .bind("ingest/untrusted/raw.eml")
      .run();
    const untrusted = await readMailSmime(env.MAIL_CATALOG, "ingest/untrusted/raw.eml");
    expect(untrusted).toMatchObject({
      result: "untrusted",
      signer: null,
      signedAt: null,
      revocation: null,
      revocationCheckedAt: null,
      keyCompromiseLater: false,
    });
    expect(smimeForMcp(untrusted)).toMatchObject({ signer: null, signed_at: null });
    await insertSmime("ingest/mismatch/raw.eml", "address_mismatch");
    expect(await readMailSmime(env.MAIL_CATALOG, "ingest/mismatch/raw.eml")).toMatchObject({
      result: "address_mismatch",
      signer: { organization: "Example Bank Ltd." },
      signedAt: "2026-12-11T02:59:00.000Z",
    });
  });

  it("hides the checked signature part and puts smime in the details and read_messages", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-signed", {
      rawKey: "ingest/signed/raw.eml",
      attachments: parts,
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-malformed", {
      rawKey: "ingest/malformed/raw.eml",
      receivedAt: "2026-12-11T02:00:00.000Z",
      attachments: parts,
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-imported", {
      rawKey: "gmail/imported/raw.eml",
      receivedAt: "2026-12-10T02:00:00.000Z",
      sourceKind: "gmail",
      attachments: [parts[1]],
    });
    // A signature part other than the one checked (another hash) stays.
    await insertMail(env.MAIL_CATALOG, "synthetic-other", {
      rawKey: "ingest/other/raw.eml",
      receivedAt: "2026-12-11T01:00:00.000Z",
      attachments: [parts[0]!, { ...parts[1]!, sha256: "8".repeat(64) }],
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-untrusted", {
      rawKey: "ingest/untrusted/raw.eml",
      receivedAt: "2026-12-11T00:30:00.000Z",
      attachments: parts,
    });
    await insertSmime("ingest/signed/raw.eml", "signed");
    // A malformed mail keeps every part: it may not be what it claims.
    await insertSmime("ingest/malformed/raw.eml", "bad_structure");
    await insertSmime("gmail/imported/raw.eml", "signed", 1);
    await insertSmime("ingest/other/raw.eml", "signed");
    // A signature that did not check is still the part fumi read as the signature.
    await insertSmime("ingest/untrusted/raw.eml", "untrusted");

    const list = await mail().list(null);
    if (list.status !== "ready") throw new Error(list.status);
    expect(
      Object.fromEntries(
        list.rows
          .filter((row) => row.id !== "mail_synthetic-imported")
          .map((row) => [row.id, row.files]),
      ),
    ).toEqual({
      "mail_synthetic-signed": 1,
      "mail_synthetic-malformed": 2,
      "mail_synthetic-other": 2,
      "mail_synthetic-untrusted": 1,
    });
    expect(
      (
        (await readMail(env, reader, "mail_synthetic-other", "full")) as {
          attachments: unknown[];
        }
      ).attachments,
    ).toHaveLength(2);
    expect(
      (
        (await readMail(env, reader, "mail_synthetic-untrusted", "full")) as {
          attachments: unknown[];
        }
      ).attachments,
    ).toHaveLength(1);
    const page = await mail().read("mail_synthetic-signed");
    expect(page).toMatchObject({
      mail: { attachments: [expect.objectContaining({ name: "statement.pdf" })] },
    });
    if (page.status !== "ready") throw new Error(page.status);
    expect(page.mail.attachments).toHaveLength(1);
    expect(await mail().details("mail_synthetic-signed")).toMatchObject({
      sender: { smime: { result: "signed", signer: { organization: "Example Bank Ltd." } } },
    });
    const full = await readMail(env, reader, "mail_synthetic-signed", "full");
    expect(full).toMatchObject({ smime: { result: "signed", covers: "body" } });
    expect((full as { attachments: { filename: string }[] }).attachments).toEqual([
      expect.objectContaining({ filename: "statement.pdf" }),
    ]);
    expect(await readMail(env, reader, "mail_synthetic-malformed", "metadata")).toMatchObject({
      smime: { result: "bad_structure", signer: null },
    });
    // Imported mail is checked too, and its signature part is hidden as well.
    const imported = await readMail(env, reader, "mail_synthetic-imported", "full");
    expect(imported).toMatchObject({ smime: { result: "signed", after_receipt: true } });
    expect((imported as { attachments: unknown[] }).attachments).toEqual([]);
  });
});
