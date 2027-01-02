import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  cloudflareAuth,
  MAIL_AUTH_HEADER_BYTES,
  parseAuthenticationResults,
  readMailAuth,
  receivedServer,
} from "../src/security/mail-auth.ts";
import { readMail } from "../src/mail/mail-read.ts";
import { readMailSender } from "../src/web/mail-queries.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { clearMail, insertMail } from "./synthetic-live-mail.ts";

const reader: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});

// The shape Cloudflare's MX writes at the top of a mail (2026-12-11, synthetic values).
const received =
  "Received: from mail-synthetic.example.net (192.0.2.1)\r\n        by cloudflare-email.net (cloudflare) id synthetic\r\n\tfor <me@example.invalid>; Fri, 11 Dec 2026 11:10:40 +0000\r\n";
const cloudflare = [
  "ARC-Seal: i=1; a=rsa-sha256; s=synthetic; d=example.invalid; cv=none; b=c3ludGhldGlj\r\n",
  "ARC-Message-Signature: i=1; a=rsa-sha256; c=relaxed/relaxed; d=example.invalid; b=c3ludA==\r\n",
  "ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=updates.example.com\r\n",
  "Received-SPF: softfail (mx.cloudflare.net: domain of bounce@example.net does not designate 192.0.2.1 as permitted sender) receiver=mx.cloudflare.net;\r\n",
  "Authentication-Results: mx.cloudflare.net;\r\n",
  "\tdkim=pass header.d=Updates.Example.COM header.s=s1 header.b=c3ludGhldGlj;\r\n",
  "\tdkim=pass header.d=amazonses.example header.s=s2 header.b=c3ludA==;\r\n",
  "\tdmarc=pass header.from=updates.example.com policy.dmarc=reject;\r\n",
  "\tspf=none (mx.cloudflare.net: no SPF record found for (nested, a=b) helo) smtp.helo=mail-synthetic.example.net;\r\n",
  '\tspf=softfail (mx.cloudflare.net: domain of bounce@example.net is not allowed) smtp.mailfrom="Bounce+X=Y@Example.NET";\r\n',
  '\tarc=pass smtp.remote-ip="2001:db8::1"\r\n',
  "X-CF-Spamh-Score: 3\r\n",
].join("");
const sender =
  "Received: by mail-synthetic.example.net with SMTP id synthetic; Fri, 11 Dec 2026 11:10:39 +0000\r\nFrom: Sender <sender@updates.example.com>\r\nTo: me@example.invalid\r\nSubject: Synthetic\r\n\r\nBody.\r\n";
const expected = {
  by: "mx.cloudflare.net",
  found: true,
  results: [
    { method: "dkim", result: "pass", properties: { "header.d": "updates.example.com" } },
    { method: "dkim", result: "pass", properties: { "header.d": "amazonses.example" } },
    {
      method: "dmarc",
      result: "pass",
      properties: { "header.from": "updates.example.com", "policy.dmarc": "reject" },
    },
    { method: "spf", result: "none", properties: { "smtp.helo": "mail-synthetic.example.net" } },
    { method: "spf", result: "softfail", properties: { "smtp.mailfrom": "example.net" } },
    { method: "arc", result: "pass", properties: {} },
  ],
  server: {
    ip: "192.0.2.1",
    host: null,
    helo: "mail-synthetic.example.net",
  },
};
const none = { by: "mx.cloudflare.net", found: false, results: [], server: null };
// A field a sender writes to look like Cloudflare's.
const forged =
  "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=bank.example; dmarc=pass header.from=bank.example\r\n";

