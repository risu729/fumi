import { describe, expect, it, vi } from "vitest";
import {
  asciiDomain,
  authenticatedDomain,
  BodyCanonicalizer,
  type CanonicalPiece,
  createDohResolver,
  crlfBlock,
  type ResolveTxt,
  txtData,
} from "../src/dkim.ts";

// Synthetic keys and messages only. The known-answer vector is RFC 8463 Appendix A,
// itself synthetic (football.example.com).

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);
const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
const NOW = Date.UTC(2026, 11, 11);
const EXPIRES = NOW / 1000 + 3600;

const resolver =
  (records: Record<string, string | string[]>): ResolveTxt =>
  async (name) => {
    const record = records[name];
    if (record === undefined) return null;
    return { txt: Array.isArray(record) ? record : [record], ttl: 300 };
  };

describe("RFC 8463 Appendix A", () => {
  const message = crlf(`DKIM-Signature: v=1; a=ed25519-sha256; c=relaxed/relaxed;
 d=football.example.com; i=@football.example.com;
 q=dns/txt; s=brisbane; t=1528637909; h=from : to :
 subject : date : message-id : from : subject : date;
 bh=2jUSOH9NhtVGCQWNr9BrIAPreKQjO6Sn7XIkfJVOzv8=;
 b=/gCrinpcQOoIfuHNQIbq4pgh9kyIK3AQUdt9OdqQehSwhEIug4D11Bus
 Fa3bT3FY5OsU7ZbnKELq+eXdp1Q1Dw==
DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed;
 d=football.example.com; i=@football.example.com;
 q=dns/txt; s=test; t=1528637909; h=from : to : subject :
 date : message-id : from : subject : date;
 bh=2jUSOH9NhtVGCQWNr9BrIAPreKQjO6Sn7XIkfJVOzv8=;
 b=F45dVWDfMbQDGHJFlXUNB2HKfbCeLRyhDXgFpEL8GwpsRe0IeIixNTe3
 DhCVlUrSjV4BwcVcOF6+FF3Zo9Rpo1tFOeS9mPYQTnGdaSGsgeefOsk2Jz
 dA+L10TeYt9BgDfQNZtKdN1WO//KgIqXP7OdEFE4LjFYNcUxZQ4FADY+8=
From: Joe SixPack <joe@football.example.com>
To: Suzie Q <suzie@shopping.example.net>
Subject: Is dinner ready?
Date: Fri, 11 Jul 2003 21:00:37 -0700 (PDT)
Message-ID: <20030712040037.46341.5F8J@football.example.com>

Hi.

We lost the game.  Are you hungry yet?

Joe.

`);
  const ed25519 = "v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
  const rsa =
    "v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDkHlOQoBTzWR" +
    "iGs5V6NpP3idY6Wk08a5qhdR6wy5bdOKb2jLQiY/J16JYi0Qvx/byYzCNb3W91y3FutAC" +
    "DfzwQ/BC/e/8uBsCR+yz1Lxj+PL6lHvqMKrM3rG4hstT5QjvHO9PzoxZyVYLzBfO2EeC3" +
    "Ip3G+2kryOTIKT+l/K4w3QIDAQAB";

  it("verifies the Ed25519 signature alone", async () => {
    const resolveTxt = resolver({ "brisbane._domainkey.football.example.com": ed25519 });
    await expect(authenticatedDomain(bytes(message), { resolveTxt, now: NOW })).resolves.toBe(
      "football.example.com",
    );
  });

  it("verifies the RSA signature alone", async () => {
    const resolveTxt = resolver({ "test._domainkey.football.example.com": rsa });
    await expect(authenticatedDomain(bytes(message), { resolveTxt, now: NOW })).resolves.toBe(
      "football.example.com",
    );
  });

  it("fails when the body changes", async () => {
    const resolveTxt = resolver({
      "brisbane._domainkey.football.example.com": ed25519,
      "test._domainkey.football.example.com": rsa,
    });
    const changed = message.replace("hungry", "Hungry");
    await expect(authenticatedDomain(bytes(changed), { resolveTxt, now: NOW })).resolves.toBe(null);
  });
});

