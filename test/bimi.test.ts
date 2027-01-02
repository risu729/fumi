import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type BimiResult,
  type BimiRuntime,
  BIMI_USER_AGENT,
  bimiHasLogo,
  checkMailBimi,
  repairMailBimi,
} from "../src/security/bimi.ts";
import type { ResolveTxt } from "../src/security/dkim.ts";
import {
  NOW,
  TINY_PS_LOGO,
  chainPem,
  createAuthority,
  createCrl,
  createLeaf,
  toPem,
} from "./bimi-fixtures.ts";

// Synthetic domains and addresses only.
const header = (options: { from?: string; auth?: string } = {}) =>
  [
    "Received: from mail.example.net (192.0.2.1)\r\n        by cloudflare-email.net (cloudflare) id synthetic\r\n",
    "Authentication-Results: mx.cloudflare.net;\r\n",
    options.auth ??
      "\tdkim=pass header.d=example.com header.s=s1;\r\n\tdmarc=pass header.from=example.com policy.dmarc=reject;\r\n\tspf=pass smtp.mailfrom=bounce.example.net\r\n",
    "X-CF-Spamh-Score: 1\r\n",
    `From: Example <${options.from ?? "news@example.com"}>\r\n`,
    "To: me@example.invalid\r\nSubject: Synthetic\r\n\r\nBody.\r\n",
  ].join("");

