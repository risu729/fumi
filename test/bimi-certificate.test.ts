import { describe, expect, it } from "vitest";
import {
  checkMarkCertificate,
  checkRevocation,
  pemBlocks,
  readCrl,
} from "../src/security/bimi-certificate.ts";
import { BIMI_ROOTS } from "../src/security/bimi-roots.ts";
import {
  NOW,
  TINY_PS_LOGO,
  chainPem,
  createAuthority,
  createCrl,
  createLeaf,
} from "./bimi-fixtures.ts";

const hex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");

describe("pinned BIMI roots", () => {
  it("lists each root with the SHA-256 of its own DER", async () => {
    expect(BIMI_ROOTS.map((root) => root.name)).toEqual([
      "DigiCert Verified Mark Root CA",
      "GlobalSign Verified Mark Root R42",
      "SSL.com VMC RSA Root CA 2024",
      "SSL.com VMC ECC Root CA 2024",
    ]);
    const digests = await Promise.all(
      BIMI_ROOTS.map((root) => crypto.subtle.digest("SHA-256", pemBlocks(root.pem)[0]!)),
    );
    expect(digests.map(hex)).toEqual(BIMI_ROOTS.map((root) => root.sha256));
  });
});

describe("checkMarkCertificate", () => {
  it("accepts a VMC and returns its summary and logo", async () => {
    const authority = await createAuthority();
    const leaf = await createLeaf(authority);
    const roots = [{ name: "Synthetic Mark Root", pem: authority.rootPem }];
    const result = await checkMarkCertificate(
      chainPem(leaf, authority),
      ["example.com"],
      NOW,
      roots,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.certificate.summary).toMatchObject({
      kind: "vmc",
      markType: "Registered Mark",
      holder: "Example Corp",
      country: "JP",
      trademarkOffice: "Japan Patent Office",
      trademarkNumber: "1234567",
      issuer: "Synthetic Mark CA",
      root: "Synthetic Mark Root",
      domains: ["example.com"],
    });
    expect(new TextDecoder().decode(result.certificate.svg)).toBe(TINY_PS_LOGO);
    expect(result.certificate.path).toHaveLength(3);
  });

  it("accepts a CMC with its prior-use evidence, without the pilot extension", async () => {
    const authority = await createAuthority();
    const leaf = await createLeaf(authority, { markType: "Prior Use Mark" });
    const roots = [{ name: "Synthetic Mark Root", pem: authority.rootPem }];
    const result = await checkMarkCertificate(
      chainPem(leaf, authority),
      ["example.com"],
      NOW,
      roots,
    );
    expect(result.ok && result.certificate.summary.kind).toBe("cmc");
    expect(result.ok && result.certificate.summary.priorUseEvidence).toMatch(
      /^https:\/\/web\.archive/,
    );
  });

  it("finds the root when the PEM leaves it out", async () => {
    const authority = await createAuthority();
    const leaf = await createLeaf(authority);
    const pem = chainPem(leaf, authority).replace(authority.rootPem, "");
    const roots = [{ name: "Synthetic Mark Root", pem: authority.rootPem }];
    expect((await checkMarkCertificate(pem, ["example.com"], NOW, roots)).ok).toBe(true);
  });

  it("matches the organizational domain and default._bimi names", async () => {
    const authority = await createAuthority();
    const roots = [{ name: "Synthetic Mark Root", pem: authority.rootPem }];
    const org = await createLeaf(authority, { domains: ["example.com"] });
    expect(
      (
        await checkMarkCertificate(
          chainPem(org, authority),
          ["mail.example.com", "example.com"],
          NOW,
          roots,
        )
      ).ok,
    ).toBe(true);
    const selector = await createLeaf(authority, { domains: ["default._bimi.example.net"] });
    expect(
      (await checkMarkCertificate(chainPem(selector, authority), ["example.net"], NOW, roots)).ok,
    ).toBe(true);
  });

  it.each([
    ["a domain it does not name", {}, ["example.org"], "certificate_domain"],
    [
      "an expired leaf",
      { notAfter: new Date(NOW.getTime() - 1000) },
      ["example.com"],
      "certificate_expired",
    ],
    [
      "a leaf not yet valid",
      { notBefore: new Date(NOW.getTime() + 1000) },
      ["example.com"],
      "certificate_not_yet_valid",
    ],
    ["no BIMI usage on the leaf", { usage: false }, ["example.com"], "certificate_usage"],
    ["no SCT", { sct: false }, ["example.com"], "certificate_not_logged"],
    [
      "an unknown mark type",
      { markType: "Pending Mark" },
      ["example.com"],
      "certificate_mark_type",
    ],
    [
      "an unknown critical extension",
      { extraCritical: "1.2.3.4" },
      ["example.com"],
      "certificate_critical_extension",
    ],
    ["a logo whose hash differs", { hashOf: "<svg/>" }, ["example.com"], "certificate_logo"],
  ] as const)("refuses %s", async (_, options, domains, reason) => {
    const authority = await createAuthority();
    const leaf = await createLeaf(authority, options);
    const roots = [{ name: "Synthetic Mark Root", pem: authority.rootPem }];
    expect(await checkMarkCertificate(chainPem(leaf, authority), [...domains], NOW, roots)).toEqual(
      {
        ok: false,
        reason,
      },
    );
  });

  it("refuses an issuing CA without the BIMI usage", async () => {
    const authority = await createAuthority({ caUsage: false });
    const leaf = await createLeaf(authority);
    const roots = [{ name: "Synthetic Mark Root", pem: authority.rootPem }];
    expect(
      await checkMarkCertificate(chainPem(leaf, authority), ["example.com"], NOW, roots),
    ).toEqual({
      ok: false,
      reason: "certificate_usage",
    });
  });

  it("refuses a chain to a root that is not pinned", async () => {
    const authority = await createAuthority();
    const leaf = await createLeaf(authority);
    expect(await checkMarkCertificate(chainPem(leaf, authority), ["example.com"], NOW)).toEqual({
      ok: false,
      reason: "certificate_untrusted",
    });
  });

  it("refuses text that is no certificate", async () => {
    expect(await checkMarkCertificate("not a pem", ["example.com"], NOW)).toEqual({
      ok: false,
      reason: "certificate_unreadable",
    });
  });
});