// --- A test signer, written independently of src/dkim.ts (whole-string, not streaming). ---

interface Keys {
  rsa: CryptoKeyPair;
  rsaRecord: string;
  ed25519: CryptoKeyPair;
  ed25519Record: string;
}

const toBase64 = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));

async function makeKeys(): Promise<Keys> {
  const rsa = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const ed25519 = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const rsaPublic = (await crypto.subtle.exportKey("spki", rsa.publicKey)) as ArrayBuffer;
  const edPublic = (await crypto.subtle.exportKey("raw", ed25519.publicKey)) as ArrayBuffer;
  return {
    rsa,
    rsaRecord: `v=DKIM1; k=rsa; p=${toBase64(rsaPublic)}`,
    ed25519,
    ed25519Record: `v=DKIM1; k=ed25519; p=${toBase64(edPublic)}`,
  };
}

const keysPromise = makeKeys();

function trimLineEnds(text: string) {
  let end = text.length;
  while (text.endsWith("\r\n", end)) end -= 2;
  return text.slice(0, end);
}

function signerBody(body: string, mode: string) {
  let text = body;
  if (mode === "relaxed") {
    text = text
      .split("\r\n")
      .map((line) => line.replace(/[ \t]+/g, " ").replace(/ $/, ""))
      .join("\r\n");
    text = trimLineEnds(text);
    return text === "" ? "" : `${text}\r\n`;
  }
  return `${trimLineEnds(text)}\r\n`;
}

function signerHeader(field: string, mode: string) {
  if (mode === "simple") return field;
  const colon = field.indexOf(":");
  const value = field
    .slice(colon + 1)
    .replace(/\r\n/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
  return `${field.slice(0, colon).trim().toLowerCase()}:${value}`;
}

interface SignOptions {
  algorithm?: "rsa-sha256" | "ed25519-sha256" | "rsa-sha1";
  canonicalization?: string;
  domain?: string;
  selector?: string;
  headers?: string;
  extraTags?: string;
  /** Fold the signature field over several lines. */
  fold?: boolean;
  /** Put `b=` before `bh=` instead of last. */
  bFirst?: boolean;
}

/** Prepends a DKIM-Signature to a CRLF message. */
async function sign(message: string, options: SignOptions = {}): Promise<string> {
  const keys = await keysPromise;
  const algorithm = options.algorithm ?? "rsa-sha256";
  const canonicalization = options.canonicalization ?? "relaxed/relaxed";
  const [headerMode = "simple", bodyMode = "simple"] = canonicalization.split("/");
  const split = message.indexOf("\r\n\r\n");
  const header = message.slice(0, split + 2);
  const body = message.slice(split + 4);
  const fields = header
    .split(/\r\n(?![ \t])/)
    .filter(Boolean)
    .map((raw) => ({ name: raw.slice(0, raw.indexOf(":")).trim().toLowerCase(), raw }));
  const bodyHash = toBase64(
    await crypto.subtle.digest("SHA-256", bytes(signerBody(body, bodyMode))),
  );
  const headers = options.headers ?? "from:to:subject";
  const separator = options.fold ? ";\r\n\t" : "; ";
  const template =
    `DKIM-Signature: v=1; a=${algorithm}; c=${canonicalization}; ` +
    `d=${options.domain ?? "example.com"}; s=${options.selector ?? "sel"}` +
    `${separator}t=${NOW / 1000 - 60}; h=${headers}${options.extraTags ?? ""}` +
    (options.bFirst
      ? `${separator}b=\u0000${separator}bh=${bodyHash}`
      : `${separator}bh=${bodyHash}${separator}b=\u0000`);
  const signatureField = template.replace("\u0000", "");
  const used = new Set<number>();
  let data = "";
  for (const name of headers.split(":")) {
    let index = -1;
    for (let candidate = fields.length - 1; candidate >= 0; candidate--)
      if (fields[candidate]?.name === name.trim().toLowerCase() && !used.has(candidate)) {
        index = candidate;
        break;
      }
    if (index === -1) continue;
    used.add(index);
    data += `${signerHeader(fields[index]?.raw ?? "", headerMode)}\r\n`;
  }
  data += signerHeader(signatureField, headerMode);
  let signature: ArrayBuffer;
  if (algorithm === "ed25519-sha256") {
    const digest = await crypto.subtle.digest("SHA-256", bytes(data));
    signature = await crypto.subtle.sign({ name: "Ed25519" }, keys.ed25519.privateKey, digest);
  } else {
    signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.rsa.privateKey, bytes(data));
  }
  const b = toBase64(signature);
  const value = options.fold ? b.replace(/(.{60})/g, "$1\r\n ") : b;
  return `${template.replace("\u0000", value)}\r\n${message}`;
}

