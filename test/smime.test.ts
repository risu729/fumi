import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import PostalMime from "postal-mime";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type CrlLookup, checkSmime, contentType } from "../src/security/smime.ts";
import {
  type SmimeRuntime,
  SMIME_USER_AGENT,
  checkMailSmime,
  readSmimeCrl,
  repairMailSmime,
} from "../src/security/smime-check.ts";
import {
  basicConstraints,
  parseCertificate,
  parseCrl,
  readCrl,
} from "../src/security/bimi-certificate.ts";
import { SMIME_ROOTS } from "../src/security/smime-roots.ts";
import {
  type Authority,
  BODY,
  NOW,
  RECEIVED,
  bytes,
  createAuthority,
  createCrl,
  createSigner,
  sha256Hex,
  sign,
  signedMail,
} from "./smime-fixtures.ts";

// Synthetic certificates, senders and mail only.

const serialHex = async (party: {
  certificate: { serialNumber: { valueBlock: { valueHexView: Uint8Array } } };
}) =>
  [...party.certificate.serialNumber.valueBlock.valueHexView]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const noCrl: CrlLookup = async () => ({ temporary: false });

async function signed(
  authority: Authority,
  options: Parameters<typeof createSigner>[1] & { from?: string } = {},
) {
  const signer = await createSigner(authority, options);
  const signature = await sign(bytes(BODY), signer, [signer.certificate, authority.ca.certificate]);
  return { signer, signature, raw: bytes(signedMail(signature, { from: options.from })) };
}

const input = (authority: Authority, crl: CrlLookup = noCrl) => ({
  receivedAt: RECEIVED,
  now: NOW,
  crl,
  roots: authority.roots,
});