describe("checkRevocation", () => {
  async function checked(options: { revoked?: boolean; caCrl?: boolean } = {}) {
    const authority = await createAuthority(
      options.caCrl === false ? {} : { caCrl: "http://crl.example.com/root.crl" },
    );
    const leaf = await createLeaf(authority, { crl: "http://crl.example.com/ca.crl" });
    const roots = [{ name: "Synthetic Mark Root", pem: authority.rootPem }];
    const result = await checkMarkCertificate(
      chainPem(leaf, authority),
      ["example.com"],
      NOW,
      roots,
    );
    if (!result.ok) throw new Error(result.reason);
    const lists = new Map([
      ["http://crl.example.com/ca.crl", await createCrl(authority, options.revoked ? [leaf] : [])],
      ["http://crl.example.com/root.crl", await createCrl(authority, [], { signer: "root" })],
    ]);
    return { path: result.certificate.path, lists };
  }

  it("is good when both lists check and name neither certificate", async () => {
    const { path, lists } = await checked();
    const result = await checkRevocation(path, NOW, (address, issuer) =>
      readCrl(lists.get(address)!, issuer, NOW),
    );
    expect(result.revocation).toBe("good");
    expect(result.checkedAt).toBe("2026-12-11T00:00:00.000Z");
  });

  it("is revoked when the issuing CA's list names the leaf", async () => {
    const { path, lists } = await checked({ revoked: true });
    const result = await checkRevocation(path, NOW, (address, issuer) =>
      readCrl(lists.get(address)!, issuer, NOW),
    );
    expect(result.revocation).toBe("revoked");
  });

  it("is unchecked when a list is missing, signed by another key, or stale", async () => {
    const { path, lists } = await checked({ caCrl: false });
    expect(
      (
        await checkRevocation(path, NOW, (address, issuer) =>
          readCrl(lists.get(address)!, issuer, NOW),
        )
      ).revocation,
    ).toBe("unchecked");
    const other = await checked();
    // The root's list read as if the issuing CA signed it.
    expect(
      (
        await checkRevocation(other.path, NOW, (_, issuer) =>
          readCrl(other.lists.get("http://crl.example.com/root.crl")!, issuer, NOW),
        )
      ).revocation,
    ).toBe("unchecked");
    const later = new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000);
    expect(
      (
        await checkRevocation(other.path, later, (address, issuer) =>
          readCrl(other.lists.get(address)!, issuer, NOW),
        )
      ).revocation,
    ).toBe("unchecked");
  });
});
