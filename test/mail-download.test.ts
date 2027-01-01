import { describe, expect, it } from "vitest";
import {
  attachmentDisposition,
  attachmentResponse,
  cleanFileName,
  downloadName,
  downloadRequestRefusal,
  MAIL_ATTACHMENT_ROUTE,
} from "../src/web/mail-download.ts";

// Invisible characters are written by code point: in the source they would hide.
const RLO = String.fromCodePoint(0x202e);
const ZWJ = String.fromCodePoint(0x200d);

describe("attachment downloads", () => {
  it("names the file after the sender's name, made safe to save", () => {
    expect(downloadName("取引報告書_20261211.pdf", 0)).toBe("取引報告書_20261211.pdf");
    // Path separators, controls and direction marks are no part of a name; nor are
    // leading dots, which would hide the file.
    expect(downloadName("../../etc/passwd", 1)).toBe("etc passwd");
    expect(downloadName(`..\\x\u0000y${RLO}gpj.exe`, 1)).toBe("x y gpj.exe");
    expect(downloadName("a\r\nb.txt", 1)).toBe("a b.txt");
    // A lone surrogate, which no file name can hold; joiners, which can make a name
    // look empty, also inside emoji.
    expect(downloadName("x\uD800y.pdf", 1)).toBe("x y.pdf");
    expect(downloadName(`\u{1F468}${ZWJ}\u{1F469}.png`, 1)).toBe("\u{1F468} \u{1F469}.png");
    expect(downloadName(`${ZWJ}.bashrc`, 1)).toBe("bashrc");
    expect(downloadName(`${ZWJ}${String.fromCodePoint(0x200c)}${ZWJ}`, 2)).toBe("attachment-2");
    for (const nothing of [null, "", "   ", "...", "/", String.fromCodePoint(0x200b), RLO])
      expect(downloadName(nothing, 3), String(nothing)).toBe("attachment-3");
    expect(cleanFileName(null)).toBeNull();
    expect(cleanFileName(`invoice${RLO}fdp.exe`)).toBe("invoice fdp.exe");
    // At most 200 UTF-8 bytes, its extension kept.
    const encoded = (text: string) => new TextEncoder().encode(text).byteLength;
    const long = downloadName(`${"あ".repeat(400)}.xlsx`, 0);
    expect(encoded(long)).toBe(200);
    expect(long.endsWith("あ.xlsx")).toBe(true);
    expect(downloadName("x".repeat(400), 0)).toBe("x".repeat(200));
    // The longest name the extractor keeps (4 KiB) is cut in one pass.
    expect(downloadName(`${"x".repeat(4090)}.pdf`, 0)).toBe(`${"x".repeat(196)}.pdf`);
    expect(encoded(downloadName(`${"x".repeat(300)}.${"y".repeat(40)}`, 0))).toBe(200);
  });

  it("writes the name for any browser: ASCII, and UTF-8 for those that read it", () => {
    expect(attachmentDisposition("report.pdf")).toBe(
      `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    );
    expect(attachmentDisposition(`取引 "1"; 100%(a)'.pdf`)).toBe(
      `attachment; filename="__ _1__ 100_(a)'.pdf"; filename*=UTF-8''%E5%8F%96%E5%BC%95%20%221%22%3B%20100%25%28a%29%27.pdf`,
    );
  });

  it("answers only a navigation from fumi's own pages", () => {
    const request = (headers: Record<string, string>, method = "GET") =>
      new Request("https://fumi.example/api/web/mail/mail_x/attachment/0", { method, headers });
    const link = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" };
    for (const dest of ["document", "empty"]) {
      expect(downloadRequestRefusal(request({ ...link, "sec-fetch-dest": dest }))).toBeNull();
      expect(
        downloadRequestRefusal(request({ ...link, "sec-fetch-dest": dest }, "HEAD")),
      ).toBeNull();
    }
    for (const headers of [
      {},
      { ...link, "sec-fetch-dest": "iframe" },
      { ...link, "sec-fetch-dest": "image" },
      { ...link, "sec-fetch-site": "cross-site", "sec-fetch-dest": "document" },
      { ...link, "sec-fetch-site": "same-site", "sec-fetch-dest": "document" },
      { ...link, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
      { ...link, "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" },
    ])
      expect(downloadRequestRefusal(request(headers)), JSON.stringify(headers)).toMatchObject({
        status: 403,
      });
    expect(
      downloadRequestRefusal(request({ ...link, "sec-fetch-dest": "document" }, "POST")),
    ).toMatchObject({ status: 405 });
  });

  it("serves the bytes as a file to save, never to show", async () => {
    const response = attachmentResponse("a.html", 4, new Response("<b>").body);
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="a.html"; filename*=UTF-8''a.html`,
      "content-length": "4",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": "application/octet-stream",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    expect(await response.text()).toBe("<b>");
  });

  it("takes the part's index from the path in one spelling only", () => {
    expect(MAIL_ATTACHMENT_ROUTE.exec("/api/web/mail/mail_a-1/attachment/12")?.slice(1)).toEqual([
      "mail_a-1",
      "12",
    ]);
    for (const path of [
      "/api/web/mail/mail_a/attachment/01",
      "/api/web/mail/mail_a/attachment/10000",
      "/api/web/mail/mail_a/attachment/-1",
      "/api/web/mail/mail_a/attachment/part_1",
      "/api/web/mail/mail_a/attachment/1/",
      "/api/web/mail/mail_a%2Fb/attachment/1",
      "/api/web/mail/other/attachment/1",
    ])
      expect(MAIL_ATTACHMENT_ROUTE.test(path), path).toBe(false);
  });
});