const base = crlf(`From: Example Service <no-reply@example.com>
To: Account <account@example.net>
Subject: Your sign-in code
Date: Thu, 11 Dec 2026 03:38:40 +0000
Message-ID: <synthetic-1@example.com>

Your sign-in code is 482913.  \t
It expires in 10 minutes.


`);

async function keyRecords(): Promise<ResolveTxt> {
  const keys = await keysPromise;
  return resolver({
    "sel._domainkey.example.com": keys.rsaRecord,
    "ed._domainkey.example.com": keys.ed25519Record,
    "sel._domainkey.mail.example.com": keys.rsaRecord,
    "sel._domainkey.xn--r8jz45g.example": keys.rsaRecord,
  });
}

const check = async (message: string, options: { now?: number; resolveTxt?: ResolveTxt } = {}) =>
  authenticatedDomain(bytes(message), {
    resolveTxt: options.resolveTxt ?? (await keyRecords()),
    now: options.now ?? NOW,
  });

describe("authenticatedDomain", () => {
  it.each(["relaxed/relaxed", "simple/simple", "relaxed/simple", "simple/relaxed", "relaxed"])(
    "verifies an RSA signature with c=%s",
    async (canonicalization) => {
      await expect(check(await sign(base, { canonicalization }))).resolves.toBe("example.com");
    },
  );

  it("verifies an Ed25519 signature", async () => {
    const signed = await sign(base, { algorithm: "ed25519-sha256", selector: "ed" });
    await expect(check(signed)).resolves.toBe("example.com");
  });

  it("verifies a folded signature field", async () => {
    await expect(check(await sign(base, { fold: true }))).resolves.toBe("example.com");
    await expect(
      check(await sign(base, { fold: true, canonicalization: "simple/simple" })),
    ).resolves.toBe("example.com");
  });

  it("verifies a stream in one-byte chunks, and LF line ends", async () => {
    const signed = await sign(base, { canonicalization: "simple/simple" });
    const raw = bytes(signed);
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= raw.length) controller.close();
        else controller.enqueue(raw.subarray(index, ++index));
      },
    });
    await expect(
      authenticatedDomain(stream, { resolveTxt: await keyRecords(), now: NOW }),
    ).resolves.toBe("example.com");
    await expect(check(signed.replace(/\r\n/g, "\n"))).resolves.toBe("example.com");
  });

  it("reports the From domain when d= is a parent of it", async () => {
    const message = base.replace("no-reply@example.com", "no-reply@mail.example.com");
    await expect(check(await sign(message))).resolves.toBe("mail.example.com");
  });

  it("does not report a domain d= is not aligned with", async () => {
    const sibling = base.replace("no-reply@example.com", "no-reply@shop.example.com");
    await expect(check(await sign(sibling, { domain: "mail.example.com" }))).resolves.toBe(null);
    const other = base.replace("no-reply@example.com", "no-reply@example.org");
    await expect(check(await sign(other))).resolves.toBe(null);
    // A child of the From domain is not aligned either.
    await expect(check(await sign(base, { domain: "mail.example.com" }))).resolves.toBe(null);
  });

  it("converts an internationalized From domain to punycode", async () => {
    const message = base.replace("no-reply@example.com", "no-reply@例え.example");
    await expect(check(await sign(message, { domain: "xn--r8jz45g.example" }))).resolves.toBe(
      "xn--r8jz45g.example",
    );
  });

  it("requires from and to in h=, and every To signed", async () => {
    await expect(check(await sign(base, { headers: "from:subject" }))).resolves.toBe(null);
    await expect(check(await sign(base, { headers: "to:subject" }))).resolves.toBe(null);
    await expect(check(await sign(base, { headers: "From:TO" }))).resolves.toBe("example.com");
    const twoTo = base.replace("To: Account", "To: Other <other@example.net>\r\nTo: Account");
    await expect(check(await sign(twoTo))).resolves.toBe(null);
    await expect(check(await sign(twoTo, { headers: "from:to:to" }))).resolves.toBe("example.com");
    // A To added above the signed one after signing.
    const signed = await sign(base);
    await expect(check(signed.replace("From:", "To: attacker@example.org\r\nFrom:"))).resolves.toBe(
      null,
    );
  });

  it("refuses l=, other algorithms and an expired x=", async () => {
    await expect(check(await sign(base, { extraTags: "; l=10" }))).resolves.toBe(null);
    await expect(check(await sign(base, { algorithm: "rsa-sha1" }))).resolves.toBe(null);
    const expiring = await sign(base, { extraTags: `; x=${EXPIRES}` });
    await expect(check(expiring)).resolves.toBe("example.com");
    await expect(check(expiring, { now: (EXPIRES + 1) * 1000 })).resolves.toBe(null);
  });

  it("refuses a signature when the signed text changes", async () => {
    const signed = await sign(base);
    await expect(check(signed.replace("482913", "482914"))).resolves.toBe(null);
    await expect(check(signed.replace("Your sign-in code\r\n", "Your code\r\n"))).resolves.toBe(
      null,
    );
    await expect(check(signed.replace("no-reply@", "support@"))).resolves.toBe(null);
    // Whitespace that relaxed canonicalization ignores.
    await expect(check(signed.replace("Subject: Your", "Subject:  Your"))).resolves.toBe(
      "example.com",
    );
    await expect(check(signed.replace("is 482913.", "is  482913."))).resolves.toBe("example.com");
  });

  it("needs exactly one From mailbox", async () => {
    const twoFrom = base.replace("To:", "From: other@example.com\r\nTo:");
    await expect(check(await sign(twoFrom, { headers: "from:from:to" }))).resolves.toBe(null);
    for (const from of [
      "a@example.com, b@example.com",
      "Group: a@example.com;",
      "<@relay.example.org:a@example.com>",
      "a@[192.0.2.1]",
      '"unterminated <a@example.com>',
    ]) {
      const message = base.replace("Example Service <no-reply@example.com>", from);
      // oxlint-disable-next-line no-await-in-loop -- A handful of cases, in order.
      await expect(check(await sign(message))).resolves.toBe(null);
    }
    for (const from of [
      '"Service, Inc. <x@example.org>" <no-reply@example.com>',
      "no-reply@example.com (Example, Inc.)",
      "no-reply@EXAMPLE.com",
    ]) {
      const message = base.replace("Example Service <no-reply@example.com>", from);
      // oxlint-disable-next-line no-await-in-loop -- A handful of cases, in order.
      await expect(check(await sign(message))).resolves.toBe("example.com");
    }
  });

  it("uses a good signature beside a bad one", async () => {
    const keys = await keysPromise;
    const other = await makeKeys();
    const good = await sign(base);
    // "bad" publishes another key than the one that signed.
    const resolveTxt = resolver({
      "sel._domainkey.example.com": keys.rsaRecord,
      "bad._domainkey.example.com": other.rsaRecord,
    });
    const bad = await sign(base, { selector: "bad" });
    await expect(check(bad, { resolveTxt })).resolves.toBe(null);
    const both = `${bad.slice(0, bad.indexOf("\r\nFrom:") + 2)}${good}`;
    await expect(check(both, { resolveTxt })).resolves.toBe("example.com");
  });

  it("refuses unusable keys", async () => {
    const keys = await keysPromise;
    const signed = await sign(base);
    const withKey = (record: string | string[]) =>
      check(signed, { resolveTxt: resolver({ "sel._domainkey.example.com": record }) });
    await expect(withKey("v=DKIM1; k=rsa; p=")).resolves.toBe(null);
    await expect(withKey(`${keys.rsaRecord}; t=y`)).resolves.toBe(null);
    await expect(withKey(keys.ed25519Record)).resolves.toBe(null);
    await expect(withKey(`${keys.rsaRecord}; h=sha1`)).resolves.toBe(null);
    await expect(withKey(`${keys.rsaRecord}; s=other`)).resolves.toBe(null);
    await expect(withKey(`k=rsa; ${keys.rsaRecord}`)).resolves.toBe(null);
    await expect(withKey(["v=spf1 -all", keys.rsaRecord])).resolves.toBe("example.com");
    await expect(withKey(`${keys.rsaRecord}; s=email; h=sha256; t=s`)).resolves.toBe("example.com");
    await expect(check(signed, { resolveTxt: resolver({}) })).resolves.toBe(null);
    await expect(
      check(signed, {
        resolveTxt: () => Promise.reject(new Error("servfail")),
      }),
    ).resolves.toBe(null);
  });

  it("gives null when the lookup does not answer in time", async () => {
    const signed = await sign(base);
    const resolveTxt: ResolveTxt = () => new Promise(() => undefined);
    await expect(
      authenticatedDomain(bytes(signed), { resolveTxt, now: NOW, timeoutMs: 20 }),
    ).resolves.toBe(null);
  });

  it("gives null for a message without headers, From, To or a signature", async () => {
    await expect(check("")).resolves.toBe(null);
    await expect(check("\r\nbody\r\n")).resolves.toBe(null);
    await expect(check(base)).resolves.toBe(null);
    const noTo = base.replace(/To: [^\r]*\r\n/, "");
    await expect(check(await sign(noTo, { headers: "from:to" }))).resolves.toBe(null);
  });

  it("reads no body when no header signature verifies", async () => {
    const signed = await sign(base);
    const raw = bytes(signed);
    const headerLength = signed.indexOf("\r\n\r\n") + 4;
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls === 1) controller.enqueue(raw.subarray(0, headerLength));
        else controller.enqueue(raw.subarray(headerLength));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(authenticatedDomain(stream, { resolveTxt: resolver({}), now: NOW })).resolves.toBe(
      null,
    );
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(2);
  });
});