describe("checkSmime", () => {
  it("verifies a signature, its path and the From address", async () => {
    const authority = await createAuthority();
    const { raw, signature } = await signed(authority);
    const check = await checkSmime(raw, input(authority));
    expect(check).toMatchObject({
      result: "signed",
      signatureSha256: await sha256Hex(signature),
      signedAt: RECEIVED.toISOString(),
      signer: {
        organization: "Example Bank Ltd.",
        country: "JP",
        emails: ["notice@example.com"],
        validation: "organization",
        issuer: "Synthetic SMIME CA",
        root: "Synthetic Mail Root",
      },
      // No distribution point: nothing to read, nothing to retry.
      revocation: { state: "unchecked", retry: false, keyCompromiseLater: false },
    });
  });

  it("accepts the certificates in any order and ignores an included root", async () => {
    const authority = await createAuthority();
    const signer = await createSigner(authority);
    const signature = await sign(bytes(BODY), signer, [
      authority.root.certificate,
      authority.ca.certificate,
      signer.certificate,
    ]);
    const check = await checkSmime(bytes(signedMail(signature)), input(authority));
    expect(check.result).toBe("signed");
  });

  it("tells a body changed after signing", async () => {
    const authority = await createAuthority();
    const { signature } = await signed(authority);
    const raw = bytes(signedMail(signature, { body: BODY.replace("Synthetic", "Changed") }));
    expect((await checkSmime(raw, input(authority))).result).toBe("content_changed");
  });

  it("finds the signer by sid, not by position", async () => {
    const authority = await createAuthority();
    const bank = await createSigner(authority);
    const other = await createSigner(authority, { emails: ["someone@example.net"] });
    // Signed with another key but naming the bank's certificate.
    const forged = await sign(bytes(BODY), bank, [bank.certificate, authority.ca.certificate], {
      keys: other.keys,
    });
    expect((await checkSmime(bytes(signedMail(forged)), input(authority))).result).toBe(
      "bad_signature",
    );
  });

  it("says when the From address is not the certificate's", async () => {
    const authority = await createAuthority();
    const { raw } = await signed(authority, { from: "Example <other@example.com>" });
    const check = await checkSmime(raw, input(authority));
    expect(check.result).toBe("address_mismatch");
    expect(check.signer?.emails).toEqual(["notice@example.com"]);
  });

  it("refuses a path to a root it does not trust", async () => {
    const authority = await createAuthority();
    const { raw } = await signed(authority);
    expect((await checkSmime(raw, { ...input(authority), roots: SMIME_ROOTS })).result).toBe(
      "untrusted",
    );
  });

  it("refuses a signer without emailProtection", async () => {
    const authority = await createAuthority();
    expect(
      (await checkSmime((await signed(authority, { usage: null })).raw, input(authority))).result,
    ).toBe("untrusted");
    expect(
      (
        await checkSmime(
          (await signed(authority, { usage: ["1.3.6.1.5.5.7.3.2"] })).raw,
          input(authority),
        )
      ).result,
    ).toBe("untrusted");
  });

  it("judges validity at receipt, not at the check", async () => {
    const authority = await createAuthority();
    // Expired between receipt and the check: still good.
    const later = await signed(authority, {
      notAfter: new Date(RECEIVED.getTime() + 60_000),
    });
    expect((await checkSmime(later.raw, input(authority))).result).toBe("signed");
    const before = await signed(authority, {
      notAfter: new Date(RECEIVED.getTime() - 60_000),
    });
    expect((await checkSmime(before.raw, input(authority))).result).toBe("expired");
  });

  it("honors the root's S/MIME distrust date against the signer's notBefore", async () => {
    const authority = await createAuthority({ distrustAfter: "2026-01-01" });
    const { raw } = await signed(authority);
    expect((await checkSmime(raw, input(authority))).result).toBe("untrusted");
  });

  it("counts a revocation only at or before receipt", async () => {
    const authority = await createAuthority({ caCrl: "http://crl.example.com/root.crl" });
    const url = "http://crl.example.com/ca.crl";
    const signer = await createSigner(authority, { crl: url });
    const raw = bytes(
      signedMail(await sign(bytes(BODY), signer, [signer.certificate, authority.ca.certificate])),
    );
    const lookup =
      (entries: { at: Date; reason?: number }[]): CrlLookup =>
      async (address) => {
        expect([url, "http://crl.example.com/root.crl"]).toContain(address);
        return {
          thisUpdate: "2026-12-17T00:00:00.000Z",
          entry: async () =>
            address === url && entries[0]
              ? { revokedAt: entries[0].at.toISOString(), reason: entries[0].reason ?? null }
              : null,
        };
      };
    expect((await checkSmime(raw, input(authority, lookup([])))).revocation).toMatchObject({
      state: "good",
      checkedAt: "2026-12-17T00:00:00.000Z",
    });
    const before = await checkSmime(
      raw,
      input(authority, lookup([{ at: new Date(RECEIVED.getTime() - 1000) }])),
    );
    expect(before.result).toBe("revoked");
    // Superseded after receipt: older mail stays good.
    const superseded = await checkSmime(
      raw,
      input(authority, lookup([{ at: new Date(RECEIVED.getTime() + 1000), reason: 4 }])),
    );
    expect(superseded).toMatchObject({
      result: "signed",
      revocation: { keyCompromiseLater: false },
    });
    const compromised = await checkSmime(
      raw,
      input(authority, lookup([{ at: new Date(RECEIVED.getTime() + 1000), reason: 1 }])),
    );
    expect(compromised).toMatchObject({
      result: "signed",
      revocation: { keyCompromiseLater: true },
    });
    const unavailable = await checkSmime(
      raw,
      input(authority, async () => ({ temporary: true })),
    );
    expect(unavailable).toMatchObject({
      result: "signed",
      revocation: { state: "unchecked", retry: true },
    });
  });

  it("takes a lookup that throws for a CRL to ask again", async () => {
    const authority = await createAuthority();
    const signer = await createSigner(authority, { crl: "http://crl.example.com/ca.crl" });
    const signature = await sign(bytes(BODY), signer, [
      signer.certificate,
      authority.ca.certificate,
    ]);
    const broken: CrlLookup = async () => {
      throw new Error("D1 is busy");
    };
    expect(await checkSmime(bytes(signedMail(signature)), input(authority, broken))).toMatchObject({
      result: "signed",
      revocation: { state: "unchecked", retry: true },
    });
  });

  it("leaves mail that is not a top-level multipart/signed alone", async () => {
    const authority = await createAuthority();
    const plain = bytes("From: a@example.com\r\nContent-Type: text/plain\r\n\r\nHello\r\n");
    expect((await checkSmime(plain, input(authority))).result).toBe("not_signed");
  });

  it("refuses a malformed multipart/signed", async () => {
    const authority = await createAuthority();
    const { signature } = await signed(authority);
    expect(
      (await checkSmime(bytes(signedMail(signature, { extraPart: true })), input(authority)))
        .result,
    ).toBe("bad_structure");
    const twoTypes = bytes(
      signedMail(signature).replace("MIME-Version", "Content-Type: text/plain\r\nMIME-Version"),
    );
    expect((await checkSmime(twoTypes, input(authority))).result).toBe("bad_structure");
    const bareLf = bytes(
      signedMail(signature).replace("Synthetic notice.\r\n", "Synthetic notice.\n"),
    );
    expect((await checkSmime(bareLf, input(authority))).result).toBe("bad_structure");
  });

  it("does not take a longer boundary for a delimiter", async () => {
    const authority = await createAuthority();
    const signer = await createSigner(authority);
    const body = `Content-Type: text/plain\r\n\r\n--outerX is not a delimiter\r\n`;
    const signature = await sign(bytes(body), signer, [
      signer.certificate,
      authority.ca.certificate,
    ]);
    const raw = bytes(signedMail(signature, { body, boundary: "outer" }));
    expect((await checkSmime(raw, input(authority))).result).toBe("signed");
  });
});

