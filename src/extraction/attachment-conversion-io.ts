import { CONVERSION_LIMITS } from "./attachment-conversion-limits.ts";
import { BoundedReadError, cancelStream, readStreamBytes } from "../shared/bounded-io.ts";

export class ConversionBlocked extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}
export const digest = async (bytes: Uint8Array | ArrayBuffer) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");

export async function readVerified(
  bucket: R2Bucket,
  key: string,
  sha256: string,
  maximum: number,
  expectedSize?: number,
): Promise<Uint8Array> {
  const object = await bucket.get(key);
  if (!object) throw new ConversionBlocked("source_missing");
  if (object.size > maximum || (expectedSize !== undefined && object.size !== expectedSize)) {
    await cancelStream(object.body);
    throw new ConversionBlocked("source_size");
  }
  let bytes: Uint8Array;
  try {
    bytes = await readStreamBytes(object.body, {
      maxBytes: maximum,
      exactBytes: object.size,
      timeoutMs: CONVERSION_LIMITS.sourceReadMs,
    });
  } catch (error) {
    if (error instanceof BoundedReadError) {
      if (error.code === "timeout") throw new Error("Source unavailable", { cause: error });
      if (error.code === "too_large") throw new ConversionBlocked("source_size");
      if (error.code === "size_mismatch") throw new ConversionBlocked("source_changed");
    }
    throw error;
  }
  if ((await digest(bytes)) !== sha256) throw new ConversionBlocked("source_changed");
  return bytes;
}

export async function saveConversionObject(bucket: R2Bucket, bytes: Uint8Array, role: string) {
  const sha256 = await digest(bytes);
  const key = `derived/attachment-v1/${role}/${sha256}`;
  await bucket.put(key, bytes, {
    sha256,
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/octet-stream" },
  });
  const stored = await bucket.head(key);
  if (
    !stored ||
    stored.size !== bytes.length ||
    !stored.checksums.sha256 ||
    digestHex(stored.checksums.sha256) !== sha256
  )
    throw new ConversionBlocked("derivative_conflict");
  return { key, sha256, size: bytes.length };
}
function digestHex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
}

export function conversionText(text: unknown, passwords: readonly string[] = []): Uint8Array {
  if (typeof text !== "string" || text.length > CONVERSION_LIMITS.outputCharacters)
    throw new ConversionBlocked("output_limit");
  const result = redactCandidates(text, passwords);
  const bytes = new TextEncoder().encode(result);
  if (bytes.length > CONVERSION_LIMITS.outputBytes) throw new ConversionBlocked("output_limit");
  if (!result.trim()) throw new ConversionBlocked("no_text");
  return bytes;
}

/** A marker absent from every candidate cannot recreate a password at replacement boundaries. */
export function redactCandidates(text: string, passwords: readonly string[]) {
  const candidates = passwords.filter(Boolean).toSorted((a, b) => b.length - a.length);
  let marker = "█";
  let next = 0xe000;
  while (candidates.some((password) => password.includes(marker)))
    marker = String.fromCharCode(next++);
  let result = text;
  for (const password of candidates) result = result.split(password).join(marker);
  return result;
}
