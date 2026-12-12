import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listLiveMail, readMailPage } from "../src/mail-read.ts";
import type { SenderAuthentication } from "../src/dkim.ts";
import { buildMailSignInLink, scrubMailSignInLinks } from "../src/mail-sign-in-link.ts";
import type { MailPrincipal } from "../src/principal.ts";
import { readMailSignInCandidates, signInLinkView } from "../src/sign-in-link-view.ts";

// Synthetic live mail only.
const RECEIVED = Date.UTC(2026, 11, 11, 3);
const MINUTE = 60_000;
const token = "a1".repeat(10);
const url = `https://app.example.com/login/${token}`;
const recipient = "owner@example.test";
const verified = async (): Promise<SenderAuthentication> => ({
  domain: "example.com",
  signed: true,
});
const unverified = async (): Promise<SenderAuthentication> => ({ domain: null, signed: false });
// Authenticated, but a passing signature leaves `To` unsigned (or has `l=`).
const unsigned = async (): Promise<SenderAuthentication> => ({
  domain: "example.com",
  signed: false,
});
const principal: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };

async function object(text: string, kind: string) {
  const bytes = new TextEncoder().encode(text);
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
  const key = `synthetic/sign-in/${kind}/${sha256}`;
  await env.MAIL_ARCHIVE.put(key, bytes, { sha256 });
  return key;
}

async function insert(
  id: string,
  input: {
    subject?: string;
    text?: string;
    html?: string;
    to?: unknown[];
    envelopeTo?: string;
    relayed?: boolean;
    /** The stored original, routed with its own SHA-256. */
    original?: string;
  },
) {
  const rawKey = `ingest/2026-12-11/${id}/raw.eml`;
  let rawSha256 = "a".repeat(64);
  if (input.original !== undefined) {
    const bytes = new TextEncoder().encode(input.original);
    rawSha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("");
    await env.MAIL_ARCHIVE.put(rawKey, bytes, { sha256: rawSha256 });
  }
  const receipt = {
    envelope: { from: "sender@example.com", to: input.envelopeTo ?? recipient },
    forward: input.relayed ? { status: "skipped", reason: "gmail_relay" } : { status: "forwarded" },
  };
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision,receipt_snapshot,forward_status) VALUES('email_routing','ingress-v1',?,?,?,?,'present','valid',?,0,0,?,?)`,
  )
    .bind(
      id,
      rawKey,
      `${rawKey}.receipt`,
      new Date(RECEIVED).toISOString(),
      rawSha256,
      JSON.stringify(receipt),
      input.relayed ? "skipped" : "forwarded",
    )
    .run();
  await env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at)
    VALUES(?,'mime-v1',?,1,?,'complete',?,'[]',0,'synthetic/body-json',?,?,?,0)`)
    .bind(
      rawKey,
      rawSha256,
      id,
      JSON.stringify({
        subject: input.subject ?? "Sign in to Example",
        from: { address: "no-reply@example.com" },
        to: input.to ?? [{ name: "", address: "Owner@Example.test" }],
      }),
      input.text === undefined ? null : await object(input.text, "text"),
      input.html === undefined ? null : await object(input.html, "html"),
      `synthetic/manifest/${id}`,
    )
    .run();
  return rawKey;
}

const row = (rawKey: string) =>
  env.MAIL_CATALOG.prepare("SELECT * FROM mail_sign_in_links WHERE raw_key=?")
    .bind(rawKey)
    .first<Record<string, unknown>>();

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await env.MAIL_CATALOG.exec(
    "DELETE FROM mail_sign_in_links; DELETE FROM mail_extractions; DELETE FROM archive_sources;",
  );
});