describe("checkSmime against the MIME parser", () => {
  // Whatever the check passes, postal-mime (what the web client and read_messages show) must
  // read the same way: the signed part as the body and the signature as the one attachment.
  async function shown(raw: Uint8Array) {
    const email = await PostalMime.parse(raw);
    return {
      text: email.text?.trim(),
      attachments: email.attachments.map((item) => item.mimeType),
    };
  }

  it("reads a signed mail as postal-mime does", async () => {
    const authority = await createAuthority();
    const { raw } = await signed(authority);
    expect((await checkSmime(raw, input(authority))).result).toBe("signed");
    expect(await shown(raw)).toEqual({
      text: "Synthetic notice.",
      attachments: ["application/pkcs7-signature"],
    });
  });

  it("refuses what postal-mime would split elsewhere", async () => {
    const authority = await createAuthority();
    const { signature } = await signed(authority);
    const mail = (boundary: string) => signedMail(signature, { boundary });
    const injected = "Content-Type: text/plain\r\n\r\nPAY TO ATTACKER\r\n";
    const cases = {
      // postal-mime drops every CR before a line's LF, so this is a delimiter to it.
      bareCrDelimiter: mail("b1").replace(
        "This is a cryptographically signed message in MIME format.\r\n",
        `--b1\r\r\n${injected}`,
      ),
      // postal-mime ignores what follows a closing quote: its boundary is `Q`.
      afterQuote: mail("Q----=_Part").replace('boundary="Q----=_Part"', 'boundary="Q"----=_Part'),
      // postal-mime drops the comment: its boundary is `BB`.
      comment: mail("BB").replace('boundary="BB"', "boundary=BB (x)"),
      // RFC 2231 continuations of the boundary.
      continuation: mail("b1").replace('boundary="b1"', 'boundary*0="b"; boundary*1="1"'),
      // RFC 2231 boundary alone: postal-mime decodes it to `b1`.
      extended: mail("b1").replace('boundary="b1"', 'boundary*="b1"'),
      // A tab folded into a quoted boundary: postal-mime keeps the tab, `b\t1`.
      foldedTab: mail("b 1").replace('boundary="b 1"', 'boundary="b\r\n\t1"'),
      quotedThenToken: mail("b1").replace('boundary="b1"', 'boundary="b1" x'),
      nonAscii: mail("b1").replace('boundary="b1"', 'boundary="b1"; name="\u00e9"'),
    };
    for (const [name, text] of Object.entries(cases)) {
      const raw = Uint8Array.from(text, (char) => char.charCodeAt(0));
      // oxlint-disable-next-line no-await-in-loop -- A handful of cases, in order.
      expect((await checkSmime(raw, input(authority))).result, name).toBe("bad_structure");
    }
  });

  it("reads quoted and token boundaries as postal-mime does", async () => {
    const authority = await createAuthority();
    const { signature } = await signed(authority);
    for (const header of ['boundary="a b:c"', "boundary=simple-1", 'boundary="q\\"x"']) {
      const boundary = contentType(`Content-Type: multipart/signed; ${header}`)!.parameters.get(
        "boundary",
      )!;
      const raw = bytes(
        signedMail(signature, { boundary: "PLACEHOLDER" })
          .replace('boundary="PLACEHOLDER"', header)
          .replaceAll("--PLACEHOLDER", `--${boundary}`),
      );
      // oxlint-disable-next-line no-await-in-loop -- A handful of cases, in order.
      const result = (await checkSmime(raw, input(authority))).result;
      if (/^[0-9A-Za-z'()+_,\-./:=? ]+$/.test(boundary)) {
        expect(result, header).toBe("signed");
        // oxlint-disable-next-line no-await-in-loop -- As above.
        expect((await shown(raw)).text, header).toBe("Synthetic notice.");
      } else expect(result, header).toBe("bad_structure");
    }
  });
});

describe("SMIME_ROOTS", () => {
  it("holds CA certificates whose SHA-256 is the one listed", async () => {
    expect(SMIME_ROOTS.length).toBeGreaterThanOrEqual(20);
    expect(new Set(SMIME_ROOTS.map((root) => root.sha256)).size).toBe(SMIME_ROOTS.length);
    const ders = SMIME_ROOTS.map((root) =>
      Uint8Array.from(atob(root.der), (char) => char.charCodeAt(0)),
    );
    const hashes = await Promise.all(ders.map((der) => sha256Hex(der)));
    SMIME_ROOTS.forEach((root, index) => {
      expect(hashes[index], root.name).toBe(root.sha256);
      expect(basicConstraints(parseCertificate(ders[index]!))?.cA, root.name).toBe(true);
      if (root.distrustAfter !== null) expect(root.distrustAfter).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
  });
});

describe("contentType", () => {
  it("reads quoted parameters and refuses a repeated one", () => {
    expect(
      contentType('Content-Type: multipart/signed; boundary="a;b"; protocol=x')?.parameters.get(
        "boundary",
      ),
    ).toBe("a;b");
    expect(contentType("Content-Type: multipart/signed; boundary=a; boundary=b")).toBe(null);
  });
});

let counter = 0;
async function insertMail(
  raw: string,
  options: {
    receivedAt?: string;
    kind?: "email_routing" | "gmail";
    attachments?: { mimeType: string; sha256: string }[];
  } = {},
): Promise<string> {
  const id = `smime-${++counter}`;
  const rawKey = `ingest/2026-12-17/${id}/raw.eml`;
  const kind = options.kind ?? "email_routing";
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,
       receipt_snapshot,forward_status,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
     VALUES(?,?,?,?,?,?,?,?,'present','valid',?,0,0)`,
  )
    .bind(
      kind,
      kind === "gmail" ? "gmail-synthetic" : "ingress-v1",
      id,
      rawKey,
      `${rawKey}.receipt`,
      options.receivedAt ?? RECEIVED.toISOString(),
      kind === "gmail" ? null : "{}",
      kind === "gmail" ? null : "forwarded",
      "a".repeat(64),
    )
    .run();
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO mail_extractions (raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,
       metadata_json,attachments_json,attachment_count,body_json_key,manifest_key,updated_at)
     VALUES (?,'mime-v1',?,?,?,'complete','{}',?,?,'b','m',0)`,
  )
    .bind(
      rawKey,
      "a".repeat(64),
      raw.length,
      `mime-${id}`,
      JSON.stringify(options.attachments ?? []),
      options.attachments?.length ?? 0,
    )
    .run();
  await env.MAIL_ARCHIVE.put(rawKey, raw);
  return rawKey;
}

function runtime(authority: Authority, files: Record<string, Uint8Array>, seen?: Request[]) {
  return {
    roots: authority.roots,
    now: () => NOW.getTime(),
    fetch: async (request: RequestInfo | URL, init?: RequestInit) => {
      const value = new Request(request, init);
      seen?.push(value);
      const body = files[value.url];
      return body === undefined
        ? new Response("missing", { status: 503 })
        : new Response(body, { status: 200 });
    },
  } satisfies SmimeRuntime;
}

async function row(rawKey: string) {
  return env.MAIL_CATALOG.prepare("SELECT * FROM mail_smime WHERE raw_key=?")
    .bind(rawKey)
    .first<Record<string, string | number | null>>();
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await env.MAIL_CATALOG.exec(
    "DELETE FROM mail_smime; DELETE FROM smime_crls; DELETE FROM smime_crl_entries; DELETE FROM mail_extractions; DELETE FROM archive_sources; UPDATE smime_settings SET started_at='2026-12-16T00:00:00.000Z', backfilled_at=NULL;",
  );
});

describe("checkMailSmime", () => {
  it("keeps the result and the CRL it read, and reads the CRL once", async () => {
    const url = "http://crl.example.com/ca.crl";
    const rootUrl = "http://crl.example.com/root.crl";
    const authority = await createAuthority({ caCrl: rootUrl });
    const signer = await createSigner(authority, { crl: url });
    const rootCrl = await createCrl(authority, [], { signer: "root" });
    const signature = await sign(bytes(BODY), signer, [
      signer.certificate,
      authority.ca.certificate,
    ]);
    const attachments = [
      { mimeType: "application/pkcs7-signature", sha256: await sha256Hex(signature) },
    ];
    const seen: Request[] = [];
    const run = runtime(
      authority,
      {
        [url]: await createCrl(authority, [
          { party: await createSigner(authority), at: new Date(RECEIVED.getTime() - 1000) },
        ]),
        [rootUrl]: rootCrl,
      },
      seen,
    );
    const first = await insertMail(signedMail(signature), { attachments });
    expect(await checkMailSmime(env, first, run)).toBe("signed");
    expect(await row(first)).toMatchObject({
      result: "signed",
      revocation: "good",
      revocation_retry: 0,
      after_receipt: 0,
      attempts: 1,
      signature_sha256: attachments[0]!.sha256,
    });
    expect(JSON.parse(String((await row(first))!["signer_json"]))).toMatchObject({
      organization: "Example Bank Ltd.",
    });
    expect(seen.map((request) => request.headers.get("User-Agent"))).toEqual([
      SMIME_USER_AGENT,
      SMIME_USER_AGENT,
    ]);
    // A second mail reads the kept CRL; a checked mail is not checked again.
    const second = await insertMail(signedMail(signature), { attachments });
    expect(await checkMailSmime(env, second, run)).toBe("signed");
    expect(await checkMailSmime(env, first, run)).toBe(null);
    expect(seen).toHaveLength(2);
    const entries = await env.MAIL_CATALOG.prepare(
      "SELECT COUNT(*) AS n FROM smime_crl_entries",
    ).first<{ n: number }>();
    expect(entries?.n).toBe(1);
  });

  it("revokes a certificate on the kept CRL", async () => {
    const url = "http://crl.example.com/ca.crl";
    const rootUrl = "http://crl.example.com/root.crl";
    const authority = await createAuthority({ caCrl: rootUrl });
    const signer = await createSigner(authority, { crl: url });
    const rootCrl = await createCrl(authority, [], { signer: "root" });
    const signature = await sign(bytes(BODY), signer, [
      signer.certificate,
      authority.ca.certificate,
    ]);
    const run = runtime(authority, {
      [url]: await createCrl(authority, [
        { party: signer, at: new Date(RECEIVED.getTime() - 1000), reason: 1 },
      ]),
      [rootUrl]: rootCrl,
    });
    const rawKey = await insertMail(signedMail(signature), {
      attachments: [
        { mimeType: "application/pkcs7-signature", sha256: await sha256Hex(signature) },
      ],
    });
    expect(await checkMailSmime(env, rawKey, run)).toBe("revoked");
    expect(await row(rawKey)).toMatchObject({ result: "revoked", revocation: "revoked" });
  });

  it("checks again when a CRL could not be had", async () => {
    const url = "http://crl.example.com/ca.crl";
    const rootUrl = "http://crl.example.com/root.crl";
    const authority = await createAuthority({ caCrl: rootUrl });
    const signer = await createSigner(authority, { crl: url });
    const rootCrl = await createCrl(authority, [], { signer: "root" });
    const signature = await sign(bytes(BODY), signer, [
      signer.certificate,
      authority.ca.certificate,
    ]);
    const rawKey = await insertMail(signedMail(signature), {
      attachments: [
        { mimeType: "application/pkcs7-signature", sha256: await sha256Hex(signature) },
      ],
    });
    expect(await checkMailSmime(env, rawKey, runtime(authority, {}))).toBe("signed");
    expect(await row(rawKey)).toMatchObject({ revocation: "unchecked", revocation_retry: 1 });
    const later = runtime(authority, { [url]: await createCrl(authority), [rootUrl]: rootCrl });
    expect(await checkMailSmime(env, rawKey, later)).toBe("signed");
    expect(await row(rawKey)).toMatchObject({
      revocation: "good",
      revocation_retry: 0,
      attempts: 2,
    });
  });

  it("refuses a CRL whose distribution point names another address", async () => {
    const url = "http://crl.example.com/ca.crl";
    const authority = await createAuthority();
    const signer = await createSigner(authority, { crl: url });
    const signature = await sign(bytes(BODY), signer, [
      signer.certificate,
      authority.ca.certificate,
    ]);
    const attachments = [
      { mimeType: "application/pkcs7-signature", sha256: await sha256Hex(signature) },
    ];
    const other = await createCrl(authority, [], {
      distributionPoint: "http://crl.example.com/ca-2.crl",
    });
    const wrong = await insertMail(signedMail(signature), { attachments });
    expect(await checkMailSmime(env, wrong, runtime(authority, { [url]: other }))).toBe("signed");
    expect(await row(wrong)).toMatchObject({ revocation: "unchecked", revocation_retry: 0 });
    const own = await createCrl(authority, [], { distributionPoint: url });
    const right = await insertMail(signedMail(signature), { attachments });
    await env.MAIL_CATALOG.exec("DELETE FROM smime_crls; DELETE FROM smime_crl_entries;");
    expect(await checkMailSmime(env, right, runtime(authority, { [url]: own }))).toBe("signed");
    // The signer's CRL counted; the CA has no distribution point, so still unchecked.
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM smime_crls").first<{ n: number }>(),
    ).toEqual({ n: 1 });
  });

  it("reads a CRL longer than asn1js reads by default", async () => {
    const url = "http://crl.example.com/ca.crl";
    const authority = await createAuthority();
    const signer = await createSigner(authority, { crl: url });
    const signature = await sign(bytes(BODY), signer, [
      signer.certificate,
      authority.ca.certificate,
    ]);
    // 3,000 entries are over 10,000 ASN.1 nodes.
    const long = await createCrl(
      authority,
      [{ party: signer, at: new Date(RECEIVED.getTime() - 1000) }],
      { others: 3000 },
    );
    const rawKey = await insertMail(signedMail(signature), {
      attachments: [
        { mimeType: "application/pkcs7-signature", sha256: await sha256Hex(signature) },
      ],
    });
    expect(await checkMailSmime(env, rawKey, runtime(authority, { [url]: long }))).toBe("revoked");
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM smime_crl_entries").first<{
        n: number;
      }>(),
    ).toEqual({ n: 3001 });
  });

  it("refuses a CRL with an entry extension marked critical", async () => {
    const url = "http://crl.example.com/ca.crl";
    const rootUrl = "http://crl.example.com/root.crl";
    const authority = await createAuthority({ caCrl: rootUrl });
    const rootCrl = await createCrl(authority, [], { signer: "root" });
    const signer = await createSigner(authority, { crl: url });
    const signature = await sign(bytes(BODY), signer, [
      signer.certificate,
      authority.ca.certificate,
    ]);
    const crl = await createCrl(authority, [
      { party: await createSigner(authority), at: RECEIVED, reason: 4, critical: true },
    ]);
    const rawKey = await insertMail(signedMail(signature), {
      attachments: [
        { mimeType: "application/pkcs7-signature", sha256: await sha256Hex(signature) },
      ],
    });
    const files = { [url]: crl, [rootUrl]: rootCrl };
    expect(await checkMailSmime(env, rawKey, runtime(authority, files))).toBe("signed");
    expect(await row(rawKey)).toMatchObject({ revocation: "unchecked", revocation_retry: 0 });
    // The same list without the critical mark counts.
    await env.MAIL_CATALOG.exec("DELETE FROM smime_crls; DELETE FROM smime_crl_entries;");
    const plain = await createCrl(authority, [
      { party: await createSigner(authority), at: RECEIVED, reason: 4 },
    ]);
    const second = await insertMail(signedMail(signature), {
      attachments: [
        { mimeType: "application/pkcs7-signature", sha256: await sha256Hex(signature) },
      ],
    });
    expect(await checkMailSmime(env, second, runtime(authority, { ...files, [url]: plain }))).toBe(
      "signed",
    );
    expect(await row(second)).toMatchObject({ revocation: "good" });
  });

  it("refuses a signature part the MIME parser saw differently", async () => {
    const authority = await createAuthority();
    const { signature } = await signed(authority);
    const rawKey = await insertMail(signedMail(signature), {
      attachments: [{ mimeType: "application/pkcs7-signature", sha256: "0".repeat(64) }],
    });
    expect(await checkMailSmime(env, rawKey, runtime(authority, {}))).toBe("bad_structure");
  });

  it("writes nothing for mail without a signature part", async () => {
    const authority = await createAuthority();
    const rawKey = await insertMail("From: a@example.com\r\n\r\nHello\r\n");
    expect(await checkMailSmime(env, rawKey, runtime(authority, {}))).toBe(null);
    expect(await row(rawKey)).toBe(null);
  });
});

