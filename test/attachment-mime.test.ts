import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  excludedConversionSql,
  isExcludedConversionMime,
  isNativeSearchTextMime,
  isNonDocumentMime,
  resolveAttachmentMime,
} from "../src/extraction/attachment-mime.ts";

describe("attachment-mime", () => {
  it("normalizes aliases, parameters, legacy Office mismatches, and generic extensions", () => {
    expect(resolveAttachmentMime("image/jpg", null)).toBe("image/jpeg");
    expect(resolveAttachmentMime("IMAGE/PJPEG; name=a.jpg", null)).toBe("image/jpeg");
    expect(resolveAttachmentMime("application/x-pdf", null)).toBe("application/pdf");
    expect(resolveAttachmentMime("application/x-zip-compressed", null)).toBe("application/zip");
    expect(resolveAttachmentMime("application/x-zip", null)).toBe("application/zip");
    expect(resolveAttachmentMime("text/x-markdown; charset=utf-8", null)).toBe("text/markdown");
    expect(resolveAttachmentMime("text/md", null)).toBe("text/markdown");
    expect(resolveAttachmentMime("application/msword", "contract.DOCX")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    // Genuine legacy .doc stays application/msword.
    expect(resolveAttachmentMime("application/msword", "contract.doc")).toBe("application/msword");
    expect(resolveAttachmentMime("application/vnd.ms-excel", "budget.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(resolveAttachmentMime("application/vnd.ms-excel", "macro.xlsm")).toBe(
      "application/vnd.ms-excel.sheet.macroenabled.12",
    );
    expect(resolveAttachmentMime("application/vnd.ms-excel", "binary.xlsb")).toBe(
      "application/vnd.ms-excel.sheet.binary.macroenabled.12",
    );
    expect(resolveAttachmentMime("application/vnd.ms-powerpoint", "deck.pptx")).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(resolveAttachmentMime("application/octet-stream", "dir/notes.md")).toBe("text/markdown");
    expect(resolveAttachmentMime("application/octet-stream", "forwarded.eml")).toBe(
      "message/rfc822",
    );
    expect(resolveAttachmentMime("application/octet-stream", "dir\\readme.TXT")).toBe("text/plain");
    expect(resolveAttachmentMime("application/octet-stream", "dir/.txt")).toBe(
      "application/octet-stream",
    );
    expect(resolveAttachmentMime("application/octet-stream", "smime.p7s")).toBe(
      "application/octet-stream",
    );
    expect(resolveAttachmentMime(null, null)).toBe("application/octet-stream");
    expect(resolveAttachmentMime("", "")).toBe("application/octet-stream");
    expect(resolveAttachmentMime("application/octet-stream", "constructor")).toBe(
      "application/octet-stream",
    );
    expect(resolveAttachmentMime("application/octet-stream", "foo.toString")).toBe(
      "application/octet-stream",
    );
    expect(resolveAttachmentMime("application/octet-stream", "foo.__proto__")).toBe(
      "application/octet-stream",
    );
    expect(resolveAttachmentMime("application/msword", "foo.constructor")).toBe(
      "application/msword",
    );
    expect(resolveAttachmentMime("constructor", "constructor")).toBe("constructor");
  });

  it("classifies native text and non-document transport parts consistently", () => {
    for (const mime of ["text/plain", "text/markdown"]) {
      expect(isNativeSearchTextMime(mime)).toBe(true);
      expect(isNonDocumentMime(mime)).toBe(false);
      expect(isExcludedConversionMime(mime)).toBe(true);
    }
    for (const mime of [
      "application/pkcs7-signature",
      "application/x-pkcs7-signature",
      "application/tlsrpt+gzip",
    ]) {
      expect(isNativeSearchTextMime(mime)).toBe(false);
      expect(isNonDocumentMime(mime)).toBe(true);
      expect(isExcludedConversionMime(mime)).toBe(true);
    }
    for (const mime of ["application/pdf", "image/jpeg", "application/zip"]) {
      expect(isNativeSearchTextMime(mime)).toBe(false);
      expect(isNonDocumentMime(mime)).toBe(false);
      expect(isExcludedConversionMime(mime)).toBe(false);
    }
  });

  it("keeps excludedConversionSql() in exact parity with JS classification in SQLite", async () => {
    const cases: [string | null, string | null][] = [
      ["text/plain", "notes.txt"],
      ["TEXT/PLAIN; charset=utf-8", "notes.txt"],
      ["\ttext/plain\r\n", null],
      ["text/markdown", "README.md"],
      ["text/x-markdown; charset=utf-8", "guide.md"],
      ["text/md", null],
      ["application/pkcs7-signature", "smime.p7s"],
      ["application/x-pkcs7-signature; name=smime.p7s", "smime.p7s"],
      ["application/tlsrpt+gzip", "report.json.gz"],
      ["application/octet-stream", "notes.txt"],
      ["application/octet-stream", "notes.txt\n"],
      ["application/octet-stream", "dir/notes.MD\t"],
      ["application/octet-stream", "dir\\guide.markdown"],
      ["application/octet-stream", "計画.md"],
      ["application/octet-stream", "a.b.txt"],
      ["application/octet-stream", "..txt"],
      ["application/octet-stream", ".txt"],
      ["application/octet-stream", "dir/.txt"],
      ["application/octet-stream", "dir\\.md"],
      ["application/octet-stream", "smime.p7s"],
      ["application/octet-stream", "invoice.pdf"],
      ["application/force-download", "notes.txt"],
      ["application/unknown", "notes.md"],
      ["", "notes.txt"],
      [null, "notes.txt"],
      [null, null],
      ["application/msword", "proposal.docx"],
      ["application/msword", "notes.txt"],
      ["application/pdf", "notes.txt"],
      ["image/jpg", "notes.md"],
      ["application/x-zip", "archive.zip"],
      ["message/rfc822", "forwarded.eml"],
      ["application/octet-stream", "forwarded.eml"],
      ["application/octet-stream", "foo.toString"],
    ];
    const predicate = excludedConversionSql("?1", "?2");
    for (const [mime, filename] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- Parity matrix assertions against SQLite.
      const row = await env.MAIL_CATALOG.prepare(`SELECT (${predicate}) AS excluded`)
        .bind(mime, filename)
        .first<{ excluded: number }>();
      const expected = isExcludedConversionMime(resolveAttachmentMime(mime, filename));
      expect(Boolean(row?.excluded), `SQL/JS mismatch for (${mime}, ${filename})`).toBe(expected);
    }
  });
});