let counter = 0;
async function insertMail(
  raw: string,
  options: { receivedAt?: string; forward?: "gmail_relay" } = {},
): Promise<string> {
  const id = `bimi-${++counter}`;
  const rawKey = `ingest/2026-12-12/${id}/raw.eml`;
  const receipt = JSON.stringify({
    forward: { status: "skipped", reason: options.forward ?? null },
  });
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,
       receipt_snapshot,forward_status,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
     VALUES('email_routing','ingress-v1',?,?,?,?,?,'forwarded','present','valid',?,0,0)`,
  )
    .bind(
      id,
      rawKey,
      `${rawKey}.receipt`,
      options.receivedAt ?? "2999-01-01T00:00:00.000Z",
      receipt,
      "a".repeat(64),
    )
    .run();
  await env.MAIL_ARCHIVE.put(rawKey, raw);
  return rawKey;
}

function runtime(
  records: Record<string, string[]>,
  files: Record<string, Uint8Array | string>,
  roots: { name: string; pem: string }[],
  options: { failing?: string[]; seen?: Request[] } = {},
): BimiRuntime {
  const resolveTxt: ResolveTxt = async (name) => {
    if (options.failing?.includes(name)) throw new Error("doh_rcode_2");
    const txt = records[name];
    return txt ? { txt, ttl: 300 } : null;
  };
  return {
    resolveTxt,
    roots,
    now: () => NOW.getTime(),
    fetch: async (input, init) => {
      const request = new Request(input, init);
      options.seen?.push(request);
      const body = files[request.url];
      return body === undefined
        ? new Response("missing", { status: 404 })
        : new Response(body, { status: 200 });
    },
  };
}

async function row(rawKey: string) {
  return env.MAIL_CATALOG.prepare("SELECT * FROM mail_bimi WHERE raw_key=?")
    .bind(rawKey)
    .first<Record<string, string | number | null>>();
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await env.MAIL_CATALOG.exec(
    "DELETE FROM mail_bimi; DELETE FROM bimi_domains; DELETE FROM bimi_certificates; DELETE FROM bimi_crls; DELETE FROM archive_sources; UPDATE bimi_settings SET started_at='2026-12-12T00:00:00.000Z', backfilled_at=NULL;",
  );
});

describe("checkMailBimi", () => {
  // What tells an open list that a logo came (#777) agrees with what the list shows.
  afterEach(async () => {
    const { results } = await env.MAIL_CATALOG.prepare(
      "SELECT result,logo_sha256 FROM mail_bimi",
    ).all<{ result: BimiResult; logo_sha256: string | null }>();
    for (const { result, logo_sha256 } of results)
      expect(bimiHasLogo(result), result).toBe(logo_sha256 !== null);
  });

  it("shows a VMC's logo and keeps what held at receipt", async () => {
    const authority = await createAuthority({ caCrl: "http://crl.example.com/root.crl" });
    const leaf = await createLeaf(authority, { crl: "http://crl.example.com/ca.crl" });
    const seen: Request[] = [];
    const run = runtime(
      {
        "_dmarc.example.com": ["v=DMARC1; p=reject"],
        "default._bimi.example.com": [
          "v=BIMI1; l=https://example.com/logo.svg; a=https://example.com/vmc.pem",
        ],
      },
      {
        "https://example.com/vmc.pem": chainPem(leaf, authority),
        "http://crl.example.com/ca.crl": await createCrl(authority),
        "http://crl.example.com/root.crl": await createCrl(authority, [], { signer: "root" }),
      },
      [{ name: "Synthetic Mark Root", pem: authority.rootPem }],
      { seen },
    );
    const rawKey = await insertMail(header());
    expect(await checkMailBimi(env, rawKey, run)).toBe("vmc");
    const stored = await row(rawKey);
    expect(stored).toMatchObject({
      result: "vmc",
      from_domain: "example.com",
      record_domain: "example.com",
      revocation: "good",
      after_receipt: 0,
      certificate_failure: null,
    });
    const logo = await env.MAIL_ARCHIVE.get(`derived/bimi-v1/logo/${stored!["logo_sha256"]}.png`);
    expect(logo!.httpMetadata?.contentType).toBe("image/png");
    expect(new Uint8Array(await logo!.arrayBuffer())[1]).toBe(0x50);
    const certificate = await env.MAIL_CATALOG.prepare(
      "SELECT summary_json FROM bimi_certificates WHERE sha256=?",
    )
      .bind(stored!["certificate_sha256"])
      .first<{ summary_json: string }>();
    expect(JSON.parse(certificate!.summary_json)).toMatchObject({
      kind: "vmc",
      holder: "Example Corp",
    });
    // The record's own logo is not fetched when a certificate passes.
    expect(seen.map((request) => request.url)).not.toContain("https://example.com/logo.svg");
    expect(seen.every((request) => request.headers.get("User-Agent") === BIMI_USER_AGENT)).toBe(
      true,
    );
    // Checked once: a second call changes nothing.
    expect(await checkMailBimi(env, rawKey, run)).toBeNull();
  });

  it("shows a self-asserted logo without a certificate, or with one that fails", async () => {
    const authority = await createAuthority();
    const leaf = await createLeaf(authority, { domains: ["other.example"] });
    const run = runtime(
      {
        "_dmarc.example.com": ["v=DMARC1; p=quarantine"],
        "default._bimi.example.com": ["v=BIMI1; l=https://example.com/logo.svg"],
        "_dmarc.example.org": ["v=DMARC1; p=reject"],
        "default._bimi.example.org": [
          "v=BIMI1; l=https://example.org/logo.svg; a=https://example.org/vmc.pem",
        ],
      },
      {
        "https://example.com/logo.svg": TINY_PS_LOGO,
        "https://example.org/logo.svg": TINY_PS_LOGO,
        "https://example.org/vmc.pem": chainPem(leaf, authority),
      },
      [{ name: "Synthetic Mark Root", pem: authority.rootPem }],
    );
    const plain = await insertMail(header());
    expect(await checkMailBimi(env, plain, run)).toBe("self_asserted");
    const failing = await insertMail(
      header({
        from: "news@example.org",
        auth: "\tdkim=pass header.d=example.org;\r\n\tdmarc=pass header.from=example.org\r\n",
      }),
    );
    expect(await checkMailBimi(env, failing, run)).toBe("self_asserted");
    expect(await row(failing)).toMatchObject({ certificate_failure: "certificate_domain" });
  });

  it("shows no logo for a revoked certificate", async () => {
    const authority = await createAuthority();
    const leaf = await createLeaf(authority, { crl: "http://crl.example.com/ca.crl" });
    const run = runtime(
      {
        "_dmarc.example.com": ["v=DMARC1; p=reject"],
        "default._bimi.example.com": [
          "v=BIMI1; l=https://example.com/logo.svg; a=https://example.com/vmc.pem",
        ],
      },
      {
        "https://example.com/logo.svg": TINY_PS_LOGO,
        "https://example.com/vmc.pem": chainPem(leaf, authority),
        "http://crl.example.com/ca.crl": await createCrl(authority, [leaf]),
      },
      [{ name: "Synthetic Mark Root", pem: authority.rootPem }],
    );
    const rawKey = await insertMail(header());
    expect(await checkMailBimi(env, rawKey, run)).toBe("certificate_revoked");
    expect(await row(rawKey)).toMatchObject({ logo_sha256: null, revocation: "revoked" });
  });

  it.each([
    [
      "DMARC passed only on ARC",
      {
        auth: "\tdkim=fail header.d=example.com;\r\n\tdmarc=pass header.from=example.com;\r\n\tarc=pass\r\n",
      },
      "not_aligned",
    ],
    ["a DMARC failure", { auth: "\tdmarc=fail header.from=example.com\r\n" }, "dmarc_not_pass"],
    [
      "a pass for another From domain",
      { auth: "\tdkim=pass header.d=example.net;\r\n\tdmarc=pass header.from=example.net\r\n" },
      "dmarc_not_pass",
    ],
  ])("refuses %s", async (_, options, result) => {
    const run = runtime({ "_dmarc.example.com": ["v=DMARC1; p=reject"] }, {}, []);
    const rawKey = await insertMail(header(options));
    expect(await checkMailBimi(env, rawKey, run)).toBe(result);
  });

  it("refuses two From fields, Gmail forwards, and a policy that is not enforced", async () => {
    const run = runtime({ "_dmarc.example.com": ["v=DMARC1; p=none"] }, {}, []);
    const twoFrom = await insertMail(header().replace("To:", "From: other@example.net\r\nTo:"));
    expect(await checkMailBimi(env, twoFrom, run)).toBe("from_unusable");
    const forwarded = await insertMail(header(), { forward: "gmail_relay" });
    expect(await checkMailBimi(env, forwarded, run)).toBe("forwarded");
    const relaxed = await insertMail(header());
    expect(await checkMailBimi(env, relaxed, run)).toBe("dmarc_not_enforced");
  });

  it("keeps a temporary failure for the scheduled pass, which checks it again", async () => {
    const records = {
      "_dmarc.example.com": ["v=DMARC1; p=reject"],
      "default._bimi.example.com": ["v=BIMI1; l=https://example.com/logo.svg"],
    };
    const files = { "https://example.com/logo.svg": TINY_PS_LOGO };
    const rawKey = await insertMail(header(), { receivedAt: NOW.toISOString() });
    const failing = runtime(records, files, [], { failing: ["default._bimi.example.com"] });
    expect(await checkMailBimi(env, rawKey, failing)).toBe("check_failed");
    const later = { ...runtime(records, files, []), now: () => NOW.getTime() + 11 * 60 * 1000 };
    expect(await repairMailBimi(env, later)).toEqual({ checked: 1, failed: 0, backfilled: 0 });
    expect(await row(rawKey)).toMatchObject({ result: "self_asserted" });
  });

  it("checks live mail received before the start, marked as after receipt, then stops", async () => {
    const run = runtime(
      {
        "_dmarc.example.com": ["v=DMARC1; p=reject"],
        "default._bimi.example.com": ["v=BIMI1; l=https://example.com/logo.svg"],
      },
      { "https://example.com/logo.svg": TINY_PS_LOGO },
      [],
    );
    const old = await insertMail(header(), { receivedAt: "2026-11-01T00:00:00.000Z" });
    expect(await repairMailBimi(env, run)).toEqual({ checked: 0, failed: 0, backfilled: 1 });
    expect(await row(old)).toMatchObject({ result: "self_asserted", after_receipt: 1 });
    expect(await repairMailBimi(env, run)).toEqual({ checked: 0, failed: 0, backfilled: 0 });
    const settings = await env.MAIL_CATALOG.prepare(
      "SELECT backfilled_at FROM bimi_settings",
    ).first<{
      backfilled_at: string | null;
    }>();
    expect(settings?.backfilled_at).toBe(NOW.toISOString());
  });

  it("falls back to the record's logo when the certificate file is not base64", async () => {
    const run = runtime(
      {
        "_dmarc.example.com": ["v=DMARC1; p=reject"],
        "default._bimi.example.com": [
          "v=BIMI1; l=https://example.com/logo.svg; a=https://example.com/vmc.pem",
        ],
      },
      {
        "https://example.com/logo.svg": TINY_PS_LOGO,
        "https://example.com/vmc.pem":
          "-----BEGIN CERTIFICATE-----\nA\n-----END CERTIFICATE-----\n",
      },
      [],
    );
    const rawKey = await insertMail(header());
    expect(await checkMailBimi(env, rawKey, run)).toBe("self_asserted");
    expect(await row(rawKey)).toMatchObject({
      certificate_failure: "certificate_unreadable",
      attempts: 1,
    });
  });

  it("lets a passing read fill the summary a failing copy of the leaf left empty", async () => {
    const authority = await createAuthority();
    const leaf = await createLeaf(authority, { domains: ["example.com", "example.org"] });
    const records = {
      "_dmarc.example.com": ["v=DMARC1; p=reject"],
      "default._bimi.example.com": ["v=BIMI1; l=; a=https://example.com/vmc.pem"],
      "_dmarc.example.org": ["v=DMARC1; p=reject"],
      "default._bimi.example.org": ["v=BIMI1; l=; a=https://example.org/vmc.pem"],
    };
    const roots = [{ name: "Synthetic Mark Root", pem: authority.rootPem }];
    // The same leaf without its chain first.
    const broken = runtime(
      records,
      { "https://example.org/vmc.pem": toPem(leaf.certificate) },
      roots,
    );
    const first = await insertMail(
      header({
        from: "news@example.org",
        auth: "\tdkim=pass header.d=example.org;\r\n\tdmarc=pass header.from=example.org\r\n",
      }),
    );
    expect(await checkMailBimi(env, first, broken)).toBe("no_logo");
    const passing = runtime(
      records,
      { "https://example.com/vmc.pem": chainPem(leaf, authority) },
      roots,
    );
    const second = await insertMail(header());
    expect(await checkMailBimi(env, second, passing)).toBe("vmc");
    const sha = (await row(second))!["certificate_sha256"];
    expect((await row(first))!["certificate_sha256"]).toBe(sha);
    const certificate = await env.MAIL_CATALOG.prepare(
      "SELECT summary_json FROM bimi_certificates WHERE sha256=?",
    )
      .bind(sha)
      .first<{ summary_json: string | null }>();
    expect(JSON.parse(certificate!.summary_json!)).toMatchObject({ kind: "vmc" });
  });

  it("judges today's DMARC policy even when the domain's result is cached", async () => {
    const records: Record<string, string[]> = {
      "_dmarc.example.com": ["v=DMARC1; p=reject"],
      "default._bimi.example.com": ["v=BIMI1; l=https://example.com/logo.svg"],
    };
    const run = runtime(records, { "https://example.com/logo.svg": TINY_PS_LOGO }, []);
    expect(await checkMailBimi(env, await insertMail(header()), run)).toBe("self_asserted");
    records["_dmarc.example.com"] = ["v=DMARC1; p=none"];
    expect(await checkMailBimi(env, await insertMail(header()), run)).toBe("dmarc_not_enforced");
  });

  it("stops retrying a mail after its attempts, and the backfill still ends", async () => {
    const records = { "_dmarc.example.com": ["v=DMARC1; p=reject"] };
    const old = await insertMail(header(), { receivedAt: "2026-11-01T00:00:00.000Z" });
    let clock = NOW.getTime();
    const failing = {
      ...runtime(records, {}, [], { failing: ["default._bimi.example.com"] }),
      now: () => clock,
    };
    for (let attempt = 1; attempt <= 5; attempt++) {
      // oxlint-disable-next-line no-await-in-loop -- One pass after another.
      expect(await repairMailBimi(env, failing)).toEqual({ checked: 0, failed: 1, backfilled: 0 });
      clock += 11 * 60 * 1000;
    }
    expect(await row(old)).toMatchObject({ result: "check_failed", attempts: 5 });
    expect(await repairMailBimi(env, failing)).toEqual({ checked: 0, failed: 0, backfilled: 0 });
    const settings = await env.MAIL_CATALOG.prepare(
      "SELECT backfilled_at FROM bimi_settings",
    ).first<{ backfilled_at: string | null }>();
    expect(settings?.backfilled_at).not.toBeNull();
  });

  it("leaves mail fresher than ten minutes to its own workflow step", async () => {
    await env.MAIL_CATALOG.exec(
      "UPDATE bimi_settings SET started_at='2026-12-11T00:00:00.000Z', backfilled_at=NULL",
    );
    const run = runtime({ "_dmarc.example.com": ["v=DMARC1; p=none"] }, {}, []);
    const fresh = await insertMail(header(), {
      receivedAt: new Date(NOW.getTime() - 60 * 1000).toISOString(),
    });
    expect(await repairMailBimi(env, run)).toEqual({ checked: 0, failed: 0, backfilled: 0 });
    expect(await row(fresh)).toBeNull();
  });

  it("skips imported mail", async () => {
    const run = runtime({}, {}, []);
    expect(await checkMailBimi(env, "gmail/missing/raw.eml", run)).toBeNull();
  });
});