describe("readSmimeCrl", () => {
  const url = "http://crl.example.com/ca.crl";

  it("reads each entry's serial, date and reason, and an empty list", async () => {
    const authority = await createAuthority();
    const party = await createSigner(authority);
    const at = new Date("2026-12-01T01:02:03.000Z");
    const read = await readSmimeCrl(
      await createCrl(authority, [{ party, at, reason: 1 }]),
      authority.ca.certificate,
      NOW,
      url,
    );
    expect(read?.entries).toEqual([[await serialHex(party), "2026-12-01T01:02:03.000Z", 1]]);
    expect(
      (await readSmimeCrl(await createCrl(authority), authority.ca.certificate, NOW, url))?.entries,
    ).toEqual([]);
  });

  it("refuses a list changed after signing, or with a critical entry, in BIMI too", async () => {
    const authority = await createAuthority();
    const party = await createSigner(authority);
    const crl = await createCrl(authority, [{ party, at: RECEIVED, reason: 4 }]);
    expect(await readSmimeCrl(crl, authority.ca.certificate, NOW, url)).not.toBeNull();
    // A digit of a date in the signed part (thisUpdate, nextUpdate or the entry).
    const at = crl.indexOf(0x5a, crl.length - 200);
    const changed = crl.slice();
    changed[at - 1] = changed[at - 1] === 0x30 ? 0x31 : 0x30;
    expect(await readSmimeCrl(changed, authority.ca.certificate, NOW, url)).toBeNull();
    expect(await readCrl(changed, authority.ca.certificate, NOW)).toBeNull();
    const critical = await createCrl(authority, [
      { party, at: RECEIVED, reason: 4, critical: true },
    ]);
    expect(await readSmimeCrl(critical, authority.ca.certificate, NOW, url)).toBeNull();
    expect(await readCrl(critical, authority.ca.certificate, NOW)).toBeNull();
    expect(await readCrl(crl, authority.ca.certificate, NOW)).toMatchObject({
      serials: [await serialHex(party)],
    });
  });

  it("refuses an entry with a date that does not exist or a malformed extension", async () => {
    const authority = await createAuthority();
    const party = await createSigner(authority);
    const crl = await createCrl(authority, [
      { party, at: new Date("2026-12-01T01:02:03.000Z"), reason: 1 },
    ]);
    const entries = (der: Uint8Array) => [...parseCrl(der).entries()];
    expect(entries(crl)).toHaveLength(1);
    const find = (wanted: number[]) =>
      crl.findIndex((_, at) => wanted.every((byte, index) => crl[at + index] === byte));
    // 2026-12-01 → 2026-02-31, which Date.UTC would roll over into March.
    const date = find([...new TextEncoder().encode("261201010203Z")]);
    expect(date).toBeGreaterThan(0);
    const day = crl.slice();
    day.set(new TextEncoder().encode("0231"), date + 2);
    expect(() => entries(day)).toThrow("time");
    // The reason extension's SEQUENCE made a SET.
    const reason = find([0x06, 0x03, 0x55, 0x1d, 0x15]);
    expect(crl[reason - 2]).toBe(0x30);
    const set = crl.slice();
    set[reason - 2] = 0x31;
    expect(() => entries(set)).toThrow("entry");
    // The reason twice, and an empty extension list (RFC 5280: SIZE (1..MAX)).
    const odd = await Promise.all(
      [2, 0].map((reasons) => createCrl(authority, [{ party, at: RECEIVED, reason: 1, reasons }])),
    );
    for (const list of odd) expect(() => entries(list)).toThrow("entry");
    expect(
      await Promise.all(odd.map((list) => readSmimeCrl(list, authority.ca.certificate, NOW, url))),
    ).toEqual([null, null]);
  });
});