describe("authenticatedDomain against review findings", () => {
  it("refuses an unsigned copy of any signed field", async () => {
    const withType = base.replace("Date:", "Content-Type: text/plain; charset=utf-8\r\nDate:");
    const signed = await sign(withType, { headers: "from:to:subject:content-type" });
    await expect(check(signed)).resolves.toBe("example.com");
    for (const added of ["Subject: Evil", "Content-Type: text/html; charset=utf-7"])
      // oxlint-disable-next-line no-await-in-loop -- Two cases, in order.
      await expect(check(signed.replace("From:", `${added}\r\nFrom:`))).resolves.toBe(null);
    // Over-signing (more listings than fields) is fine.
    await expect(check(await sign(base, { headers: "from:to:subject:subject:cc" }))).resolves.toBe(
      "example.com",
    );
  });

  it("refuses h= with over 100 names", async () => {
    const many = `from:to:${Array.from({ length: 99 }, () => "x").join(":")}`;
    await expect(check(await sign(base, { headers: many }))).resolves.toBe(null);
    const enough = `from:to:${Array.from({ length: 98 }, () => "x").join(":")}`;
    await expect(check(await sign(base, { headers: enough }))).resolves.toBe("example.com");
  });

  it("refuses whitespace before a field's colon", async () => {
    const signed = await sign(base);
    await expect(check(signed.replace("From:", "From :"))).resolves.toBe(null);
  });

  it("refuses x= not after t=, and i= beside a t=s key", async () => {
    // x= equals t=, checked at a time before both.
    const early = { now: NOW - 120_000 };
    await expect(
      check(await sign(base, { extraTags: `; x=${NOW / 1000 - 60}` }), early),
    ).resolves.toBe(null);
    await expect(
      check(await sign(base, { extraTags: `; x=${NOW / 1000 - 59}` }), early),
    ).resolves.toBe("example.com");
    const keys = await keysPromise;
    const strict = resolver({ "sel._domainkey.example.com": `${keys.rsaRecord}; t=s` });
    await expect(
      check(await sign(base, { extraTags: "; i=@mail.example.com" }), { resolveTxt: strict }),
    ).resolves.toBe(null);
    await expect(
      check(await sign(base, { extraTags: "; i=@example.com" }), { resolveTxt: strict }),
    ).resolves.toBe("example.com");
    await expect(check(await sign(base, { extraTags: "; i=@mail.example.com" }))).resolves.toBe(
      "example.com",
    );
    await expect(check(await sign(base, { extraTags: "; i=@example.org" }))).resolves.toBe(null);
  });

  it("verifies b= that is not the last tag", async () => {
    await expect(check(await sign(base, { bFirst: true }))).resolves.toBe("example.com");
  });

  it("gives null for a locked stream", async () => {
    const stream = new ReadableStream<Uint8Array>();
    stream.getReader();
    await expect(authenticatedDomain(stream, { resolveTxt: resolver({}) })).resolves.toBe(null);
  });

  it("verifies a body with many empty lines inside", async () => {
    const message = base.replace("It expires", `${"\r\n".repeat(100_000)}It expires`);
    await expect(check(await sign(message, { canonicalization: "simple/simple" }))).resolves.toBe(
      "example.com",
    );
    await expect(check(await sign(message))).resolves.toBe("example.com");
  });

  it("verifies a large body passed as one array", async () => {
    const big = base.replace(
      "It expires in 10 minutes.",
      `${"0123456789abcdef \t".repeat(8)}\r\n`.repeat(20_000),
    );
    expect(big.length).toBeGreaterThan(2_000_000);
    await expect(check(await sign(big))).resolves.toBe("example.com");
    await expect(check(await sign(big, { canonicalization: "simple/simple" }))).resolves.toBe(
      "example.com",
    );
  });
});

