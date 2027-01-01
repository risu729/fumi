import { WorkerEntrypoint } from "cloudflare:workers";
import { PDF } from "@libpdf/core";

/** Build-time bundled trusted code. Never import this module into the archive isolate. */
/** CONVERSION_LIMITS.pdfBytes, kept here so the child bundle imports nothing else. */
const PDF_BYTES = 10 * 1024 * 1024;
const ENCRYPT_MENTION = /\/(?:\xef\xbb\xbf)?Encrypt\b/;

/**
 * Fallback inside the isolated child Worker when `PDF.load` without credentials throws
 * (e.g. PDF 1.5+ files whose `/Root` or `/Pages` live inside an encrypted `/ObjStm`).
 */
function mentionsEncryptEntry(bytes: Uint8Array): boolean {
  const unescaped = new TextDecoder("latin1")
    .decode(bytes)
    .replace(/#([a-f0-9]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  return ENCRYPT_MENTION.test(unescaped);
}

async function saveVerifiedUnencrypted(pdf: PDF) {
  const objects = pdf.context.registry.nextObjectNumber;
  const pages = pdf.getPageCount();
  if (
    !Number.isSafeInteger(objects) ||
    objects > 2000 ||
    !Number.isSafeInteger(pages) ||
    pages < 1 ||
    pages > 100
  )
    return { status: "blocked" as const, code: "pdf_structure_limit" };
  pdf.removeProtection({ ignorePermissions: true });
  const clear = await pdf.save({ compressStreams: false, useXRefStream: false });
  if (clear.length > PDF_BYTES) return { status: "blocked" as const, code: "pdf_output_limit" };
  const verified = await PDF.load(clear, { lenient: false });
  if (
    verified.isEncrypted ||
    verified.getSecurity().isEncrypted ||
    verified.getPageCount() !== pages ||
    verified.context.registry.nextObjectNumber > 2000
  )
    return { status: "blocked" as const, code: "pdf_verification_failed" };
  return { status: "complete" as const, bytes: clear, pages, objects };
}

export class PdfParser extends WorkerEntrypoint {
  async probe(bytes: Uint8Array) {
    if (bytes.length > PDF_BYTES) return { status: "blocked", code: "pdf_input_limit" };
    try {
      const pdf = await PDF.load(bytes, { lenient: false });
      const security = pdf.getSecurity();
      const encrypted = pdf.isEncrypted || security.isEncrypted;
      if (!encrypted) return { status: "unencrypted" };
      // Owner-password-only PDF (empty user password already authenticated by LibPDF):
      // unprotect in-place so Stage 1 AI.toMarkdown() can read it without a user password.
      if (security.authenticatedAs) {
        const cleared = await saveVerifiedUnencrypted(pdf);
        if (cleared.status === "complete")
          return {
            status: "unlocked_empty_password",
            bytes: cleared.bytes,
            pages: cleared.pages,
            objects: cleared.objects,
          };
        return { status: "unencrypted" };
      }
      return { status: "encrypted" };
    } catch {
      // Encrypted PDF 1.5+ files whose /Root or /Pages live in an encrypted /ObjStm throw
      // during unauthenticated PDF.load; route them to password unlock rather than invalid_pdf.
      return mentionsEncryptEntry(bytes)
        ? { status: "encrypted" }
        : { status: "blocked", code: "invalid_pdf" };
    }
  }

  async decrypt(bytes: Uint8Array, password: string) {
    if (bytes.length > PDF_BYTES || !password || password.length > 128)
      return { status: "blocked", code: "pdf_input_limit" };
    try {
      const pdf = await PDF.load(bytes, { credentials: password, lenient: false });
      const security = pdf.getSecurity();
      if (!pdf.isEncrypted && !security.isEncrypted) return { status: "not_encrypted" };
      if (!security.authenticatedAs) return { status: "blocked", code: "password_rejected" };
      return await saveVerifiedUnencrypted(pdf);
    } catch {
      return { status: "blocked", code: "invalid_pdf" };
    }
  }
}
export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