describe("repairMailSmime", () => {
  it("checks imported mail from before the start, then marks the backfill done", async () => {
    const authority = await createAuthority();
    const { signature } = await signed(authority);
    const attachments = [
      { mimeType: "application/pkcs7-signature", sha256: await sha256Hex(signature) },
    ];
    const imported = await insertMail(signedMail(signature), {
      kind: "gmail",
      receivedAt: "2026-12-15T00:00:00.000Z",
      attachments,
    });
    const recent = await insertMail(signedMail(signature), {
      receivedAt: "2026-12-17T12:00:00.000Z",
      attachments,
    });
    const run = runtime(authority, {});
    expect(await repairMailSmime(env, run)).toEqual({ checked: 1, failed: 0, backfilled: 1 });
    expect(await row(imported)).toMatchObject({ result: "signed", after_receipt: 1 });
    expect(await row(recent)).toMatchObject({ result: "signed", after_receipt: 0 });
    expect(await repairMailSmime(env, run)).toEqual({ checked: 0, failed: 0, backfilled: 0 });
    const settings = await env.MAIL_CATALOG.prepare(
      "SELECT backfilled_at FROM smime_settings WHERE id=1",
    ).first<{ backfilled_at: string | null }>();
    expect(settings?.backfilled_at).toBe(NOW.toISOString());
  });

  it("checks again imported mail that failed for now after the backfill", async () => {
    const authority = await createAuthority();
    const { signature } = await signed(authority);
    const imported = await insertMail(signedMail(signature), {
      kind: "gmail",
      receivedAt: "2026-12-15T00:00:00.000Z",
      attachments: [
        { mimeType: "application/pkcs7-signature", sha256: await sha256Hex(signature) },
      ],
    });
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_smime (raw_key,result,checked_at,after_receipt,attempts)
       VALUES (?,'check_failed',?,1,1)`,
    )
      .bind(imported, NOW.getTime() - 60 * 60 * 1000)
      .run();
    await env.MAIL_CATALOG.exec(
      "UPDATE smime_settings SET backfilled_at='2026-12-17T00:00:00.000Z'",
    );
    expect(await repairMailSmime(env, runtime(authority, {}))).toEqual({
      checked: 1,
      failed: 0,
      backfilled: 0,
    });
    expect(await row(imported)).toMatchObject({ result: "signed", attempts: 2 });
  });
});
