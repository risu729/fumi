import { describe, expect, it } from "vitest";
import { inlineTextBytes } from "../src/mime-inline-text.ts";

const encoder = new TextEncoder();
const count = (message: string) => inlineTextBytes(encoder.encode(message), 64 * 1024, 16);

function mixed(parts: string[], boundary = "synthetic") {
  return `Subject: Synthetic\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\npreamble\r\n${parts.map((part) => `--${boundary}\r\n${part}\r\n`).join("")}--${boundary}--\r\nepilogue\r\n`;
}

describe("encoded text part estimate before parsing", () => {
  it("counts a single-part body in full, with or without a Content-Type", () => {
    expect(count("Subject: Synthetic\r\n\r\n0123456789")).toBe(10);
    expect(count("Subject: Synthetic\r\nContent-Type: text/html\r\n\r\n0123456789")).toBe(10);
    expect(count("Subject: Synthetic\r\nContent-Type: image/png\r\n\r\n0123456789")).toBe(0);
    expect(count("Subject: Synthetic\r\nContent-Type: not a type\r\n\r\n0123456789")).toBe(10);
  });

  it("counts only text parts and skips attachments, preamble and epilogue", () => {
    const text = "Content-Type: text/plain\r\n\r\n0123456789";
    const html = "Content-Type: text/html\r\n\r\n01234";
    const attachment = `Content-Type: application/pdf\r\n\r\n${"x".repeat(1000)}`;
    const textAttachment = `Content-Type: text/plain\r\nContent-Disposition: attachment\r\n\r\n${"x".repeat(1000)}`;
    const message = `Content-Type: message/rfc822\r\n\r\nSubject: inner\r\n\r\n${"x".repeat(1000)}`;
    // Each counted part also carries the CRLF that precedes the next delimiter.
    expect(count(mixed([text, html, attachment, textAttachment, message]))).toBe(12 + 7);
  });

  it("counts calendar parts even as attachments", () => {
    const calendar = "Content-Type: text/calendar\r\nContent-Disposition: attachment\r\n\r\nBEGIN";
    expect(count(mixed([calendar]))).toBe(7);
  });

  it("recurses into nested multiparts with folded headers", () => {
    const alternative = mixed(
      ["Content-Type: text/plain\r\n\r\nplain", "Content-Type: text/html\r\n\r\nhtml"],
      "inner",
    ).replace(
      "Subject: Synthetic\r\nContent-Type: multipart/mixed;",
      "Content-Type: multipart/alternative;\r\n\t",
    );
    expect(count(mixed([alternative, "Content-Type: image/png\r\n\r\nxxxx"]))).toBe(7 + 6);
  });

  it("counts a multipart body in full when its boundary is missing or never delimits", () => {
    const body = "--other\r\nContent-Type: image/png\r\n\r\nxxxx\r\n--other--\r\n";
    expect(count(`Content-Type: multipart/mixed\r\n\r\n${body}`)).toBe(body.length);
    expect(count(`Content-Type: multipart/mixed; boundary=b\r\n\r\n${body}`)).toBe(body.length);
  });

  it("counts a part without a header section end in full", () => {
    expect(count(mixed([`Content-Type: image/png${"x".repeat(100)}`]))).toBe(125);
  });
});
