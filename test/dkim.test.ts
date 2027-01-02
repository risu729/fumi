import { describe, expect, it, vi } from "vitest";
import {
  asciiDomain,
  createDohResolver,
  headerAuthentication,
  headerSignals,
  senderAuthentication,
  singleMailboxDomain,
  txtData,
} from "../src/security/dkim.ts";

// Synthetic headers only (example.com, football.example.com). Cloudflare's block is
// written the way its MX writes it on live mail (2026-12-12): its `Received`, an ARC set,
// `Received-SPF`, `Authentication-Results` and `X-CF-SpamH-Score`, above the sender's
// fields. fumi checks no signature itself; it reads the verdict and the signatures' tags.

const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
const bytes = (text: string) => new TextEncoder().encode(text);

const RECEIVED =
  "Received: from mail.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <me@example.net>; Sat, 12 Dec 2026 00:00:00 +0000";
const ARC = [
  "ARC-Seal: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=none; b=AAAA",
  "ARC-Message-Signature: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; h=from; bh=AAAA; b=AAAA",
  "ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass header.from=example.com",
  "Received-SPF: pass (mx.cloudflare.net: domain of bounce@example.com designates 192.0.2.1 as permitted sender)",
];
const SIGNATURE =
  "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=example.com; s=s1; h=from:to:subject; bh=AAAA; b=AAAA";

function mail({
  results = "dkim=pass header.d=example.com header.s=s1 header.b=AAAAAAAA; dmarc=pass header.from=example.com policy.dmarc=reject; spf=pass smtp.mailfrom=bounce@example.com",
  score = true,
  top = [RECEIVED, ...ARC],
  sender = [
    SIGNATURE,
    "From: Example <no-reply@example.com>",
    "To: me@example.net",
    "Subject: Sign in",
  ],
}: { results?: string; score?: boolean; top?: string[]; sender?: string[] } = {}) {
  return crlf(
    [
      ...top,
      `Authentication-Results: mx.cloudflare.net; ${results}`,
      ...(score ? ["X-CF-SpamH-Score: 1"] : []),
      ...sender,
    ].join("\n") + "\n\nBody\n",
  );
}
const header = (text: string) => text.slice(0, text.indexOf("\r\n\r\n") + 2);
const check = (text: string) => headerAuthentication(header(text));

describe("headerSignals (ADR 0021 decision 1)", () => {
  const signals = (text: string) => headerSignals(header(text));
  it("reads Cloudflare's DMARC result word and spam score with the domain", () => {
    expect(signals(mail())).toEqual({
      domain: "example.com",
      signed: true,
      dmarc: "pass",
      spamScore: 1,
    });
    expect(signals(mail({ results: "dkim=none; dmarc=fail header.from=example.com" }))).toEqual({
      domain: null,
      signed: false,
      dmarc: "fail",
      spamScore: 1,
    });
    // A field that ends Cloudflare's run may carry a sender's folded text: its result is
    // read only when it authenticates the From domain.
    expect(signals(mail({ score: false }))).toMatchObject({
      domain: "example.com",
      signed: false,
      dmarc: "pass",
    });
    for (const results of [
      "dkim=none; dmarc=fail header.from=example.com",
      "dkim=pass header.d=example.com; dmarc=none header.from=example.com",
      "dkim=none; dmarc=pass header.from=example.com",
    ])
      expect(signals(mail({ score: false, results }))).toMatchObject({ domain: null, dmarc: "" });
  });

  it("reads no DMARC result from a doubled one, and no score from a doubled or odd field", () => {
    expect(
      signals(
        mail({
          results:
            "dkim=pass header.d=example.com; dmarc=fail header.from=example.com; dmarc=pass header.from=example.com",
        }),
      ).dmarc,
    ).toBe("");
    const scored = (...fields: string[]) =>
      signals(mail({ score: false, top: [RECEIVED, ...ARC, ...fields] })).spamScore;
    expect(scored("X-CF-SpamH-Score: 3")).toBe(3);
    expect(scored("X-CF-SpamH-Score: 3", "X-CF-SpamH-Score: 0")).toBe(null);
    expect(scored("X-CF-SpamH-Score: -1")).toBe(null);
    // A sender's own field right below Cloudflare's joins its run: two fields, none read;
    // when Cloudflare wrote none, it is read (documented as a weak hint).
    expect(signals(mail({ sender: ["X-CF-SpamH-Score: 0", SIGNATURE] })).spamScore).toBe(null);
    expect(
      signals(mail({ score: false, sender: ["X-CF-SpamH-Score: 0", SIGNATURE] })).spamScore,
    ).toBe(0);
    // Nothing without Cloudflare's block, or with a bare CR.
    expect(signals(mail({ top: ARC }))).toEqual({
      domain: null,
      signed: false,
      dmarc: "",
      spamScore: null,
    });
    expect(signals(mail({ sender: ["X-Note: a\rb", SIGNATURE] })).dmarc).toBe("");
  });
});

