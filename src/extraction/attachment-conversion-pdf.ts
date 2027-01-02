import code from "../../.cloudflare/attachment-parser.js?raw";
import { PDF_LIMITS } from "./attachment-conversion-limits.ts";
import { ConversionBlocked } from "./attachment-conversion-io.ts";
import { record } from "./attachment-conversion-backends.ts";

function loadParser(loader: WorkerLoader) {
  return loader
    .load({
      compatibilityDate: "2026-11-07",
      mainModule: "parser.js",
      modules: { "parser.js": code },
      env: {},
      globalOutbound: null,
      limits: { cpuMs: PDF_LIMITS.cpuMs, subRequests: 0 },
    })
    .getEntrypoint("PdfParser") as unknown as {
    probe(bytes: Uint8Array): Promise<unknown>;
    decrypt(bytes: Uint8Array, password: string): Promise<unknown>;
  };
}

function validateClearedPdf(response: Record<string, unknown>) {
  if (
    !(response["bytes"] instanceof Uint8Array) ||
    response["bytes"].length > PDF_LIMITS.bytes ||
    !Number.isSafeInteger(response["pages"]) ||
    (response["pages"] as number) > PDF_LIMITS.pages ||
    (response["pages"] as number) < 1 ||
    !Number.isSafeInteger(response["objects"]) ||
    (response["objects"] as number) > PDF_LIMITS.objects
  )
    throw new ConversionBlocked("invalid_parser_response");
  return {
    bytes: response["bytes"],
    pages: response["pages"] as number,
    objects: response["objects"] as number,
  };
}

export type PdfProbeResult =
  | { status: "encrypted" }
  | { status: "unencrypted" }
  | { status: "invalid_pdf" }
  | { status: "unlocked_empty_password"; bytes: Uint8Array; pages: number; objects: number };

/**
 * Check in a fresh isolated child Worker whether `bytes` is an encrypted PDF (#813).
 * Replaces the custom parent-Worker `/Encrypt` pre-parser so no untrusted PDF bytes are
 * parsed inside the archive isolate. For owner-password-only PDFs (empty user password),
 * returns an unprotected PDF copy directly without spending a password-lookup round.
 */
export async function probePdfEncryption(
  loader: WorkerLoader,
  bytes: Uint8Array,
): Promise<PdfProbeResult> {
  if (bytes.length > PDF_LIMITS.bytes) throw new ConversionBlocked("pdf_input_limit");
  const parser = loadParser(loader);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let value: unknown;
  try {
    value = await Promise.race([
      parser.probe(bytes),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("parser_unavailable")), PDF_LIMITS.callMs);
      }),
    ]);
  } catch {
    throw new ConversionBlocked("pdf_resource_limit_or_unavailable");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const response = record(value);
  if (response["status"] === "encrypted") return { status: "encrypted" };
  if (response["status"] === "unencrypted") return { status: "unencrypted" };
  if (response["status"] === "unlocked_empty_password") {
    return { status: "unlocked_empty_password", ...validateClearedPdf(response) };
  }
  if (response["status"] === "blocked") {
    if (response["code"] === "invalid_pdf") return { status: "invalid_pdf" };
    if (response["code"] === "pdf_input_limit") throw new ConversionBlocked("pdf_input_limit");
  }
  throw new ConversionBlocked("invalid_parser_response");
}

export async function unlockPdf(
  loader: WorkerLoader,
  bytes: Uint8Array,
  passwords: readonly string[],
) {
  if (bytes.length > PDF_LIMITS.bytes) throw new ConversionBlocked("pdf_input_limit");
  if (!passwords.length) throw new ConversionBlocked("password_required");
  const deadline = Date.now() + PDF_LIMITS.unlockMs;
  for (const password of passwords) {
    const remaining = Math.min(PDF_LIMITS.callMs, deadline - Date.now());
    if (remaining <= 0) throw new ConversionBlocked("pdf_resource_limit_or_unavailable");
    const parser = loadParser(loader);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let value: unknown;
    try {
      // oxlint-disable-next-line no-await-in-loop -- A fresh isolated parser per candidate, one shared deadline.
      value = await Promise.race([
        parser.decrypt(bytes, password),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("parser_unavailable")), remaining);
        }),
      ]);
    } catch {
      throw new ConversionBlocked("pdf_resource_limit_or_unavailable");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const response = record(value);
    if (response["status"] === "blocked") {
      if (response["code"] === "password_rejected") continue;
      const known = [
        "pdf_input_limit",
        "pdf_output_limit",
        "pdf_structure_limit",
        "pdf_verification_failed",
        "invalid_pdf",
      ];
      throw new ConversionBlocked(
        known.includes(String(response["code"]))
          ? String(response["code"])
          : "invalid_parser_response",
      );
    }
    if (response["status"] !== "complete") throw new ConversionBlocked("invalid_parser_response");
    return validateClearedPdf(response);
  }
  throw new ConversionBlocked("password_rejected");
}
