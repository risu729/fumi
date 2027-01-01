import { describe, expect, it } from "vitest";
import {
  discoverBimi,
  dmarcFacts,
  parseBimiRecord,
  parseDmarcRecord,
  walkNames,
} from "../src/security/bimi-dns.ts";
import type { ResolveTxt } from "../src/security/dkim.ts";

function resolver(records: Record<string, string[]>, failing: string[] = []): ResolveTxt {
  return async (name) => {
    if (failing.includes(name)) throw new Error("doh_rcode_2");
    const txt = records[name];
    return txt ? { txt, ttl: 300 } : null;
  };
}

describe("records", () => {
  it("reads DMARC and BIMI tags", () => {
    expect(
      parseDmarcRecord("example.com", "v=DMARC1; p=reject; sp=none; pct=50; t=y; psd=n"),
    ).toEqual({
      domain: "example.com",
      p: "reject",
      sp: "none",
      pct: 50,
      testing: true,
      psd: "n",
    });
    expect(parseDmarcRecord("example.com", "p=reject; v=DMARC1")).toBeNull();
    expect(parseBimiRecord("example.com", "v=BIMI1; l=https://example.com/l.svg; a=")).toEqual({
      domain: "example.com",
      l: "https://example.com/l.svg",
      a: "",
    });
    expect(parseBimiRecord("example.com", "v=BIMI1; l=a; l=b")).toBeNull();
  });

  it("walks from the From domain up, without the TLD, at most eight names", () => {
    expect(walkNames("mail.example.co.jp")).toEqual([
      "mail.example.co.jp",
      "example.co.jp",
      "co.jp",
    ]);
    expect(walkNames("a.b.c.d.e.f.g.h.i.example.com")).toEqual([
      "a.b.c.d.e.f.g.h.i.example.com",
      "e.f.g.h.i.example.com",
      "f.g.h.i.example.com",
      "g.h.i.example.com",
      "h.i.example.com",
      "i.example.com",
      "example.com",
    ]);
  });
});

describe("dmarcFacts", () => {
  it("uses a subdomain's own record, and the organizational domain's p", async () => {
    const facts = await dmarcFacts(
      resolver({
        "_dmarc.mail.example.com": ["v=DMARC1; p=reject"],
        "_dmarc.example.com": ["v=DMARC1; p=quarantine; sp=none"],
      }),
      "mail.example.com",
    );
    expect(facts).toEqual({
      policyDomain: "mail.example.com",
      policy: "reject",
      organizationalDomain: "example.com",
      organizationalPolicy: "quarantine",
      enforced: true,
    });
  });

  it("uses the organizational domain's sp for a subdomain without a record", async () => {
    const facts = await dmarcFacts(
      resolver({ "_dmarc.example.com": ["v=DMARC1; p=reject; sp=none"] }),
      "news.example.com",
    );
    expect(facts).toMatchObject({ policy: "none", enforced: false });
  });

  it.each([
    ["test mode", "v=DMARC1; p=reject; t=y"],
    ["a legacy pct below 100", "v=DMARC1; p=quarantine; pct=50"],
    ["p=none", "v=DMARC1; p=none"],
  ])("is not enforced with %s", async (_, record) => {
    const facts = await dmarcFacts(resolver({ "_dmarc.example.com": [record] }), "example.com");
    expect(facts?.enforced).toBe(false);
  });

  it("takes psd=n as the organizational domain", async () => {
    const facts = await dmarcFacts(
      resolver({
        "_dmarc.a.shop.example.com": ["v=DMARC1; p=reject"],
        "_dmarc.shop.example.com": ["v=DMARC1; p=reject; psd=n"],
        "_dmarc.example.com": ["v=DMARC1; p=none"],
      }),
      "a.shop.example.com",
    );
    expect(facts).toMatchObject({ organizationalDomain: "shop.example.com", enforced: true });
  });

  it("passes over psd=y on the From domain and finds one label below a PSD", async () => {
    const own = await dmarcFacts(
      resolver({
        "_dmarc.a.shop.example.com": ["v=DMARC1; p=reject; psd=y"],
        "_dmarc.shop.example.com": ["v=DMARC1; p=reject; psd=n"],
        "_dmarc.example.com": ["v=DMARC1; p=reject"],
      }),
      "a.shop.example.com",
    );
    expect(own).toMatchObject({ organizationalDomain: "shop.example.com" });
    const long = "a.b.c.d.e.f.g.h.brand.psd.example";
    const facts = await dmarcFacts(
      resolver({
        "_dmarc.psd.example": ["v=DMARC1; p=reject; psd=y"],
        "_dmarc.brand.psd.example": ["v=DMARC1; p=reject"],
        [`_dmarc.${long}`]: ["v=DMARC1; p=quarantine"],
      }),
      long,
    );
    expect(facts).toMatchObject({
      organizationalDomain: "brand.psd.example",
      organizationalPolicy: "reject",
      enforced: true,
    });
  });

  it("is null without any record, and throws when a lookup fails", async () => {
    expect(await dmarcFacts(resolver({}), "example.com")).toBeNull();
    await expect(dmarcFacts(resolver({}, ["_dmarc.example.com"]), "example.com")).rejects.toThrow();
  });
});

describe("discoverBimi", () => {
  it("prefers the From domain and falls back to the organizational domain", async () => {
    const records = {
      "default._bimi.example.com": ["v=BIMI1; l=https://example.com/a.svg"],
      "default._bimi.mail.example.com": ["v=BIMI1; l=https://example.com/b.svg"],
    };
    expect(await discoverBimi(resolver(records), "mail.example.com", "example.com")).toMatchObject({
      kind: "record",
      record: { domain: "mail.example.com" },
    });
    expect(await discoverBimi(resolver(records), "news.example.com", "example.com")).toMatchObject({
      kind: "record",
      record: { domain: "example.com" },
    });
  });

  it("ends on a declination or two records at the From domain", async () => {
    const records = {
      "default._bimi.example.com": ["v=BIMI1; l=https://example.com/a.svg"],
      "default._bimi.mail.example.com": ["v=BIMI1; l=; a="],
      "default._bimi.news.example.com": [
        "v=BIMI1; l=https://x/1.svg",
        "v=BIMI1; l=https://x/2.svg",
      ],
    };
    expect((await discoverBimi(resolver(records), "mail.example.com", "example.com")).kind).toBe(
      "declined",
    );
    expect((await discoverBimi(resolver(records), "news.example.com", "example.com")).kind).toBe(
      "ambiguous",
    );
    expect((await discoverBimi(resolver({}), "example.com", "example.com")).kind).toBe("none");
  });

  it("keeps a record with a certificate and no logo address", async () => {
    const records = { "default._bimi.example.com": ["v=BIMI1; l=; a=https://example.com/vmc.pem"] };
    expect(await discoverBimi(resolver(records), "example.com", "example.com")).toMatchObject({
      kind: "record",
      record: { l: "", a: "https://example.com/vmc.pem" },
    });
  });
});
