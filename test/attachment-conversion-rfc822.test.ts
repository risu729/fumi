import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { convertRfc822 } from "../src/extraction/attachment-conversion-rfc822.ts";
import {
  convertMailAttachments,
  listSearchableAttachmentDerivatives,
  type AttachmentConversionEnvironment,
} from "../src/extraction/attachment-conversion.ts";
import { CONVERSION_LIMITS } from "../src/extraction/attachment-conversion-limits.ts";
import { ConversionBlocked, digest } from "../src/extraction/attachment-conversion-io.ts";
import { repairContentSearch, searchMailContent } from "../src/search/content-search.ts";
import { readAttachmentConversion, readMailAttachment } from "../src/mail/mail-resources.ts";
import { MIME_LIMITS } from "../src/extraction/mime-extraction.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const reader: MailPrincipal = { id: "synthetic-reader", scopes: ["mail:read"], fromAddresses: [] };
const base = "https://mail.example.invalid";
const now = 1800000000000;

describe("local message/rfc822 (.eml) conversion (#812)", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.MAIL_CATALOG.exec(
      "DELETE FROM mail_extractions; DELETE FROM archive_sources; DELETE FROM attachment_conversion_calls; DELETE FROM attachment_conversion_control; DELETE FROM mail_search_chunks; DELETE FROM mail_search_documents;",
    );
  });

  it("extracts deterministic headers, address groups, and plain-text body at depth 1", async () => {
    const eml = [
      "From: Billing Desk <billing@example.invalid>",
      "To: Team: Alice <alice@example.invalid>, bob@example.invalid;, Undisclosed recipients:;",
      "Date: Thu, 12 Nov 2026 09:00:00 +0000",
      "Subject: Invoice 88412",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Total due: 42,000 JPY.",
    ].join("\r\n");

    const result = await convertRfc822(encode(eml));
    expect(result.representation).toBe("local_rfc822_text");
    expect(result.provenance).toMatchObject({
      depth: 1,
      recursive: false,
      body_source: "text",
      nested_attachment_count: 0,
      truncated: false,
    });
    expect(decode(result.bytes)).toBe(
      [
        "From: Billing Desk <billing@example.invalid>",
        "To: Team: Alice <alice@example.invalid>, bob@example.invalid;, Undisclosed recipients:;",
        "Date: 2026-11-12T09:00:00.000Z",
        "Subject: Invoice 88412",
        "",
        "Total due: 42,000 JPY.",
      ].join("\n"),
    );
  });

  it("falls back to htmlToText for HTML-only embedded messages and handles headers-only messages", async () => {
    const htmlEml = [
      "From: alerts@example.invalid",
      "Subject: HTML Notice",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<html><head><style>body{color:red}</style></head><body><h1>Notice</h1><p>Order <b>#9981</b> shipped.</p><script>ignore()</script></body></html>",
    ].join("\r\n");

    const htmlResult = await convertRfc822(encode(htmlEml));
    expect(htmlResult.representation).toBe("local_rfc822_text");
    expect(htmlResult.provenance).toMatchObject({ body_source: "html", truncated: false });
    const htmlText = decode(htmlResult.bytes);
    expect(htmlText).toContain("Subject: HTML Notice");
    expect(htmlText).toContain("Order #9981 shipped.");
    expect(htmlText).not.toContain("ignore()");
    expect(htmlText).not.toContain("color:red");

    // Headers-only message with no blank line separator.
    const headersOnly = await convertRfc822(
      encode("From: bounce@example.invalid\r\nSubject: Delivery Status\r\n"),
    );
    expect(headersOnly.provenance).toMatchObject({ body_source: "headers_only" });
    expect(decode(headersOnly.bytes)).toBe(
      "From: bounce@example.invalid\nSubject: Delivery Status",
    );

    // HTML-only message whose stripped text is empty falls back cleanly to headers_only.
    const emptyHtml = await convertRfc822(
      encode(
        "From: tracker@example.invalid\r\nSubject: Pixel Only\r\nContent-Type: text/html\r\n\r\n<script>ignored()</script><style>a{}</style>",
      ),
    );
    expect(emptyHtml.provenance).toMatchObject({ body_source: "headers_only" });
    expect(decode(emptyHtml.bytes)).toBe("From: tracker@example.invalid\nSubject: Pixel Only");
  });

  it("never recursively parses nested message/rfc822 parts across attachment, inline, omitted disposition, and multipart/digest", async () => {
    const depth2 = [
      "From: inner@example.invalid",
      "Subject: Secret Depth Two",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "DEPTH2_MARKER_MUST_NOT_APPEAR",
    ].join("\r\n");

    const cases = [
      {
        name: "attachment disposition",
        eml: [
          "From: outer@example.invalid",
          "Subject: Attachment Wrapper",
          'Content-Type: multipart/mixed; boundary="outer-b"',
          "",
          "--outer-b",
          "Content-Type: text/plain; charset=utf-8",
          "",
          "DEPTH1_VISIBLE_MARKER",
          "--outer-b",
          "Content-Type: message/rfc822",
          'Content-Disposition: attachment; filename="nested.eml"',
          "",
          depth2,
          "--outer-b--",
        ].join("\r\n"),
      },
      {
        name: "inline disposition",
        eml: [
          "From: outer@example.invalid",
          "Subject: Inline Wrapper",
          'Content-Type: multipart/mixed; boundary="outer-b"',
          "",
          "--outer-b",
          "Content-Type: text/plain; charset=utf-8",
          "",
          "DEPTH1_VISIBLE_MARKER",
          "--outer-b",
          "Content-Type: message/rfc822",
          "Content-Disposition: inline",
          "",
          depth2,
          "--outer-b--",
        ].join("\r\n"),
      },
      {
        name: "omitted disposition",
        eml: [
          "From: outer@example.invalid",
          "Subject: Omitted Disposition Wrapper",
          'Content-Type: multipart/mixed; boundary="outer-b"',
          "",
          "--outer-b",
          "Content-Type: text/plain; charset=utf-8",
          "",
          "DEPTH1_VISIBLE_MARKER",
          "--outer-b",
          "Content-Type: message/rfc822",
          "",
          depth2,
          "--outer-b--",
        ].join("\r\n"),
      },
      {
        name: "multipart/digest default message/rfc822",
        eml: [
          "From: outer@example.invalid",
          "Subject: Digest Wrapper",
          'Content-Type: multipart/digest; boundary="digest-b"',
          "",
          "--digest-b",
          "",
          depth2,
          "--digest-b--",
        ].join("\r\n"),
      },
    ];

    for (const testCase of cases) {
      // oxlint-disable-next-line no-await-in-loop -- Distinct depth-1 boundary cases.
      const result = await convertRfc822(encode(testCase.eml));
      expect(result.provenance, testCase.name).toMatchObject({
        depth: 1,
        recursive: false,
        nested_attachment_count: 1,
      });
      const text = decode(result.bytes);
      expect(text, testCase.name).not.toContain("DEPTH2_MARKER_MUST_NOT_APPEAR");
      expect(text, testCase.name).not.toContain("Secret Depth Two");
    }
  });

  it("decodes ISO-2022-JP embedded emails with adjacent escape pairs cleanly", async () => {
    // "テスト" encoded in ISO-2022-JP with an empty ASCII->JIS escape pair inside:
    // ESC $ B 25 46 (テ) ESC ( B ESC $ B 25 39 25 48 (スト) ESC ( B
    const header = encode(
      "From: jp@example.invalid\r\nSubject: ISO2022\r\nContent-Type: text/plain; charset=iso-2022-jp\r\n\r\n",
    );
    const body = new Uint8Array([
      0x1b, 0x24, 0x42, 0x25, 0x46, 0x1b, 0x28, 0x42, 0x1b, 0x24, 0x42, 0x25, 0x39, 0x25, 0x48,
      0x1b, 0x28, 0x42,
    ]);
    const combined = new Uint8Array(header.length + body.length);
    combined.set(header);
    combined.set(body, header.length);
    const result = await convertRfc822(combined);
    const text = decode(result.bytes);
    expect(text).toContain("テスト");
    expect(text).not.toContain("\ufffd");
  });

  it("enforces source size, character/UTF-8 truncation (including surrogate pairs), and decoded-body bounds", async () => {
    await expect(
      convertRfc822(new Uint8Array(CONVERSION_LIMITS.rfc822Bytes + 1)),
    ).rejects.toMatchObject({ code: "source_size" });

    // Multi-byte Japanese body exceeding 256 KiB UTF-8 while under 100,000 chars.
    const longJapanese = "あ".repeat(95_000);
    const jpResult = await convertRfc822(
      encode(
        `From: jp@example.invalid\r\nSubject: 長文テスト\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${longJapanese}`,
      ),
    );
    expect(jpResult.provenance.truncated).toBe(true);
    expect(jpResult.bytes.byteLength).toBeLessThanOrEqual(CONVERSION_LIMITS.outputBytes);
    expect(decode(jpResult.bytes).length).toBeLessThanOrEqual(CONVERSION_LIMITS.outputCharacters);
    expect(decode(jpResult.bytes)).toContain("Subject: 長文テスト");

    // ASCII body exceeding 100,000 characters while under 256 KiB.
    const longAscii = "a".repeat(120_000);
    const asciiResult = await convertRfc822(
      encode(`From: a@example.invalid\r\nContent-Type: text/plain\r\n\r\n${longAscii}`),
    );
    expect(asciiResult.provenance.truncated).toBe(true);
    expect(decode(asciiResult.bytes).length).toBe(CONVERSION_LIMITS.outputCharacters);

    // Surrogate pairs ("😀", 4 UTF-8 bytes) straddling all 4 byte alignments at 256 KiB.
    for (const pad of [0, 1, 2, 3]) {
      const prefix = "a".repeat(pad);
      // 3-byte Japanese chars fill ~262 KiB quickly while staying under 100,000 code units.
      const body = `${prefix}${"あ".repeat(87_370)}${"😀".repeat(30)}`;
      // oxlint-disable-next-line no-await-in-loop -- Test all 4 UTF-8 alignments cleanly.
      const result = await convertRfc822(
        encode(`From: s@example.invalid\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`),
      );
      expect(result.provenance.truncated).toBe(true);
      expect(result.bytes.byteLength).toBeLessThanOrEqual(CONVERSION_LIMITS.outputBytes);
      // Strict UTF-8 decode proves no lone surrogate was produced.
      expect(() => new TextDecoder("utf-8", { fatal: true }).decode(result.bytes)).not.toThrow();
    }

    // Decoded inline text exceeding MIME_LIMITS.largeInputTextBytes (1 MiB) blocks cleanly
    // before postal-mime string allocation (multi-line so it stays under the 1 MiB line cap).
    const hugeBody = `${"x".repeat(76)}\r\n`.repeat(14_000);
    await expect(
      convertRfc822(
        encode(`From: big@example.invalid\r\nContent-Type: text/plain\r\n\r\n${hugeBody}`),
      ),
    ).rejects.toMatchObject({ code: "decoded_limit" });

    // Large text/calendar attachment is counted without decoding its payload into JS strings.
    const hugeIcs = "A".repeat(200_000);
    const icsEml = [
      "From: cal@example.invalid",
      "Subject: Calendar Invite",
      'Content-Type: multipart/mixed; boundary="cal-b"',
      "",
      "--cal-b",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Meeting details here.",
      "--cal-b",
      "Content-Type: text/calendar; method=REQUEST",
      "",
      hugeIcs,
      "--cal-b--",
    ].join("\r\n");
    const icsResult = await convertRfc822(encode(icsEml));
    expect(icsResult.provenance).toMatchObject({ nested_attachment_count: 1, body_source: "text" });
    expect(decode(icsResult.bytes)).toContain("Meeting details here.");
  });

  it("rejects headerless, empty, and overlong-line payloads with invalid_rfc822 or no_text", async () => {
    await expect(convertRfc822(encode("\r\n\r\n"))).rejects.toThrow(ConversionBlocked);
    await expect(convertRfc822(encode('{"not":"an email"}'))).rejects.toMatchObject({
      code: "invalid_rfc822",
    });
    await expect(convertRfc822(encode("Just plain text without headers"))).rejects.toMatchObject({
      code: "invalid_rfc822",
    });
    // Header with empty body and only whitespace headers -> no_text.
    await expect(convertRfc822(encode("X-Empty: \r\n\r\n   \r\n"))).rejects.toMatchObject({
      code: "no_text",
    });
    // Single line exceeding MIME_LIMITS.largeInputLineBytes.
    const longLine = `From: a@example.invalid\r\n\r\n${"z".repeat(MIME_LIMITS.largeInputLineBytes + 1)}`;
    await expect(convertRfc822(encode(longLine))).rejects.toMatchObject({
      code: "invalid_rfc822",
    });
  });

  it("converts generic .eml attachments locally without external providers and indexes them in search", async () => {
    const emlBytes = encode(
      [
        "From: Support <support@example.invalid>",
        "To: User <user@example.invalid>",
        "Subject: Forwarded Receipt",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Confirmation code EML-SEARCH-774411.",
      ].join("\r\n"),
    );
    const sha256 = await digest(emlBytes);
    const partKey = `synthetic/eml/${sha256}`;
    await env.MAIL_ARCHIVE.put(partKey, emlBytes, { sha256 });
    await env.MAIL_ARCHIVE.put(
      "synthetic/body-json",
      JSON.stringify({ text: "See attached.", html: null }),
    );
    const raw = "ingest/2026-11-12/eml-e2e/raw.eml";
    const manifest = "synthetic/manifest/eml-e2e";
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(
        "INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision) VALUES('email_routing','ingress-v1','eml-e2e',?,?,'2026-11-12T00:00:00.000Z','present','missing',?,0,0)",
      ).bind(raw, `${raw}.receipt`, "e".repeat(64)),
      env.MAIL_CATALOG.prepare(
        "INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,manifest_key,updated_at) VALUES(?,'mime-v1',?,100,'inst','complete',?,?,1,'synthetic/body-json',?,0)",
      ).bind(
        raw,
        "e".repeat(64),
        JSON.stringify({ subject: "Outer mail" }),
        JSON.stringify([
          {
            index: 0,
            key: partKey,
            sha256,
            size: emlBytes.length,
            mimeType: "application/octet-stream",
            filename: "forwarded.eml",
          },
        ]),
        manifest,
      ),
    ]);

    // No AI or ATTACHMENT_OCR bindings at all: local conversion succeeds at zero external cost.
    const convEnv: AttachmentConversionEnvironment = {
      MAIL_ARCHIVE: env.MAIL_ARCHIVE,
      MAIL_CATALOG: env.MAIL_CATALOG,
      ATTACHMENT_CONVERSION_CONFIG: JSON.stringify({
        version: 1,
        enabled: true,
        revision: "synthetic-eml-v1",
        documents: false,
        ocr: false,
        zip: false,
      }),
    };
    expect(await convertMailAttachments(convEnv, raw, now)).toEqual({
      enabled: true,
      processed: 1,
      submitted: 0,
    });
    const derivatives = await listSearchableAttachmentDerivatives(env, raw);
    expect(derivatives).toHaveLength(1);
    expect(derivatives[0]!.representation).toBe("local_rfc822_text");

    expect(await repairContentSearch(env)).toEqual({ indexed: 1, deferred: 0 });
    const search = await searchMailContent(env, reader, { query: "EML-SEARCH-774411" }, base);
    expect(search.matches).toHaveLength(1);
    expect(search.matches[0]!.citation).toMatchObject({
      part: "converted_0",
      original_sha256: sha256,
      representation: "local_rfc822_text",
    });

    const attachment = await readMailAttachment(
      env,
      reader,
      { message_id: "mail_eml-e2e", attachment_id: "part_0" },
      base,
    );
    expect(attachment.conversion).toMatchObject({
      state: "complete",
      representation: "local_rfc822_text",
    });
    const derivedSha = (attachment.conversion as { sha256: string }).sha256;
    const response = await readAttachmentConversion(
      new Request(`${base}/api/mail/mail_eml-e2e/conversions/part_0/${derivedSha}`),
      env,
      reader,
      "mail_eml-e2e",
      "part_0",
      derivedSha,
    );
    expect(await response.text()).toContain("Confirmation code EML-SEARCH-774411.");
  });
});
