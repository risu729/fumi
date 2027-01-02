import * as v from "valibot";
import { CONVERSION_LIMITS, PDF_TEXT_LIMITS } from "./attachment-conversion-limits.ts";
import {
  conversionText,
  ConversionBlocked,
  digest,
  saveConversionObject,
  redactCandidates,
} from "./attachment-conversion-io.ts";
import { unlockZip } from "./attachment-conversion-zip.ts";
import zipPackage from "@zip.js/zip.js/package.json" with { type: "json" };

/** Actual Workers AI / AI Search instance binding methods, deliberately no configuration mutations. */
export interface ManagedDocuments {
  toMarkdown(
    file: { name: string; blob: Blob },
    options: ConversionRequestOptions,
  ): Promise<unknown>;
}
export interface ManagedOcr {
  info(): Promise<unknown>;
  items: {
    upload(name: string, content: Blob): Promise<unknown>;
    get(id: string): {
      info(): Promise<unknown>;
      chunks(options: { limit: number; offset: number }): Promise<unknown>;
    };
  };
}
export interface ConversionBindings {
  AI?: ManagedDocuments;
  ATTACHMENT_OCR?: ManagedOcr;
}
const documentFormats: Readonly<Record<string, string>> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-excel.sheet.macroenabled.12": "xlsm",
  "application/vnd.ms-excel.sheet.binary.macroenabled.12": "xlsb",
  "text/csv": "csv",
  "text/html": "html",
};
const ocrFormats: Readonly<Record<string, string>> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};
// The MIME type is untrusted attachment metadata. Own entries only, so a value
// such as `constructor` cannot resolve to an inherited Object.prototype member.
export function documentFormat(mime: string): string | undefined {
  return Object.hasOwn(documentFormats, mime) ? documentFormats[mime] : undefined;
}
export function ocrFormat(mime: string): string | undefined {
  return Object.hasOwn(ocrFormats, mime) ? ocrFormats[mime] : undefined;
}
export const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ConversionBlocked("invalid_provider_response");
  return value as Record<string, unknown>;
};
export function itemKey(sha: string, mime: string) {
  return `fumi-${sha}.${ocrFormat(mime)}`;
}
/** A provider's answer in the schema's shape, or a refusal with the code. */
function answer<Answer>(
  schema: v.GenericSchema<unknown, Answer>,
  value: unknown,
  code = "invalid_provider_response",
): Answer {
  const parsed = v.safeParse(schema, value);
  if (!parsed.success) throw new ConversionBlocked(code);
  return parsed.output;
}
export function remoteId(value: unknown, expectedKey: string) {
  const item = v.object({
    id: v.pipe(v.string(), v.regex(/^[\w-]{1,128}$/)),
    key: v.literal(expectedKey),
  });
  return answer(item, value).id;
}
const ocrSettings = v.object({
  indexing_options: v.object({ use_ocr: v.optional(v.unknown()) }),
});
export async function verifyOcr(binding: ManagedOcr) {
  if (answer(ocrSettings, await binding.info()).indexing_options.use_ocr !== true)
    throw new ConversionBlocked("ocr_not_enabled");
}
export type PdfOcrFallbackReason =
  | "empty_or_minimal_text"
  | "garbled_text"
  | "low_text_density"
  | "toMarkdown_failed"
  | "documents_disabled";

/**
 * Lightweight quality heuristic on `AI.toMarkdown()` PDF output (#813).
 * Returns a fallback reason when the output indicates a scanned image-only PDF,
 * garbled font / broken ToUnicode CMap, or mostly-image hybrid PDF; returns `null`
 * when the synchronous text extraction is usable as-is without AI Search OCR.
 *
 * Intentionally avoids secondary PDF parsing passes in the Worker.
 */
const ALNUM_CHAR = /[\p{L}\p{N}]/u;

export function assessPdfMarkdownQuality(
  text: string,
  sourceBytes: number,
): "empty_or_minimal_text" | "garbled_text" | "low_text_density" | null {
  // Skip scanning unbounded provider strings; conversionText() enforces output_limit next.
  if (text.length > CONVERSION_LIMITS.outputCharacters) return null;
  const compact = text.replace(/\s+/gu, "");
  let total = 0;
  let garbled = 0;
  let alnum = 0;
  for (const char of compact) {
    total++;
    const code = char.codePointAt(0)!;
    if (
      code === 0xfffd ||
      (code >= 0xe000 && code <= 0xf8ff) ||
      (code >= 0xf0000 && code <= 0x10ffff) ||
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      garbled++;
    } else if (ALNUM_CHAR.test(char)) {
      alnum++;
    }
  }
  if (total < PDF_TEXT_LIMITS.leastCharacters) return "empty_or_minimal_text";
  if (
    garbled / total >= PDF_TEXT_LIMITS.garbledShare ||
    alnum / total < PDF_TEXT_LIMITS.leastLetterShare
  )
    return "garbled_text";
  // A large PDF yielding very little text suggests a hybrid PDF (tiny digital header/footer + scanned pages).
  if (
    sourceBytes >= PDF_TEXT_LIMITS.sparseFromBytes &&
    total < PDF_TEXT_LIMITS.sparseCharacters &&
    total / (sourceBytes / 1024) < PDF_TEXT_LIMITS.sparsePerKib
  )
    return "low_text_density";
  return null;
}

/** What `toMarkdown()` answers for a file that it could convert. */
const markdown = (name: string) =>
  v.object({
    name: v.literal(name),
    format: v.picklist(["text", "markdown"]),
    data: v.string(),
  });

/**
 * Run synchronous Workers AI `toMarkdown()` on a PDF without embedded image conversion,
 * returning the raw extracted string and format so the caller can assess quality and
 * redact any unlocked password candidates before storing.
 */