describe("sign-in links of live mail", () => {
  it("stores the one strict link with the verified domain and the stated lifetime", async () => {
    const rawKey = await insert("one", {
      html: `<p>This link expires in 10 minutes.</p><a href="${url}">Sign in</a>`,
    });
    const now = RECEIVED + MINUTE;
    expect(await buildMailSignInLink(env, rawKey, { now, checkSender: verified })).toEqual({
      status: "link",
    });
    expect(await row(rawKey)).toMatchObject({
      link_url: url,
      link_host: "app.example.com",
      domain: "example.com",
      cross_device: null,
      expires_at: RECEIVED + 10 * MINUTE,
      lifetime_stated: 1,
    });
    expect(await buildMailSignInLink(env, rawKey, { now, checkSender: verified })).toEqual({
      status: "current",
    });
  });

  it.each([
    ["the sender is not verified", {}, unverified],
    ["the passing signatures do not sign To", {}, unsigned],
    ["the signed To does not hold the recipient", { to: [{ address: "x@other.test" }] }, verified],
    ["the mail was delivered to another address", { envelopeTo: "alias@example.test" }, verified],
  ])("keeps only the mail page's candidates when %s", async (_, input, check) => {
    const rawKey = await insert("no-list", { ...input, html: `<a href="${url}">Sign in</a>` });
    expect(
      await buildMailSignInLink(env, rawKey, { now: RECEIVED + MINUTE, checkSender: check }),
    ).toEqual({ status: "candidates" });
    const stored = await row(rawKey);
    expect(stored).toMatchObject({ link_url: null, link_host: null, lifetime_stated: 0 });
    // Only the list's link is marked as offered.
    expect(JSON.parse(stored!["candidates_json"] as string)).toEqual([
      { url, host: "app.example.com", label: "sign_in", words: [], offered: false },
    ]);
  });

  it("warns on the page about a mail not addressed to the owner", async () => {
    const rawKey = await insert("forwarded", {
      to: [{ address: "someone@other.test" }],
      html: `<a href="${url}">Sign in</a>`,
    });
    await buildMailSignInLink(env, rawKey, { now: RECEIVED, checkSender: verified });
    expect(await readMailSignInCandidates(env, rawKey, RECEIVED)).toMatchObject({
      domain: "example.com",
      addressed: false,
      candidates: [{ url, offered: false }],
    });
  });

  it("gives no list link for a mail about another device", async () => {
    const rawKey = await insert("device", {
      html: `<p>A new device wants to sign in.</p><a href="${url}">Sign in</a>`,
    });
    expect(
      await buildMailSignInLink(env, rawKey, { now: RECEIVED, checkSender: verified }),
    ).toEqual({ status: "candidates" });
    expect(await readMailSignInCandidates(env, rawKey, RECEIVED)).toMatchObject({
      cross_device: "device",
      candidates: [{ url, offered: false }],
    });
  });

  it("keeps only the expired line of a mail built after its lifetime", async () => {
    const rawKey = await insert("late-build", {
      html: `<p>This link expires in 10 minutes.</p><a href="${url}">Sign in</a>`,
    });
    await buildMailSignInLink(env, rawKey, {
      now: RECEIVED + 12 * MINUTE,
      checkSender: verified,
    });
    expect(await row(rawKey)).toMatchObject({
      link_url: null,
      link_host: "app.example.com",
      candidates_json: null,
    });
  });

  it("reads the To of a group and of mail Gmail relayed to the forwarding address", async () => {
    const grouped = await insert("group", {
      to: [{ name: "team", group: [{ address: recipient }] }],
      html: `<a href="${url}">Sign in</a>`,
    });
    expect(
      await buildMailSignInLink(env, grouped, { now: RECEIVED, checkSender: verified }),
    ).toEqual({ status: "link" });
    const relayed = await insert("relayed", {
      relayed: true,
      envelopeTo: "fumi@example.test",
      to: [{ address: "owner@gmail.example" }],
      html: `<a href="${url}">Sign in</a>`,
    });
    expect(
      await buildMailSignInLink(
        { MAIL_CATALOG: env.MAIL_CATALOG, MAIL_ARCHIVE: env.MAIL_ARCHIVE },
        relayed,
        {
          now: RECEIVED,
          checkSender: verified,
        },
      ),
    ).toEqual({ status: "candidates" });
    await env.MAIL_CATALOG.exec("DELETE FROM mail_sign_in_links");
    const forwarding = { ...env, FORWARD_TO: "Owner@Gmail.example" };
    expect(
      await buildMailSignInLink(forwarding, relayed, { now: RECEIVED, checkSender: verified }),
    ).toEqual({ status: "link" });
    // The envelope recipient of a relayed mail is fumi's own address, not compared.
    const toFumi = await insert("relayed-fumi", {
      relayed: true,
      envelopeTo: "fumi@example.test",
      to: [{ address: "fumi@example.test" }],
      html: `<a href="${url}">Sign in</a>`,
    });
    expect(
      await buildMailSignInLink(forwarding, toFumi, { now: RECEIVED, checkSender: verified }),
    ).toEqual({ status: "candidates" });
  });

  it("stores no row without a candidate, and nothing for old mail", async () => {
    const plain = await insert("none", { html: `<a href="${url}">View details</a>` });
    expect(await buildMailSignInLink(env, plain, { now: RECEIVED, checkSender: verified })).toEqual(
      { status: "none" },
    );
    const subject = await insert("subject", {
      subject: "Weekly digest",
      html: `<a href="${url}">Sign in</a>`,
    });
    expect(
      await buildMailSignInLink(env, subject, { now: RECEIVED, checkSender: verified }),
    ).toEqual({ status: "none" });
    const late = await insert("late", { html: `<a href="${url}">Sign in</a>` });
    // No lifetime stated: 30 minutes, then 12 hours as expired.
    expect(
      await buildMailSignInLink(env, late, {
        now: RECEIVED + 30 * MINUTE + 12 * 60 * MINUTE,
        checkSender: verified,
      }),
    ).toEqual({ status: "expired" });
    expect(await row(plain)).toBeNull();
    expect(await row(late)).toBeNull();
  });

  it("throws, to be tried again, when the original could not be read", async () => {
    const rawKey = await insert("retry", { html: `<a href="${url}">Sign in</a>` });
    await expect(
      buildMailSignInLink(env, rawKey, {
        now: RECEIVED,
        checkSender: async () => {
          throw new Error("synthetic read failure");
        },
      }),
    ).rejects.toThrow("synthetic read failure");
    expect(await row(rawKey)).toBeNull();
    // The next attempt builds the row.
    expect(
      await buildMailSignInLink(env, rawKey, { now: RECEIVED, checkSender: verified }),
    ).toEqual({ status: "link" });
    expect(await row(rawKey)).toMatchObject({ link_url: url, dkim_pending: 0 });
  });

  it("rebuilds a row that fumi's former DKIM check left pending", async () => {
    const rawKey = await insert("pending", { html: `<a href="${url}">Sign in</a>` });
    await buildMailSignInLink(env, rawKey, { now: RECEIVED, checkSender: unverified });
    await env.MAIL_CATALOG.prepare("UPDATE mail_sign_in_links SET dkim_pending=1 WHERE raw_key=?")
      .bind(rawKey)
      .run();
    expect(
      await buildMailSignInLink(env, rawKey, { now: RECEIVED, checkSender: verified }),
    ).toEqual({ status: "link" });
    expect(await row(rawKey)).toMatchObject({ link_url: url, dkim_pending: 0 });
  });

  it("reads Cloudflare's verdict on the routed original", async () => {
    const original = (results: string) =>
      [
        "Received: from mail.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <owner@example.test>; Fri, 11 Dec 2026 03:00:00 +0000",
        "ARC-Seal: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=none; b=AAAA",
        `Authentication-Results: mx.cloudflare.net; ${results}`,
        "X-CF-SpamH-Score: 1",
        "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=example.com; s=s1; h=from:to:subject; bh=AAAA; b=AAAA",
        "From: Example <no-reply@example.com>",
        `To: ${recipient}`,
        "Subject: Sign in to Example",
        "",
        "Body",
        "",
      ].join("\r\n");
    const passing = await insert("cloudflare-pass", {
      html: `<a href="${url}">Sign in</a>`,
      original: original(
        "dkim=pass header.d=example.com header.s=s1 header.b=AAAAAAAA; dmarc=pass header.from=example.com policy.dmarc=reject; spf=pass smtp.mailfrom=bounce@example.com",
      ),
    });
    expect(await buildMailSignInLink(env, passing, { now: RECEIVED })).toEqual({
      status: "link",
    });
    expect(await row(passing)).toMatchObject({ link_url: url, domain: "example.com" });
    // SPF alone authenticates the domain, but no signature covers `To`: no list link.
    const spfOnly = await insert("cloudflare-spf", {
      html: `<a href="${url}">Sign in</a>`,
      original: original(
        "dkim=none; dmarc=pass header.from=example.com policy.dmarc=reject; spf=pass smtp.mailfrom=bounce@example.com",
      ),
    });
    expect(await buildMailSignInLink(env, spfOnly, { now: RECEIVED })).toEqual({
      status: "candidates",
    });
    expect(await row(spfOnly)).toMatchObject({ link_url: null, domain: "example.com" });
    const failing = await insert("cloudflare-fail", {
      html: `<a href="${url}">Sign in</a>`,
      original: original(
        "dkim=fail header.d=example.com header.s=s1 header.b=AAAAAAAA; dmarc=fail header.from=example.com policy.dmarc=reject; spf=fail smtp.mailfrom=bounce@example.com",
      ),
    });
    expect(await buildMailSignInLink(env, failing, { now: RECEIVED })).toEqual({
      status: "candidates",
    });
    expect(await row(failing)).toMatchObject({ link_url: null, domain: null });
  });

  it("verifies only the routed original", async () => {
    const rawKey = await insert("routed", { html: `<a href="${url}">Sign in</a>` });
    await env.MAIL_ARCHIVE.put(rawKey, "From: a@example.com\r\n\r\nOther bytes\r\n");
    expect(await buildMailSignInLink(env, rawKey, { now: RECEIVED })).toEqual({
      status: "candidates",
    });
    expect(await row(rawKey)).toMatchObject({ domain: null, dkim_pending: 0 });
  });

  it("clears a row without a stated lifetime 30 minutes after receipt, and deletes it 12 hours later", async () => {
    const rawKey = await insert("unstated", { html: `<a href="${url}">Sign in</a>` });
    await buildMailSignInLink(env, rawKey, { now: RECEIVED, checkSender: verified });
    expect(await scrubMailSignInLinks(env, RECEIVED + 29 * MINUTE)).toEqual({
      cleared: 0,
      deleted: 0,
    });
    expect(await scrubMailSignInLinks(env, RECEIVED + 30 * MINUTE)).toEqual({
      cleared: 1,
      deleted: 0,
    });
    expect(await readMailSignInCandidates(env, rawKey, RECEIVED + 31 * MINUTE)).toMatchObject({
      stated: false,
      expired: true,
    });
    expect(await scrubMailSignInLinks(env, RECEIVED + 30 * MINUTE + 12 * 60 * MINUTE)).toEqual({
      cleared: 0,
      deleted: 1,
    });
    expect(await row(rawKey)).toBeNull();
  });

  it("shows the link until it expires, then as expired for 12 hours, then not", async () => {
    const stored = {
      sign_in_url: url,
      sign_in_host: "app.example.com",
      sign_in_domain: "example.com",
      sign_in_expires_at: RECEIVED + 10 * MINUTE,
      sign_in_lifetime_stated: 1,
    };
    expect(signInLinkView(stored, RECEIVED)).toEqual({
      url,
      host: "app.example.com",
      domain: "example.com",
      expires_at: new Date(RECEIVED + 10 * MINUTE).toISOString(),
      stated: true,
      expired: false,
    });
    expect(signInLinkView(stored, RECEIVED + 10 * MINUTE)).toMatchObject({
      url: null,
      expired: true,
    });
    expect(signInLinkView(stored, RECEIVED + 10 * MINUTE + 12 * 60 * MINUTE - 1)).toMatchObject({
      expired: true,
    });
    expect(signInLinkView(stored, RECEIVED + 10 * MINUTE + 12 * 60 * MINUTE)).toBeNull();
    // Without a stated lifetime the expired line says so, for the same 12 hours.
    expect(
      signInLinkView({ ...stored, sign_in_lifetime_stated: 0 }, RECEIVED + 10 * MINUTE),
    ).toMatchObject({ url: null, stated: false, expired: true });
    expect(signInLinkView({ ...stored, sign_in_url: "http://app.example.com/x" }, RECEIVED)).toBe(
      null,
    );
  });

  it("serves the list's link and the page's candidates, and scrubs them", async () => {
    const rawKey = await insert("served", {
      html: `<p>This link is valid for 20 minutes.</p><a href="${url}">Sign in</a>`,
    });
    await buildMailSignInLink(env, rawKey, { now: RECEIVED, checkSender: verified });
    const page = await readMailPage(env, principal, "mail_served");
    // The page reads at the real time, long after the synthetic receipt.
    expect(page.sign_in).toBeNull();
    expect(page.sign_in_link).toBeNull();
    expect(await readMailSignInCandidates(env, rawKey, RECEIVED)).toEqual({
      candidates: [{ url, host: "app.example.com", label: "sign_in", words: [], offered: true }],
      cross_device: null,
      domain: "example.com",
      addressed: true,
      checked: true,
      expires_at: new Date(RECEIVED + 20 * MINUTE).toISOString(),
      stated: true,
      expired: false,
    });
    // Moved to the real time, the list and the page show it.
    const expiresAt = Date.now() + 10 * MINUTE;
    await env.MAIL_CATALOG.prepare("UPDATE mail_sign_in_links SET expires_at=? WHERE raw_key=?")
      .bind(expiresAt, rawKey)
      .run();
    const [listed] = await listLiveMail(env, principal, { limit: 1, before: null });
    expect(listed?.sign_in_link).toEqual({
      url,
      host: "app.example.com",
      domain: "example.com",
      expires_at: new Date(expiresAt).toISOString(),
      stated: true,
      expired: false,
    });
    expect((await readMailPage(env, principal, "mail_served")).sign_in?.candidates).toHaveLength(1);
    await env.MAIL_CATALOG.prepare("UPDATE mail_sign_in_links SET expires_at=? WHERE raw_key=?")
      .bind(RECEIVED + 20 * MINUTE, rawKey)
      .run();

    expect(await scrubMailSignInLinks(env, RECEIVED + 20 * MINUTE)).toEqual({
      cleared: 1,
      deleted: 0,
    });
    expect(await row(rawKey)).toMatchObject({ link_url: null, candidates_json: null });
    expect(await readMailSignInCandidates(env, rawKey, RECEIVED + 20 * MINUTE)).toEqual({
      candidates: [
        { url: null, host: "app.example.com", label: "sign_in", words: [], offered: false },
      ],
      cross_device: null,
      domain: "example.com",
      addressed: true,
      checked: true,
      expires_at: new Date(RECEIVED + 20 * MINUTE).toISOString(),
      stated: true,
      expired: true,
    });
    expect(await scrubMailSignInLinks(env, RECEIVED + 35 * MINUTE)).toEqual({
      cleared: 0,
      deleted: 0,
    });
    const gone = RECEIVED + 20 * MINUTE + 12 * 60 * MINUTE;
    expect(await scrubMailSignInLinks(env, gone)).toEqual({ cleared: 0, deleted: 1 });
    expect(await readMailSignInCandidates(env, rawKey, gone)).toBeNull();
  });

  it("does not read a row built from other bytes", async () => {
    const rawKey = await insert("other", { html: `<a href="${url}">Sign in</a>` });
    await buildMailSignInLink(env, rawKey, { now: RECEIVED, checkSender: verified });
    await env.MAIL_CATALOG.prepare("UPDATE mail_sign_in_links SET raw_sha256=? WHERE raw_key=?")
      .bind("b".repeat(64), rawKey)
      .run();
    expect(await readMailSignInCandidates(env, rawKey, RECEIVED)).toBeNull();
  });
});