describe("senderAuthentication", () => {
  it("authenticates the From domain by an aligned DKIM pass, signed for links", async () => {
    expect(check(mail())).toEqual({ domain: "example.com", signed: true });
    await expect(senderAuthentication(bytes(mail()))).resolves.toEqual({
      domain: "example.com",
      signed: true,
    });
  });

  it("reads a stream in one-byte chunks, and LF line ends", async () => {
    const text = mail().replace(/\r\n/g, "\n");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes(text)) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    await expect(senderAuthentication(stream)).resolves.toEqual({
      domain: "example.com",
      signed: true,
    });
  });

  it("throws when the stream fails, and gives nothing for a locked stream", async () => {
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("synthetic read failure"));
      },
    });
    await expect(senderAuthentication(failing)).rejects.toThrow("synthetic read failure");
    const locked = new ReadableStream<Uint8Array>();
    locked.getReader();
    await expect(senderAuthentication(locked)).resolves.toEqual({ domain: null, signed: false });
  });

  it("takes a parent, a child or header.i as aligned, but not a sibling", () => {
    const sub = (d: string, from: string) =>
      check(
        mail({
          results: `dkim=pass ${d}; dmarc=pass header.from=${from}`,
          sender: [
            SIGNATURE.replace("d=example.com", `d=${d.split("@").pop()!.replace("header.d=", "")}`),
            `From: <a@${from}>`,
            "To: me@example.net",
          ],
        }),
      );
    expect(sub("header.d=example.com", "mail.example.com")).toEqual({
      domain: "mail.example.com",
      signed: true,
    });
    expect(sub("header.d=mg.example.com", "example.com")).toEqual({
      domain: "example.com",
      signed: true,
    });
    expect(sub("header.i=@example.com", "example.com")).toEqual({
      domain: "example.com",
      signed: true,
    });
    expect(sub("header.d=b.example.com", "a.example.com")).toEqual({
      domain: null,
      signed: false,
    });
  });

  it("authenticates a pass by SPF alone, without links", () => {
    expect(
      check(
        mail({
          results:
            'dkim=pass header.d=esp.example.net; dmarc=pass header.from=example.com; spf=none smtp.helo=mx.esp.example.net; spf=pass smtp.mailfrom="bounce@example.com"',
        }),
      ),
    ).toEqual({ domain: "example.com", signed: false });
  });

  it("needs DMARC to pass for the From domain, exactly once", () => {
    const results = (dmarc: string) =>
      check(mail({ results: `dkim=pass header.d=example.com; ${dmarc}` }));
    expect(results("dmarc=fail header.from=example.com")).toEqual({ domain: null, signed: false });
    expect(results("dmarc=pass header.from=other.example")).toEqual({
      domain: null,
      signed: false,
    });
    expect(results("dmarc=pass")).toEqual({ domain: null, signed: false });
    expect(
      results("dmarc=pass header.from=example.com; dmarc=pass header.from=example.com"),
    ).toEqual({ domain: null, signed: false });
  });

  it("refuses a pass injected into Cloudflare's SPF comment", () => {
    // A crafted MAIL FROM whose local part closes Cloudflare's comment early: the text
    // after it reads as results, but then there are two DMARC results.
    expect(
      check(
        mail({
          results:
            'dkim=none; dmarc=fail header.from=bank.example; spf=pass (mx.cloudflare.net: domain of "a);dmarc=pass header.from=bank.example;dkim=pass header.d=bank.example;("@x.example designates 192.0.2.1 as permitted sender) smtp.mailfrom=x.example',
          sender: ["From: <a@bank.example>", "To: me@example.net"],
        }),
      ),
    ).toEqual({ domain: null, signed: false });
  });

  it("refuses a comment that runs past a result to swallow Cloudflare's own", () => {
    // A `(` echoed in an identity and a `)` echoed in the MAIL FROM would turn Cloudflare's
    // failing DKIM and DMARC results in between into a comment.
    const forged =
      'dkim=neutral header.i=x(@x.example header.s=s1; dkim=fail header.d=bank.example; dmarc=fail header.from=bank.example; spf=pass (mx.cloudflare.net: domain of "))X;dkim=pass header.d=bank.example;dmarc=pass header.from=bank.example;Y("@x.example designates 192.0.2.1 as permitted sender) smtp.mailfrom="))X"@x.example; arc=none';
    const sender = [
      SIGNATURE.replace("d=example.com", "d=bank.example").replace(
        "h=from:to:subject",
        "h=from:to",
      ),
      "From: <a@bank.example>",
      "To: me@example.net",
    ];
    expect(check(mail({ results: forged, sender }))).toEqual({ domain: null, signed: false });
  });

  it("refuses results pushed past the cap", () => {
    const many = Array.from({ length: 70 }, () => "dkim=neutral header.d=x.example").join("; ");
    expect(check(mail({ results: `${many}; dmarc=pass header.from=example.com` }))).toEqual({
      domain: null,
      signed: false,
    });
  });

  it("needs Cloudflare's block at the top", () => {
    expect(check(mail({ top: ARC }))).toEqual({ domain: null, signed: false });
    expect(check(mail({ top: [RECEIVED, ...ARC, "X-Sender: forged"] }))).toEqual({
      domain: null,
      signed: false,
    });
    // A sender's own Authentication-Results below Cloudflare's run is not read.
    const below = mail({
      results: "dkim=none; dmarc=none header.from=example.com",
      sender: [
        "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com; dmarc=pass header.from=example.com",
        SIGNATURE,
        "From: <a@example.com>",
        "To: me@example.net",
      ],
    });
    expect(check(below)).toEqual({ domain: null, signed: false });
  });

  it("accepts dmarc=none only with a signature by the From domain or a parent", () => {
    const none = (dkim: string, extra: Parameters<typeof mail>[0] = {}) =>
      check(
        mail({
          results: `${dkim}; dmarc=none header.from=example.com; spf=pass smtp.mailfrom=bounce@example.com`,
          ...extra,
        }),
      );
    expect(none("dkim=pass header.d=example.com")).toEqual({
      domain: "example.com",
      signed: true,
    });
    // A child's signature, SPF alone, or a field that ends Cloudflare's run: none.
    expect(none("dkim=pass header.d=mg.example.com")).toEqual({ domain: null, signed: false });
    expect(none("dkim=none")).toEqual({ domain: null, signed: false });
    expect(none("dkim=pass header.d=example.com", { score: false })).toEqual({
      domain: null,
      signed: false,
    });
    expect(
      check(
        mail({ results: "dkim=pass header.d=example.com; dmarc=none header.from=other.example" }),
      ),
    ).toEqual({ domain: null, signed: false });
  });

  it("gives the domain but no links when Cloudflare's field ends its run", () => {
    // No X-CF-SpamH-Score: a sender's folded first line could join the field.
    expect(check(mail({ score: false }))).toEqual({ domain: "example.com", signed: false });
  });

  it("trusts an ARC pass sealed by Google just below Cloudflare", () => {
    const top = [
      RECEIVED,
      "ARC-Seal: i=3; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=pass; b=AAAA",
      "ARC-Message-Signature: i=3; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; h=from; bh=AAAA; b=AAAA",
      "ARC-Authentication-Results: i=3; mx.cloudflare.net; arc=pass",
      "Received-SPF: pass (mx.cloudflare.net)",
    ];
    const relayed = (sealer: string) =>
      check(
        mail({
          top,
          results:
            "dkim=fail header.d=example.com; dmarc=pass header.from=example.com; spf=pass smtp.mailfrom=relay@gmail.example; arc=pass",
          sender: [
            `ARC-Seal: i=2; a=rsa-sha256; s=arc; d=${sealer}; cv=pass; b=AAAA`,
            "ARC-Seal: i=1; a=rsa-sha256; s=arc; d=google.com; cv=none; b=AAAA",
            SIGNATURE,
            "From: <a@example.com>",
            "To: me@example.net",
          ],
        }),
      );
    expect(relayed("google.com")).toEqual({ domain: "example.com", signed: false });
    expect(relayed("sealer.example")).toEqual({ domain: null, signed: false });
  });

  it("signs for links only when every passing aligned signature signs From and To", () => {
    const signed = (signature: string, extra: string[] = []) =>
      check(
        mail({
          sender: [signature, "From: <a@example.com>", "To: me@example.net", ...extra],
        }),
      ).signed;
    expect(signed(SIGNATURE)).toBe(true);
    expect(signed(SIGNATURE.replace("h=from:to:subject", "h=from:subject"))).toBe(false);
    expect(signed(`${SIGNATURE}; l=10`)).toBe(false);
    expect(signed(SIGNATURE.replace("h=from:to:subject", "h=from:to:subject:dkim-signature"))).toBe(
      false,
    );
    // An unsigned second Subject above the signed one.
    expect(signed(SIGNATURE, ["Subject: Sign in", "Subject: Other"])).toBe(false);
    expect(
      signed(SIGNATURE.replace("h=from:to:subject", "h=from:to:subject:subject"), [
        "Subject: A",
        "Subject: B",
      ]),
    ).toBe(true);
    const longList = `h=from:to:${Array.from({ length: 99 }, () => "x").join(":")}`;
    expect(signed(SIGNATURE.replace("h=from:to:subject", longList))).toBe(false);
    // A second signature of the passing domain that leaves To unsigned.
    const second = check(
      mail({
        sender: [
          SIGNATURE,
          SIGNATURE.replace("s=s1", "s=s2").replace("h=from:to:subject", "h=from:subject"),
          "From: <a@example.com>",
          "To: me@example.net",
        ],
      }),
    );
    expect(second).toEqual({ domain: "example.com", signed: false });
    // No To field, or no signature to read.
    expect(check(mail({ sender: [SIGNATURE, "From: <a@example.com>"] }))).toEqual({
      domain: "example.com",
      signed: false,
    });
    expect(check(mail({ sender: ["From: <a@example.com>", "To: me@example.net"] }))).toEqual({
      domain: "example.com",
      signed: false,
    });
  });

  it("refuses links when any signature's tags cannot be read", () => {
    // A genuine passing signature that leaves To unsigned, with a quirk fumi cannot read,
    // and a forged aligned one that signs To: the quirky one could be the passing one.
    const genuine = SIGNATURE.replace("h=from:to:subject", "h=from:subject");
    for (const quirk of [
      genuine.replace("; bh=", ";; bh="),
      genuine.replace("; bh=AAAA", "; s=s9; bh=AAAA"),
      genuine.replace("d=example.com", "d=example.com."),
    ])
      expect(
        check(
          mail({
            sender: [
              quirk,
              SIGNATURE.replace("s=s1", "s=forged"),
              "From: <a@example.com>",
              "To: me@example.net",
            ],
          }),
        ),
      ).toEqual({ domain: "example.com", signed: false });
    // A forged aligned signature beside the genuine one is checked too.
    expect(
      check(
        mail({
          sender: [
            SIGNATURE,
            SIGNATURE.replace("s=s1", "s=forged").replace("h=from:to:subject", "h=from"),
            "From: <a@example.com>",
            "To: me@example.net",
          ],
        }),
      ),
    ).toEqual({ domain: "example.com", signed: false });
  });

  it("reads nothing from a header with a bare CR or a NUL", () => {
    // `X-Note: a<CR>DKIM-Signature: …` could hide a genuine signature that leaves To
    // unsigned from fumi but not from a receiver that splits lines on CR.
    for (const hidden of ["X-Note: a\r" + SIGNATURE, "X-Note: a\0b"])
      expect(
        check(
          mail({
            sender: [hidden, SIGNATURE, "From: <a@example.com>", "To: me@example.net"],
          }),
        ),
      ).toEqual({ domain: null, signed: false });
  });

  it("needs exactly one From mailbox", () => {
    const from = (...fields: string[]) =>
      check(mail({ sender: [SIGNATURE, ...fields, "To: me@example.net"] })).domain;
    expect(from("From: a@example.com")).toBe("example.com");
    expect(from("From: a@example.com", "From: b@example.com")).toBe(null);
    expect(from("From: a@example.com, b@example.com")).toBe(null);
    expect(from("From : a@example.com")).toBe(null);
    expect(from("To: x@example.net")).toBe(null);
  });

  it("parses one From mailbox to punycode", () => {
    expect(singleMailboxDomain("From: Joe <joe@Football.Example.com>")).toBe(
      "football.example.com",
    );
    // The field arrives as bytes, one character per byte.
    const utf8 = String.fromCharCode(...bytes("From: a@例え.example"));
    expect(singleMailboxDomain(utf8)).toBe("xn--r8jz45g.example");
    expect(singleMailboxDomain('From: "a, b" (c) <x@example.com>')).toBe("example.com");
    expect(singleMailboxDomain("From: group: a@example.com;")).toBe(null);
  });
});

