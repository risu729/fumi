import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { assessPdfMarkdownQuality } from "../src/extraction/attachment-conversion-backends.ts";
import { probePdfEncryption, unlockPdf } from "../src/extraction/attachment-conversion-pdf.ts";
import {
  encryptedPdf,
  overPageLimitPdf,
  ownerOnlyPdf,
  syntheticPdfPassword as password,
} from "./fixtures/encrypted-pdf.ts";

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

describe("PDF toMarkdown quality heuristic (#813)", () => {
  it("accepts clean digital English and Japanese text-layer PDFs", () => {
    expect(
      assessPdfMarkdownQuality(
        "Invoice #2026-1201\nAcme Cloud Inc.\nTotal due: $148.00\nDue date: 2026-12-31",
        120 * 1024,
      ),
    ).toBeNull();
    expect(
      assessPdfMarkdownQuality(
        "ご請求書 2026年12月分\n株式会社テスト\nご請求金額: 38,500円（税込）\nお支払期限: 2026年12月31日",
        180 * 1024,
      ),
    ).toBeNull();
    // Large clean digital PDF (>= 200 KiB) with >= 400 non-whitespace code points stays on Stage 1.
    expect(assessPdfMarkdownQuality("請求明細: ".repeat(120), 500 * 1024)).toBeNull();
    // Astral CJK Extension B characters count by code point (not UTF-16 code units).
    expect(assessPdfMarkdownQuality("𠮷".repeat(24), 50 * 1024)).toBeNull();
    expect(assessPdfMarkdownQuality("𠮷".repeat(23), 50 * 1024)).toBe("empty_or_minimal_text");
  });

  it("flags empty/minimal, garbled-CMap (including supplementary PUA), and low-density hybrid PDFs for OCR fallback", () => {
    expect(assessPdfMarkdownQuality("", 50 * 1024)).toBe("empty_or_minimal_text");
    expect(assessPdfMarkdownQuality("  Page 1 / 2 \n ", 80 * 1024)).toBe("empty_or_minimal_text");
    expect(
      assessPdfMarkdownQuality(
        "Invoice \ufffd\ufffd\ufffd\ufffd\ufffd\ufffd total amount 10000 yen due now",
        50 * 1024,
      ),
    ).toBe("garbled_text");
    expect(
      assessPdfMarkdownQuality(
        "Header \ue001\ue002\ue003\ue004\ue005 broken font cmap text body",
        50 * 1024,
      ),
    ).toBe("garbled_text");
    expect(
      assessPdfMarkdownQuality(
        `Header ${String.fromCodePoint(0xf0001).repeat(5)} supplementary PUA glyphs text`,
        50 * 1024,
      ),
    ).toBe("garbled_text");
    expect(assessPdfMarkdownQuality("!!!---###***///===+++:::;;;~~~```^^^&&&", 50 * 1024)).toBe(
      "garbled_text",
    );
    // Hybrid PDF: 500 KiB file with only a 60-char digital header/footer -> low_text_density.
    expect(
      assessPdfMarkdownQuality(
        "領収書 2026年12月1日 株式会社サンプル Page 1 of 1 お問い合わせ窓口 03-0000-0000",
        500 * 1024,
      ),
    ).toBe("low_text_density");
    // Small 80 KiB PDF with the same 60-char text is not flagged as hybrid.
    expect(
      assessPdfMarkdownQuality(
        "領収書 2026年12月1日 株式会社サンプル Page 1 of 1 お問い合わせ窓口 03-0000-0000",
        80 * 1024,
      ),
    ).toBeNull();
  });
});