// Signed with dkimpy 1.1 (an external implementation) using throwaway keys made for this
// test. The body has trailing whitespace, tabs and empty lines at the end; Subject is folded.
describe("dkimpy known answers", () => {
  const message =
    "From: Example Service <no-reply@example.com>\r\n" +
    "To:   Account  <account@example.net>\r\n" +
    "Subject:\tYour sign-in\r\n code \r\n" +
    "Date: Thu, 11 Dec 2026 03:38:40 +0000\r\n" +
    "\r\n" +
    "Your code is 482913.  \t\r\n" +
    "\r\n" +
    " \tIt expires soon. \r\n" +
    "\r\n\r\n";
  const resolveTxt = resolver({
    "py._domainkey.example.com":
      "v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQD93oSvp6YpW+WRfZ3YTezGK5CKYqCpz8dpuFZFYAvsHRP+2QZFiXHAbx+UaznssL/hzgaYlOiY8oC1DnqSQ82teUuies0uwwGUY/x00Npd0+vAQkgIKhO9sZvvNr3LJiscsMXZ8lOoxEhBhMBd/DTAcPqHR3mx7ScyrwNzFZOWcQIDAQAB",
    "pyed._domainkey.example.com":
      "v=DKIM1; k=ed25519; p=OBB/Bb8Uh+h68lgmuUn+K6pRWL4+n4vQVHa1JkTT7JE=",
  });
  const signatures = {
    "simple/simple":
      "DKIM-Signature: v=1; a=rsa-sha256; c=simple/simple; d=example.com;\r\n i=@example.com; q=dns/txt; s=py; t=1796969848; h=from : to : subject;\r\n bh=vhDizlA0ZN8KYcmIwlB489s6JouWJ1SVzkswL0VLu3o=;\r\n b=GISfP6PUqP8mDRziQ/huoDowSB3UtyclrBx+9fxCSDZqLzVcl0bgM7PXMLPHhW6ggwRGs\r\n N9lnc4zGFyvQQIYTTJEG+GUA2YjnrLuvUtFWXH4cnRyjbOfPEwuPpivU06ZdTvPzK61yDKt\r\n a0Lo5c7e7tO0g/qehgaOhYqDVWAud+A=\r\n",
    "relaxed/simple":
      "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/simple; d=example.com;\r\n i=@example.com; q=dns/txt; s=py; t=1796969848; h=from : to : subject;\r\n bh=vhDizlA0ZN8KYcmIwlB489s6JouWJ1SVzkswL0VLu3o=;\r\n b=UH8lY9eq6A40SktzzproVeC2dPXhU1nIp9HMQrS1KjSbD1QM0EpK92aJCeovp4dYd0W50\r\n F8wWGemW57ef4jnFMWMLVEs0RsIyWw59uoqH/htpfIfxMAzSuYlQeES4qB/kg2qbKZ/QybY\r\n bimJbEImr/Dxk5SZ6GhkN+ZlfVJ387A=\r\n",
    "simple/relaxed":
      "DKIM-Signature: v=1; a=rsa-sha256; c=simple/relaxed; d=example.com;\r\n i=@example.com; q=dns/txt; s=py; t=1796969848; h=from : to : subject;\r\n bh=bQPtb+teO5ECyVp6rta32B5vzmoYQDU144CgRcRRUCI=;\r\n b=OpADi6gfDFw3Oc0q1VZX6Y8aeDYn9XIK81y2h/Tvqv740+cZgb5EObnlV53Zq4ckw3Wap\r\n Bj2xuQSuzxBNfTDKbCigPvwhTg4Zfx2yWyGP/9mLJt16rR0+gQk85Q/gfTh+sCKYoijnxNa\r\n orrS535avVV0jJy3MVhChUngkMFSdJk=\r\n",
    "ed25519 simple/simple":
      "DKIM-Signature: v=1; a=ed25519-sha256; c=simple/simple; d=example.com;\r\n i=@example.com; q=dns/txt; s=pyed; t=1796969848; h=from : to :\r\n subject; bh=vhDizlA0ZN8KYcmIwlB489s6JouWJ1SVzkswL0VLu3o=;\r\n b=F1RlooNNL8fIMnOJMuKuTEbcK9hEsCWCLEIvJ7PEQQMfo5p8/Tl7kplRsHXWujeIHCukm\r\n QLvHDtjP0+V62XcBQ==\r\n",
  };

  it.each(Object.entries(signatures))("verifies %s", async (_, signature) => {
    await expect(
      authenticatedDomain(bytes(signature + message), { resolveTxt, now: NOW }),
    ).resolves.toBe("example.com");
    const changed = (signature + message).replace("482913.  ", "482913.");
    const relaxedBody = signature.includes("/relaxed");
    await expect(authenticatedDomain(bytes(changed), { resolveTxt, now: NOW })).resolves.toBe(
      relaxedBody ? "example.com" : null,
    );
  });
});