describe("asciiDomain", () => {
  it("accepts host names only", () => {
    expect(asciiDomain("Example.COM")).toBe("example.com");
    expect(asciiDomain("例え.example")).toBe("xn--r8jz45g.example");
    expect(asciiDomain("192.0.2.1")).toBe(null);
    expect(asciiDomain("example.com.")).toBe(null);
    expect(asciiDomain("localhost")).toBe(null);
    expect(asciiDomain("a_b.example")).toBe(null);
    expect(asciiDomain("example.com/path")).toBe(null);
  });
});

describe("DNS over HTTPS resolver", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body));

  it("joins a record's strings and caches it for its TTL", async () => {
    let now = 1_000_000;
    const fetch = vi.fn(async (input: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("accept")).toBe("application/dns-json");
      expect(input).toBe(
        "https://cloudflare-dns.com/dns-query?name=sel._domainkey.example.com&type=TXT",
      );
      return json({
        Status: 0,
        Answer: [
          { name: "sel._domainkey.example.com", type: 5, TTL: 10, data: "x.example.net." },
          {
            name: "x.example.net",
            type: 16,
            TTL: 120,
            data: '"v=DKIM1; k=rsa; p=MIIB" "IjAN\\"\\\\\\059"',
          },
        ],
      });
    });
    const resolveTxt = createDohResolver({ fetch, now: () => now });
    const expected = { txt: ['v=DKIM1; k=rsa; p=MIIBIjAN"\\;'], ttl: 120 };
    await expect(resolveTxt("SEL._domainkey.example.com")).resolves.toEqual(expected);
    now += 119_000;
    await expect(resolveTxt("sel._domainkey.example.com")).resolves.toEqual(expected);
    expect(fetch).toHaveBeenCalledTimes(1);
    now += 2000;
    await resolveTxt("sel._domainkey.example.com");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("answers null for a missing name and throws for a failed lookup", async () => {
    const missing = createDohResolver({ fetch: async () => json({ Status: 3 }) });
    await expect(missing("a._domainkey.example.com")).resolves.toBe(null);
    const noData = createDohResolver({ fetch: async () => json({ Status: 0, Answer: [] }) });
    await expect(noData("a._domainkey.example.com")).resolves.toBe(null);
    const servfail = createDohResolver({ fetch: async () => json({ Status: 2 }) });
    await expect(servfail("a._domainkey.example.com")).rejects.toThrow("doh_rcode_2");
    const http = createDohResolver({
      fetch: async () => new Response("", { status: 502 }),
    });
    await expect(http("a._domainkey.example.com")).rejects.toThrow("doh_status_502");
  });

  it("drops the oldest entry", async () => {
    const fetch = vi.fn(async (input: string) =>
      json({
        Status: 0,
        Answer: [{ name: input, type: 16, TTL: 300, data: '"v=DKIM1; p=AAAA"' }],
      }),
    );
    const resolveTxt = createDohResolver({ fetch, maxEntries: 1 });
    await resolveTxt("a.example.com");
    await resolveTxt("a.example.com");
    expect(fetch).toHaveBeenCalledTimes(1);
    await resolveTxt("b.example.com");
    await resolveTxt("a.example.com");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("parses TXT data", () => {
    expect(txtData('"a" "b"')).toBe("ab");
    expect(txtData("plain")).toBe("plain");
    expect(txtData('"open')).toBe(null);
  });
});
