import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bimiForMcp, readMailBimi } from "../src/security/bimi-view.ts";
import { readMail } from "../src/mail/mail-read.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { webMail } from "../src/web/web-mail.ts";
import { clearMail, insertMail } from "./synthetic-live-mail.ts";

// Synthetic domains, holders and hashes only.
const reader: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
const now = Date.parse("2026-12-12T07:00:00.000Z");
const mail = () => webMail(env, reader, "Asia/Tokyo", () => now);
const logo = "d".repeat(64);
const certificate = "e".repeat(64);
const summary = {
  kind: "vmc",
  markType: "Registered Mark",
  holder: "Example Corp",
  country: "US",
  trademarkOffice: "USPTO",
  trademarkCountry: "US",
  trademarkNumber: "1234567",
  priorUseEvidence: null,
  issuer: "Synthetic Mark CA",
  root: "Synthetic Mark Root",
  notBefore: "2026-01-01T00:00:00.000Z",
  notAfter: "2027-01-01T00:00:00.000Z",
  domains: Array.from({ length: 12 }, (_, index) => `d${index}.example.com`),
  serial: "01",
};

async function insertBimi(
  rawKey: string,
  result: string,
  options: { logo?: boolean; failure?: string } = {},
) {
  const shows = options.logo ?? ["vmc", "cmc", "self_asserted"].includes(result);
  const read = result === "vmc" || options.failure !== undefined;
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO mail_bimi (raw_key,result,from_domain,record_domain,certificate_sha256,
       certificate_failure,logo_sha256,revocation,checked_at,after_receipt,attempts)
     VALUES (?,?,'example.com','example.com',?,?,?,?,?,0,1)`,
  )
    .bind(
      rawKey,
      result,
      read ? certificate : null,
      options.failure ?? null,
      shows ? logo : null,
      result === "vmc" ? "good" : null,
      Date.parse("2026-12-12T06:00:00.000Z"),
    )
    .run();
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
  await env.MAIL_CATALOG.exec("DELETE FROM bimi_certificates; DELETE FROM bimi_logos;");
  await env.MAIL_CATALOG.prepare(
    "INSERT INTO bimi_certificates (sha256,pem,summary_json,created_at) VALUES (?,'pem',?,0)",
  )
    .bind(certificate, JSON.stringify(summary))
    .run();
});

describe("BIMI view", () => {
  it("reads a mail's record with its certificate, and nothing for a pending check", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-vmc", { rawKey: "ingest/vmc/raw.eml" });
    await insertBimi("ingest/vmc/raw.eml", "vmc");
    const bimi = await readMailBimi(env.MAIL_CATALOG, "ingest/vmc/raw.eml");
    expect(bimi).toEqual({
      result: "vmc",
      kind: "vmc",
      logo: `/api/web/bimi/${logo}.png`,
      recordDomain: "example.com",
      checkedAt: "2026-12-12T06:00:00.000Z",
      afterReceipt: false,
      certificateFailure: null,
      revocation: "good",
      certificate: expect.objectContaining({
        holder: "Example Corp",
        trademarkNumber: "1234567",
        domains: summary.domains.slice(0, 10),
        moreDomains: 2,
      }),
    });
    expect(bimiForMcp(bimi)).toEqual({
      result: "vmc",
      kind: "vmc",
      record_domain: "example.com",
      certificate_failure: null,
      holder: "Example Corp",
      mark_type: "Registered Mark",
      trademark: { office: "USPTO", country: "US", number: "1234567" },
      issuer: "Synthetic Mark CA",
      not_after: "2027-01-01T00:00:00.000Z",
      revocation: "good",
      checked_at: "2026-12-12T06:00:00.000Z",
      after_receipt: false,
    });
    await insertBimi("ingest/failing/raw.eml", "check_failed");
    expect(await readMailBimi(env.MAIL_CATALOG, "ingest/failing/raw.eml")).toBeNull();
    expect(await readMailBimi(env.MAIL_CATALOG, "ingest/none/raw.eml")).toBeNull();
  });

  it("shows none of a certificate's facts when it did not count for the mail", async () => {
    // A look-alike domain naming another brand's certificate, whose summary a passing
    // read of that brand's mail stored.
    await insertBimi("ingest/lookalike/raw.eml", "self_asserted", {
      failure: "certificate_domain",
    });
    const bimi = await readMailBimi(env.MAIL_CATALOG, "ingest/lookalike/raw.eml");
    expect(bimi).toMatchObject({
      kind: "self_asserted",
      certificateFailure: "certificate_domain",
      certificate: null,
    });
    expect(bimiForMcp(bimi)).toMatchObject({ holder: null, mark_type: null, trademark: null });
  });

  it("puts the logo on the list row, the page and the details, and bimi in read_email", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-logo", { rawKey: "ingest/logo/raw.eml" });
    await insertMail(env.MAIL_CATALOG, "synthetic-plain", {
      rawKey: "ingest/plain/raw.eml",
      receivedAt: "2026-12-11T02:00:00.000Z",
    });
    await insertBimi("ingest/logo/raw.eml", "vmc");
    await insertBimi("ingest/plain/raw.eml", "no_record");
    const list = await mail().list(null);
    if (list.status !== "ready") throw new Error(list.status);
    expect(list.rows.map((row) => [row.id, row.logo])).toEqual([
      ["mail_synthetic-logo", `/api/web/bimi/${logo}.png`],
      ["mail_synthetic-plain", null],
    ]);
    const page = await mail().read("mail_synthetic-logo");
    expect(page).toMatchObject({ mail: { logo: `/api/web/bimi/${logo}.png` } });
    const details = await mail().details("mail_synthetic-plain");
    expect(details).toMatchObject({
      sender: { bimi: { result: "no_record", kind: null, logo: null, certificate: null } },
    });
    expect(await readMail(env, reader, "mail_synthetic-logo", "metadata")).toMatchObject({
      bimi: { result: "vmc", holder: "Example Corp" },
    });
    // Imported mail has none.
    await insertMail(env.MAIL_CATALOG, "synthetic-imported", {
      rawKey: "gmail/imported/raw.eml",
      sourceKind: "gmail",
    });
    await insertBimi("gmail/imported/raw.eml", "vmc");
    expect(await readMail(env, reader, "mail_synthetic-imported", "metadata")).toMatchObject({
      bimi: null,
    });
  });
});