describe("isolated PDF encryption probing and decryption (#813)", () => {
  it("probes encrypted, owner-password-only, unencrypted, ObjStm-encrypted, and invalid PDFs in an isolated child Worker", async () => {
    const load = vi.fn((code: WorkerLoaderWorkerCode) => env.PDF_LOADER!.load(code));
    const loader = { load, get: vi.fn() } as WorkerLoader;

    expect(await probePdfEncryption(loader, bytes(encryptedPdf))).toEqual({ status: "encrypted" });
    expect(load).toHaveBeenCalledWith(
      expect.objectContaining({
        env: {},
        globalOutbound: null,
        limits: { cpuMs: 2000, subRequests: 0 },
        mainModule: "parser.js",
      }),
    );

    // Owner-password-only PDF (empty user password, modify: false) is unprotected directly.
    const ownerProbed = await probePdfEncryption(env.PDF_LOADER!, bytes(ownerOnlyPdf));
    expect(ownerProbed).toMatchObject({ status: "unlocked_empty_password", pages: 1 });
    if (ownerProbed.status === "unlocked_empty_password") {
      expect(await probePdfEncryption(env.PDF_LOADER!, ownerProbed.bytes)).toEqual({
        status: "unencrypted",
      });
    }

    // Encrypted PDF 1.5+ whose /Root throws in unauthenticated PDF.load still probes as encrypted.
    expect(
      await probePdfEncryption(
        env.PDF_LOADER!,
        new TextEncoder().encode("%PDF-1.7\ntrailer << /Root 1 0 R /En#63rypt 2 0 R >>"),
      ),
    ).toEqual({ status: "encrypted" });

    expect(
      await probePdfEncryption(env.PDF_LOADER!, new TextEncoder().encode("not a valid pdf")),
    ).toEqual({ status: "invalid_pdf" });
    await expect(
      probePdfEncryption(env.PDF_LOADER!, new Uint8Array(10 * 1024 * 1024 + 1)),
    ).rejects.toMatchObject({ code: "pdf_input_limit" });
  });

  it("handles probePdfEncryption child errors, malformed responses, and timeouts safely", async () => {
    const throwing = {
      load: () => ({
        getEntrypoint: () => ({
          probe: async () => {
            throw new Error("private-probe-error");
          },
        }),
      }),
    } as unknown as WorkerLoader;
    await expect(probePdfEncryption(throwing, bytes(encryptedPdf))).rejects.toMatchObject({
      code: "pdf_resource_limit_or_unavailable",
    });

    const malformed = {
      load: () => ({
        getEntrypoint: () => ({
          probe: async () => ({ status: "unexpected_status" }),
        }),
      }),
    } as unknown as WorkerLoader;
    await expect(probePdfEncryption(malformed, bytes(encryptedPdf))).rejects.toMatchObject({
      code: "invalid_parser_response",
    });

    vi.useFakeTimers();
    try {
      const stalled = {
        load: () => ({ getEntrypoint: () => ({ probe: () => new Promise(() => undefined) }) }),
      } as unknown as WorkerLoader;
      const rejected = expect(
        probePdfEncryption(stalled, bytes(encryptedPdf)),
      ).rejects.toMatchObject({ code: "pdf_resource_limit_or_unavailable" });
      await vi.advanceTimersByTimeAsync(5001);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it("decrypts a compressed AES256 PDF in a fresh actual workerd child with no capabilities", async () => {
    const load = vi.fn((code: WorkerLoaderWorkerCode) => env.PDF_LOADER!.load(code));
    const loader = { load, get: vi.fn() } as WorkerLoader;
    const result = await unlockPdf(loader, bytes(encryptedPdf), [
      "wrong-synthetic-password",
      password,
    ]);
    expect(result).toMatchObject({ pages: 1 });
    expect(result.bytes.length).toBeGreaterThan(100);
    expect(new TextDecoder().decode(result.bytes)).toContain("%PDF-");
    expect(new TextDecoder().decode(result.bytes)).not.toContain("/Encrypt");
    expect(load).toHaveBeenCalledTimes(2);
    for (const [code] of load.mock.calls)
      expect(code).toMatchObject({
        env: {},
        globalOutbound: null,
        limits: { cpuMs: 2000, subRequests: 0 },
        mainModule: "parser.js",
      });
  });
  it("requires cryptographic authentication, not successful PDF.load alone", async () => {
    await expect(
      unlockPdf(env.PDF_LOADER!, bytes(encryptedPdf), ["wrong-synthetic-password"]),
    ).rejects.toMatchObject({ code: "password_rejected" });
  });
  it("enforces the parsed page/object bound on compressed input", async () => {
    await expect(
      unlockPdf(env.PDF_LOADER!, bytes(overPageLimitPdf), [password]),
    ).rejects.toMatchObject({ code: "pdf_structure_limit" });
  });
  it("handles malformed compressed PDF without exposing parser details", async () => {
    const malformed = new TextEncoder().encode(
      "%PDF-1.7\n1 0 obj << /Type /XRef /Filter /FlatDecode /Length 7 /W [1 2 1] /Size 99999 >> stream\ninvalid\nendstream\nendobj\nstartxref\n9\n%%EOF",
    );
    await expect(unlockPdf(env.PDF_LOADER!, malformed, [password])).rejects.toMatchObject({
      code: "invalid_pdf",
    });
  });
  it("bounds bytes returned by a failed child and reduces resource exceptions to a fixed result", async () => {
    const oversized = {
      load: () => ({
        getEntrypoint: () => ({
          decrypt: async () => ({
            status: "complete",
            pages: 1,
            objects: 4,
            bytes: new Uint8Array(10 * 1024 * 1024 + 1),
          }),
        }),
      }),
    } as unknown as WorkerLoader;
    await expect(unlockPdf(oversized, bytes(encryptedPdf), [password])).rejects.toMatchObject({
      code: "invalid_parser_response",
    });
    const unavailable = {
      load: () => ({
        getEntrypoint: () => ({
          decrypt: async () => {
            throw new Error("private-parser-exception");
          },
        }),
      }),
    } as unknown as WorkerLoader;
    await expect(unlockPdf(unavailable, bytes(encryptedPdf), [password])).rejects.toMatchObject({
      code: "pdf_resource_limit_or_unavailable",
    });
  });
  it("returns a fixed failure when a child never answers before the parent deadline", async () => {
    vi.useFakeTimers();
    try {
      const stalled = {
        load: () => ({ getEntrypoint: () => ({ decrypt: () => new Promise(() => undefined) }) }),
      } as unknown as WorkerLoader;
      const rejected = expect(
        unlockPdf(stalled, bytes(encryptedPdf), [password]),
      ).rejects.toMatchObject({ code: "pdf_resource_limit_or_unavailable" });
      await vi.advanceTimersByTimeAsync(5001);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });
});