const pieceText = (piece: CanonicalPiece) =>
  new TextDecoder().decode(piece instanceof Uint8Array ? piece : crlfBlock(piece.lineEnds));

describe("BodyCanonicalizer", () => {
  const canonical = (mode: "simple" | "relaxed", ...chunks: string[]) => {
    const canonicalizer = new BodyCanonicalizer(mode);
    const parts = [
      ...chunks.flatMap((chunk) => canonicalizer.push(bytes(chunk))),
      ...canonicalizer.end(),
    ];
    return parts.map(pieceText).join("");
  };

  it("follows RFC 6376 3.4.3 and 3.4.4", () => {
    expect(canonical("simple", "")).toBe("\r\n");
    expect(canonical("relaxed", "")).toBe("");
    expect(canonical("simple", "\r\n\r\n")).toBe("\r\n");
    expect(canonical("relaxed", " \t\r\n\r\n")).toBe("");
    expect(canonical("simple", "a \r\n\r\n")).toBe("a \r\n");
    expect(canonical("relaxed", " C \r\nD \t E\r\n\r\n\r\n")).toBe(" C\r\nD E\r\n");
    expect(canonical("relaxed", "a")).toBe("a\r\n");
    expect(canonical("simple", "a\r\n\r\nb")).toBe("a\r\n\r\nb\r\n");
  });

  it("holds many empty lines as a count", () => {
    const canonicalizer = new BodyCanonicalizer("simple");
    const empty = new Uint8Array(64 * 1024).fill(0x0a);
    for (let index = 0; index < 8; index++) expect(canonicalizer.push(empty)).toEqual([]);
    const pieces = canonicalizer.push(bytes("a\nx"));
    expect(pieces[0]).toEqual({ lineEnds: 8 * 64 * 1024 });
    // Line ends from the same chunk are written in place.
    expect(pieces).toHaveLength(2);
    expect(pieceText(pieces[1] ?? new Uint8Array())).toBe("a\r\nx");
  });

  it("matches a whole-string reference on random inputs and splits", () => {
    // Reference: RFC 6376 3.4.3 / 3.4.4 on the whole text, CRLF or bare LF ending a line.
    const reference = (input: string, mode: "simple" | "relaxed") => {
      let body = input
        .split(/\r?\n/)
        .map((line) => (mode === "relaxed" ? line.replace(/[ \t]+/g, " ").replace(/ $/, "") : line))
        .join("\r\n");
      while (body.endsWith("\r\n")) body = body.slice(0, -2);
      return mode === "relaxed" && body === "" ? "" : `${body}\r\n`;
    };
    // xorshift32, seeded, so a failure reproduces.
    let seed = 729;
    const random = (below: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % below;
    };
    const alphabet = ["a", " ", "\t", "\r", "\n", "\r\n"];
    for (let round = 0; round < 20_000; round++) {
      let input = "";
      for (let length = random(30); length > 0; length--) input += alphabet[random(6)];
      for (const mode of ["simple", "relaxed"] as const) {
        const chunks: string[] = [];
        for (let offset = 0; offset < input.length;) {
          const size = random(5);
          chunks.push(input.slice(offset, offset + size));
          offset += size;
        }
        expect(canonical(mode, ...chunks), JSON.stringify([input, mode])).toBe(
          reference(input, mode),
        );
      }
    }
  });

  it("gives the same bytes however the input is split", () => {
    const text = "a\r\r\n \t b\r\n\r\n \r\nc\r";
    for (const mode of ["simple", "relaxed"] as const) {
      const whole = canonical(mode, text);
      expect(canonical(mode, ...text.split(""))).toBe(whole);
    }
    expect(canonical("simple", "a\r", "\nb")).toBe("a\r\nb\r\n");
    expect(canonical("simple", "c\r")).toBe("c\r\r\n");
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