describe("Cloudflare authentication results", () => {
  it("reads Cloudflare's own field: domains only, lowercased, comments and signatures left out", () => {
    expect(cloudflareAuth(received + cloudflare + sender, true)).toEqual(expected);
    // Bare LF line ends read the same.
    expect(cloudflareAuth((received + cloudflare + sender).replaceAll("\r\n", "\n"), true)).toEqual(
      expected,
    );
  });

  it("reads nothing a sender could have written", () => {
    // Below Cloudflare's run: its own field wins, the forged one is not read.
    const [senderReceived, rest] = [
      sender.slice(0, sender.indexOf("\r\n") + 2),
      sender.slice(sender.indexOf("\r\n") + 2),
    ];
    expect(cloudflareAuth(received + cloudflare + senderReceived + forged + rest, true)).toEqual(
      expected,
    );
    // Right after it, a sender's field joins the run: two fields, so neither. A sender can
    // hide Cloudflare's result this way, never replace it.
    expect(cloudflareAuth(received + cloudflare + forged + sender, true)).toEqual(none);
    // Inside the run (no other field between): two fields, so neither.
    expect(cloudflareAuth(received + forged + cloudflare + sender, true)).toEqual(none);
    // Cloudflare's block missing: the sender's field is not Cloudflare's.
    expect(cloudflareAuth(forged + sender, true)).toEqual(none);
    expect(cloudflareAuth(sender + forged, true)).toEqual(none);
    // A first Received of another host.
    expect(
      cloudflareAuth(
        received.replace("cloudflare-email.net", "cloudflare-email.net.example") + cloudflare,
        true,
      ),
    ).toEqual(none);
    // Cloudflare's run broken by another field before its Authentication-Results.
    expect(cloudflareAuth(received + "X-Other: 1\r\n" + cloudflare + sender, true)).toEqual(none);
    // Another authserv-id in the run.
    expect(
      cloudflareAuth(
        received +
          cloudflare.replace(
            "Authentication-Results: mx.cloudflare.net;",
            "Authentication-Results: mx.example;",
          ) +
          sender,
        true,
      ),
    ).toEqual(none);
  });

  it("reads nothing a sender's folded first line could join, nor other line ends", () => {
    const score = "X-CF-Spamh-Score: 3\r\n";
    const withoutScore = cloudflare.replace(score, "");
    const fold = " ; dkim=pass header.d=bank.example; dmarc=pass header.from=bank.example\r\n";
    // Cloudflare's field last in its run: the sender's folded line would join it.
    expect(cloudflareAuth(received + withoutScore + fold + sender, true)).toEqual(none);
    // Behind the score field, the fold joins that field and changes nothing.
    expect(cloudflareAuth(received + cloudflare + fold + sender, true)).toEqual(expected);
    // Lines ended by CR alone are no lines.
    expect(cloudflareAuth((received + cloudflare + sender).replaceAll("\r\n", "\r"), true)).toEqual(
      none,
    );
  });

  it("reads nothing from a header the read cut inside Cloudflare's run", () => {
    expect(cloudflareAuth(received + cloudflare, false)).toEqual(none);
    // Cut after the run ended: the run is whole.
    expect(cloudflareAuth(received + cloudflare + "Received: by mail-synth", false)).toEqual(
      expected,
    );
    // Cut inside its Authentication-Results.
    expect(
      cloudflareAuth(received + cloudflare.slice(0, cloudflare.indexOf("\tdmarc")), false),
    ).toEqual(none);
  });

  it("parses RFC 8601 values: versions, quoting, nested comments, unknown methods", () => {
    expect(
      parseAuthenticationResults(
        'MX.Cloudflare.NET 1 (comment, with=equals (nested)); dkim/1=PASS (good) header.d="example.com" header.i=@example.com; auth=pass smtp.auth=user; dmarc=fail header.from=not_a_domain! policy.dmarc=quarantine; spf=pass smtp.mailfrom=example.org smtp.mailfrom=other.example',
      ),
    ).toEqual({
      by: "mx.cloudflare.net",
      found: true,
      results: [
        {
          method: "dkim",
          result: "pass",
          properties: { "header.d": "example.com", "header.i": "example.com" },
        },
        { method: "dmarc", result: "fail", properties: { "policy.dmarc": "quarantine" } },
        { method: "spf", result: "pass", properties: { "smtp.mailfrom": "example.org" } },
      ],
      server: null,
    });
    // No results, spaces around `=`.
    expect(parseAuthenticationResults("mx.cloudflare.net; none")).toEqual({
      by: "mx.cloudflare.net",
      found: true,
      results: [],
      server: null,
    });
    expect(
      parseAuthenticationResults(
        'mx.cloudflare.net; dkim = fail reason="bad, b=c" header.d = example.com; spf=pass',
      )?.results,
    ).toEqual([
      { method: "dkim", result: "fail", properties: { "header.d": "example.com" } },
      { method: "spf", result: "pass", properties: {} },
    ]);
    // A comment or quoted string that runs past a `;` reads nothing: Cloudflare echoes
    // sender text, and an echoed `(` and `)` could hide its own results in between.
    expect(
      parseAuthenticationResults('mx.cloudflare.net; dkim=fail reason="bad; b=c"; spf=pass'),
    ).toBeNull();
    expect(
      parseAuthenticationResults(
        "mx.cloudflare.net; dkim=neutral header.i=x(@x.example; dmarc=fail; spf=pass (a)) x",
      ),
    ).toBeNull();
    // An unclosed comment or quote, or another authserv-id, reads nothing.
    expect(parseAuthenticationResults("mx.cloudflare.net; dkim=pass (open")).toBeNull();
    expect(parseAuthenticationResults('mx.cloudflare.net; dkim=pass header.d="open')).toBeNull();
    expect(parseAuthenticationResults("mx.example; dkim=pass")).toBeNull();
    // At most 16 results.
    expect(
      parseAuthenticationResults(`mx.cloudflare.net; ${"dkim=pass; ".repeat(40)}`)?.results,
    ).toHaveLength(16);
  });

  it("reads the server that handed the mail to Cloudflare from Cloudflare's Received", () => {
    const server = (value: string) => receivedServer(value);
    expect(
      server("from out.example.com (out-1.example.com [198.51.100.7]) by cloudflare-email.net"),
    ).toEqual({ ip: "198.51.100.7", host: "out-1.example.com", helo: "out.example.com" });
    // Cloudflare's own form: the address alone, without a reverse DNS name.
    expect(
      server(
        "from mta.example.com (198.51.100.7)\r\n        by cloudflare-email.net (cloudflare) id synthetic\r\n        for <me@example.invalid>; Fri, 11 Dec 2026 17:22:30 +0000",
      ),
    ).toEqual({ ip: "198.51.100.7", host: null, helo: "mta.example.com" });
    expect(
      server(
        "from mail-x.example.com (2001:DB8:4864:20::62b)\r\n        by cloudflare-email.net (cloudflare) id synthetic\r\n        for <me@example.invalid>; Fri, 11 Dec 2026 16:43:30 +0000",
      ),
    ).toEqual({ ip: "2001:db8:4864:20::62b", host: null, helo: "mail-x.example.com" });
    expect(
      server("from mail-x.example.com (IPv6:2001:db8::25) by cloudflare-email.net"),
    ).toMatchObject({ ip: "2001:db8::25", host: null });
    // A name and an address without brackets, or a name alone, is not that form: the
    // regular expression rejects a name of letters past f, the address check one of hex
    // letters only.
    expect(server("from x.example (mx.example) by cloudflare-email.net")).toBeNull();
    expect(server("from x.example (cafe.de) by cloudflare-email.net")).toBeNull();
    expect(server("from x.example (a.example 198.51.100.7) by cloudflare-email.net")).toBeNull();
    // No reverse DNS name, or a name of one label: none. An address literal as HELO.
    expect(server("from [198.51.100.7] ([198.51.100.7]) by cloudflare-email.net")).toEqual({
      ip: "198.51.100.7",
      host: null,
      helo: "[198.51.100.7]",
    });
    expect(server("from x.example (unknown [198.51.100.7]) by cloudflare-email.net")).toEqual({
      ip: "198.51.100.7",
      host: null,
      helo: "x.example",
    });
    // IPv6, with or without its tag; a HELO that is no name reads as none.
    expect(
      server("from bad_name! (v6.Example.NET [IPv6:2001:DB8::25]) by cloudflare-email.net"),
    ).toEqual({ ip: "2001:db8::25", host: "v6.example.net", helo: null });
    // No address, or one that is none: no server.
    expect(server("from x.example (x.example) by cloudflare-email.net")).toBeNull();
    expect(server("from x.example (x.example [999.1.1.1]) by cloudflare-email.net")).toBeNull();
    expect(server("by cloudflare-email.net")).toBeNull();
    expect(server("from x.example (x.example [:::::]) by cloudflare-email.net")).toBeNull();
    // A HELO of one label says nothing.
    expect(server("from localhost (unknown [198.51.100.7]) by cloudflare-email.net")).toEqual({
      ip: "198.51.100.7",
      host: null,
      helo: null,
    });
    // Nothing the HELO name could hold stands for Cloudflare's part: words after it, a
    // parenthesis or bracket in it, or a second "by cloudflare-email.net".
    expect(
      server(
        "from x (mail.bank.example [198.51.100.1]) (attacker.example [203.0.113.9]) by cloudflare-email.net",
      ),
    ).toBeNull();
    expect(
      server(
        "from x(mail.bank.example [198.51.100.1]) (a.example [203.0.113.9]) by cloudflare-email.net",
      ),
    ).toBeNull();
    // The same for the form without brackets.
    expect(server("from x (203.0.113.9) (198.51.100.1) by cloudflare-email.net")).toBeNull();
    expect(server("from x(203.0.113.9) (198.51.100.1) by cloudflare-email.net")).toBeNull();
    expect(
      server("from x (198.51.100.1) by cloudflare-email.net (203.0.113.9) by cloudflare-email.net"),
    ).toBeNull();
    expect(
      server("from [x] (mail.bank.example [198.51.100.1]) by cloudflare-email.net"),
    ).toMatchObject({ helo: null });
    expect(
      server(
        "from x (mail.bank.example [198.51.100.1]) by cloudflare-email.net (a.example [203.0.113.9]) by cloudflare-email.net",
      ),
    ).toBeNull();
    // A Received that fails the checks gives no server either.
    expect(cloudflareAuth(received + sender, true).server).toBeNull();
  });

  it("reads only live originals, from their first bytes", async () => {
    const key = "synthetic/auth/raw.eml";
    await env.MAIL_ARCHIVE.put(key, received + cloudflare + sender);
    expect(
      await readMailAuth(env.MAIL_ARCHIVE, { source_kind: "email_routing", raw_key: key }),
    ).toEqual(expected);
    // Gmail imports and mailbox exports carry other hosts' headers.
    expect(await readMailAuth(env.MAIL_ARCHIVE, { source_kind: "gmail", raw_key: key })).toBeNull();
    expect(
      await readMailAuth(env.MAIL_ARCHIVE, { source_kind: "mailbox_export", raw_key: key }),
    ).toBeNull();
    expect(
      await readMailAuth(env.MAIL_ARCHIVE, {
        source_kind: "email_routing",
        raw_key: "synthetic/auth/none",
      }),
    ).toBeNull();
    // A header longer than what is read: Cloudflare's run still comes first.
    await env.MAIL_ARCHIVE.put(
      key,
      received + cloudflare + `X-Long: ${"x".repeat(MAIL_AUTH_HEADER_BYTES)}\r\n` + sender,
    );
    expect(
      await readMailAuth(env.MAIL_ARCHIVE, { source_kind: "email_routing", raw_key: key }),
    ).toEqual(expected);
  });

  it("goes with read_messages and the sender details, and says when Gmail forwarded the mail", async () => {
    await clearMail(env.MAIL_CATALOG);
    const rawKey = await insertMail(env.MAIL_CATALOG, "synthetic-auth");
    await env.MAIL_ARCHIVE.put(rawKey, received + cloudflare + sender);
    await env.MAIL_ARCHIVE.put(
      "synthetic/body-json",
      JSON.stringify({ text: "Body.", html: null }),
    );
    const receipt = (snapshot: unknown) =>
      env.MAIL_CATALOG.prepare(
        "UPDATE archive_sources SET receipt_snapshot=?,forward_status='skipped' WHERE raw_key=?",
      )
        .bind(JSON.stringify(snapshot), rawKey)
        .run();
    await receipt({
      schemaVersion: 4,
      envelope: { from: "bounce+x@example.net", to: "me@example.invalid" },
    });
    for (const format of ["metadata", "full"] as const)
      expect(
        // oxlint-disable-next-line no-await-in-loop -- Two formats of one mail.
        await readMail(env, reader, "mail_synthetic-auth", format),
      ).toMatchObject({
        authentication: expected,
        envelope_from: "bounce+x@example.net",
        envelope_to: "me@example.invalid",
      });
    const minimal = await readMail(env, reader, "mail_synthetic-auth", "minimal");
    expect(minimal).not.toHaveProperty("authentication");
    expect(minimal).not.toHaveProperty("envelope_from");
    expect(minimal).not.toHaveProperty("envelope_to");
    expect(await readMailSender(env, reader, "mail_synthetic-auth")).toMatchObject({
      envelope_from: "bounce+x@example.net",
      envelope_to: "me@example.invalid",
      relayed: false,
      authentication: expected,
    });
    // Gmail's forward: its own envelope and delivery, said so.
    await receipt({
      schemaVersion: 4,
      envelope: { from: "me+caf_=me=example.invalid@gmail.example", to: "me@example.invalid" },
      forward: { status: "skipped", reason: "gmail_relay" },
    });
    expect(await readMailSender(env, reader, "mail_synthetic-auth")).toMatchObject({
      envelope_from: "me+caf_=me=example.invalid@gmail.example",
      relayed: true,
    });
    // A snapshot without an envelope, or not JSON: none.
    await receipt({ schemaVersion: 4, envelope: { from: 1, to: 2 } });
    expect(await readMailSender(env, reader, "mail_synthetic-auth")).toMatchObject({
      envelope_from: null,
      envelope_to: null,
    });
    await env.MAIL_CATALOG.prepare(
      "UPDATE archive_sources SET receipt_snapshot='{' WHERE raw_key=?",
    )
      .bind(rawKey)
      .run();
    expect((await readMailSender(env, reader, "mail_synthetic-auth")).envelope_from).toBeNull();
  });

  it("leaves the mail readable when its original cannot be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = {
      get: () => Promise.reject(new Error("synthetic R2 outage")),
      head: () => Promise.reject(new Error("synthetic R2 outage")),
    } as unknown as R2Bucket;
    expect(
      await readMailAuth(failing, { source_kind: "email_routing", raw_key: "synthetic/auth/x" }),
    ).toBeNull();
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({ event: "mail_auth_read_failed", error: "Error" }),
    );
    error.mockRestore();
  });
});