export async function extractPdfMarkdown(
  binding: ManagedDocuments,
  bytes: Uint8Array,
  sha: string,
): Promise<{ text: string; format: string }> {
  const name = `fumi-${sha}.pdf`;
  const result = answer(
    markdown(name),
    await binding.toMarkdown(
      { name, blob: new Blob([bytes], { type: "application/pdf" }) },
      {
        conversionOptions: {
          output: { format: "text" },
          pdf: { metadata: false, images: { convert: false } },
        },
      },
    ),
    "document_conversion_failed",
  );
  return { text: result.data, format: result.format };
}

export async function convertDocument(
  binding: ManagedDocuments,
  bytes: Uint8Array,
  mime: string,
  sha: string,
) {
  const name = `fumi-${sha}.${documentFormat(mime)}`;
  const result = answer(
    markdown(name),
    await binding.toMarkdown(
      { name, blob: new Blob([bytes], { type: mime }) },
      {
        conversionOptions: {
          output: { format: "text" },
          pdf: { metadata: false, images: { convert: false } },
          docx: { images: { convert: false } },
          html: { images: { convert: false } },
        },
      },
    ),
    "document_conversion_failed",
  );
  return {
    bytes: conversionText(result.data),
    representation: "managed_document_text",
    provenance: {
      service: "workers-ai-toMarkdown",
      format: result.format,
      embedded_images: false,
    },
  };
}
const ocrItem = v.object({
  id: v.optional(v.unknown()),
  key: v.optional(v.unknown()),
  status: v.optional(v.unknown()),
  chunks_count: v.optional(v.unknown()),
});
const byteOffset = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const ocrChunk = v.pipe(
  v.object({
    id: v.pipe(v.string(), v.maxLength(128)),
    text: v.pipe(v.string(), v.maxLength(CONVERSION_LIMITS.outputCharacters)),
    start_byte: byteOffset,
    end_byte: byteOffset,
  }),
  v.check((chunk) => chunk.end_byte >= chunk.start_byte),
);
/** All the chunks of an item in one page. */
const ocrPage = (count: number) =>
  v.object({
    result: v.pipe(v.array(v.unknown()), v.length(count)),
    result_info: v.object({
      offset: v.literal(0),
      count: v.literal(count),
      total: v.literal(count),
    }),
  });
const chunksCount = v.pipe(
  v.number(),
  v.safeInteger(),
  v.minValue(0),
  v.maxValue(CONVERSION_LIMITS.ocrChunks),
);
export async function collectOcr(binding: ManagedOcr, id: string, key: string) {
  const item = binding.items.get(id);
  const info = answer(ocrItem, await item.info());
  if (info.id !== id || info.key !== key) throw new ConversionBlocked("provider_item_changed");
  if (info.status === "queued" || info.status === "running") return null;
  if (info.status !== "completed") throw new ConversionBlocked("ocr_failed");
  const count = answer(chunksCount, info.chunks_count, "output_limit");
  const page = await item.chunks({ limit: CONVERSION_LIMITS.ocrChunks, offset: 0 });
  const chunks = answer(ocrPage(count), page, "output_limit").result.map((chunk) =>
    answer(ocrChunk, chunk),
  );
  if (chunks.reduce((sum, c) => sum + c.text.length + 2, 0) > CONVERSION_LIMITS.outputCharacters)
    throw new ConversionBlocked("output_limit");
  return {
    bytes: conversionText(chunks.map((c) => c.text).join("\n\n")),
    representation: "managed_ocr_indexed_text",
    provenance: {
      service: "ai-search-ocr",
      item_id: id,
      item_key: key,
      chunks: chunks.map((c) => ({ id: c.id, start_byte: c.start_byte, end_byte: c.end_byte })),
      page_numbers_available: false,
    },
  };
}
/**
 * ZIP payloads remain local; generated filenames never become filesystem paths. `lookup` runs
 * only for an archive with an encrypted entry, and its candidates are redacted from all output.
 */
export async function convertZip(
  bucket: R2Bucket,
  bytes: Uint8Array,
  lookup: () => Promise<readonly string[]>,
) {
  let passwords: readonly string[] = [];
  const members = await unlockZip(bytes, async () => (passwords = await lookup()));
  const provenance = [];
  const text = [];
  for (const member of members) {
    // oxlint-disable-next-line no-await-in-loop -- Verify and persist one bounded member at a time.
    const object = await saveConversionObject(bucket, member.bytes, "zip-member");
    const textual = /\.(txt|md|csv)$/i.test(member.name);
    let status = "unsupported_member";
    if (textual) {
      try {
        text.push(
          conversionText(
            new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(member.bytes),
            passwords,
          ),
        );
        status = "indexed_text";
      } catch (error) {
        if (error instanceof ConversionBlocked && error.code !== "no_text") throw error;
        status = "unsupported_encoding_or_empty";
      }
    }
    const name = redactCandidates(member.name, passwords);
    provenance.push({
      index: member.index,
      filename: name,
      encrypted: member.encrypted,
      ...object,
      status,
    });
  }
  const decoded = text.map((memberBytes) => new TextDecoder().decode(memberBytes)).join("\n\n");
  return {
    bytes: decoded
      ? conversionText(decoded, passwords)
      : new TextEncoder().encode(JSON.stringify({ members: provenance, searchable_text: false })),
    representation: decoded ? "local_zip_text" : "local_zip_manifest",
    provenance: {
      service: `zip.js-${zipPackage.version}`,
      members: provenance,
      recursive: false,
      original_sha256: await digest(bytes),
    },
  };
}
