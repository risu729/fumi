// Canonical attachment and link-download MIME resolution and non-document exclusion
// rules shared by attachment conversion (`src/extraction/attachment-conversion.ts`), lexical search
// (`src/search/content-search.ts`), and link downloads (`src/processing/mail-link-downloads.ts`).

/** Declared MIME types that carry no content type signal: filename extension decides. */
const GENERIC_TYPE_LIST = [
  "",
  "application/octet-stream",
  "binary/octet-stream",
  "application/binary",
  "application/download",
  "application/force-download",
  "application/x-download",
  "application/unknown",
] as const;

export const GENERIC_MIMES: ReadonlySet<string> = new Set(GENERIC_TYPE_LIST);

/** Non-standard or legacy MIME aliases normalized to canonical IANA types. */
const MIME_ALIASES: Readonly<Record<string, string>> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "application/x-pdf": "application/pdf",
  "application/x-zip-compressed": "application/zip",
  "application/x-zip": "application/zip",
  "text/x-markdown": "text/markdown",
  "text/md": "text/markdown",
};

/** Extension fallback table applied when the declared type is missing or generic. */
const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  zip: "application/zip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  xls: "application/vnd.ms-excel",
  xlsm: "application/vnd.ms-excel.sheet.macroenabled.12",
  xlsb: "application/vnd.ms-excel.sheet.binary.macroenabled.12",
  csv: "text/csv",
  htm: "text/html",
  html: "text/html",
  eml: "message/rfc822",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
};

/**
 * Known legacy Office MIME types senders emit for modern OOXML files
 * (for example, `.docx` declared as `application/msword`).
 */
const LEGACY_OFFICE_OVERRIDES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "application/msword": {
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  "application/vnd.ms-excel": {
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xlsm: "application/vnd.ms-excel.sheet.macroenabled.12",
    xlsb: "application/vnd.ms-excel.sheet.binary.macroenabled.12",
  },
  "application/vnd.ms-powerpoint": {
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
};

/**
 * Transport and signature parts that are never user documents and must not enter
 * `attachment_conversions` (S/MIME signatures are handled by `checkMailSmime`, ADR 0024;
 * TLS-RPT reports are automated transport telemetry).
 */
const NON_DOCUMENT_TYPE_LIST = [
  "application/pkcs7-signature",
  "application/x-pkcs7-signature",
  "application/tlsrpt+gzip",
] as const;

export const NON_DOCUMENT_MIMES: ReadonlySet<string> = new Set(NON_DOCUMENT_TYPE_LIST);

/** Plain-text formats indexed natively as UTF-8 in `src/search/content-search.ts`. */
const NATIVE_TEXT_TYPE_LIST = ["text/plain", "text/markdown"] as const;

export const NATIVE_TEXT_MIMES: ReadonlySet<string> = new Set(NATIVE_TEXT_TYPE_LIST);

/** ASCII whitespace characters trimmed identically in JS and SQLite `TRIM(..., ...)`. */
const ASCII_WS_EDGE = /^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g;
const SQL_ASCII_WS = "' ' || char(9) || char(10) || char(11) || char(12) || char(13)";

function trimAscii(value: string): string {
  return value.replace(ASCII_WS_EDGE, "");
}

/** Lowercased filename extension without the dot, or empty string when none exists. */
function extensionOf(filename: string | null | undefined): string {
  if (!filename) return "";
  const trimmed = trimAscii(filename);
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/**
 * Resolves the canonical effective MIME type for an email attachment or downloaded file:
 * 1. Strips MIME parameters (`; charset=...`), trims ASCII whitespace, and lowercases.
 * 2. Normalizes known aliases (`image/jpg`, `application/x-pdf`, `text/x-markdown`, ...).
 * 3. Repairs legacy Office MIME mismatches when the filename names an OOXML extension.
 * 4. Resolves missing/generic declared types (`application/octet-stream`, ...) from the
 *    filename extension, falling back to `application/octet-stream`.
 */
export function resolveAttachmentMime(
  declared: string | null | undefined,
  filename: string | null | undefined,
): string {
  const base = trimAscii((declared ?? "").split(";", 1)[0]!).toLowerCase();
  const normalized = Object.hasOwn(MIME_ALIASES, base) ? MIME_ALIASES[base]! : base;
  const ext = extensionOf(filename);
  if (Object.hasOwn(LEGACY_OFFICE_OVERRIDES, normalized)) {
    const overrides = LEGACY_OFFICE_OVERRIDES[normalized]!;
    if (ext && Object.hasOwn(overrides, ext)) return overrides[ext]!;
  }
  if (!GENERIC_MIMES.has(normalized)) return normalized;
  return ext && Object.hasOwn(EXTENSION_TYPES, ext)
    ? EXTENSION_TYPES[ext]!
    : "application/octet-stream";
}

/** Whether `mime` (already resolved via `resolveAttachmentMime`) is natively UTF-8 indexed. */
export function isNativeSearchTextMime(mime: string): boolean {
  return NATIVE_TEXT_MIMES.has(mime);
}

/** Whether `mime` (already resolved) is a non-document transport/signature part. */
export function isNonDocumentMime(mime: string): boolean {
  return NON_DOCUMENT_MIMES.has(mime);
}

/**
 * Whether `mime` (already resolved) must be excluded from `attachment_conversions`
 * discovery (natively indexed plain text/Markdown or non-document transport parts).
 */
export function isExcludedConversionMime(mime: string): boolean {
  return NON_DOCUMENT_MIMES.has(mime) || NATIVE_TEXT_MIMES.has(mime);
}

const SQL_LITERAL = (value: string) => `'${value.replaceAll("'", "''")}'`;
const EXCLUDED_RAW_MIMES: readonly string[] = [
  ...NON_DOCUMENT_TYPE_LIST,
  ...NATIVE_TEXT_TYPE_LIST,
  ...Object.entries(MIME_ALIASES)
    .filter(([, target]) => isExcludedConversionMime(target))
    .map(([alias]) => alias),
];
const EXCLUDED_EXTENSIONS: readonly string[] = Object.entries(EXTENSION_TYPES)
  .filter(([, target]) => isExcludedConversionMime(target))
  .map(([ext]) => ext);

/**
 * SQL predicate matching `isExcludedConversionMime(resolveAttachmentMime(mimeExpr, filenameExpr))`
 * derived from the same canonical tables, so `discover()` and `discoverDownloads()` never
 * waste bounded query slots on excluded parts. Bound values: none.
 *
 * `mimeExpr` and `filenameExpr` must be trusted SQL column/expression literals, never
 * untrusted input.
 */
export function excludedConversionSql(mimeExpr: string, filenameExpr: string): string {
  const mime = `TRIM(LOWER(CASE WHEN instr(COALESCE(${mimeExpr},''),';')>0 THEN substr(COALESCE(${mimeExpr},''),1,instr(COALESCE(${mimeExpr},''),';')-1) ELSE COALESCE(${mimeExpr},'') END),${SQL_ASCII_WS})`;
  const name = `TRIM(LOWER(COALESCE(${filenameExpr},'')),${SQL_ASCII_WS})`;
  const excludedIn = EXCLUDED_RAW_MIMES.map(SQL_LITERAL).join(",");
  const genericIn = GENERIC_TYPE_LIST.map(SQL_LITERAL).join(",");
  // Matches `extensionOf()` requiring a non-separator character before `.ext` (and not `/.ext` or `\.ext`).
  const excludedExt = EXCLUDED_EXTENSIONS.map(
    (ext) =>
      `(${name} LIKE '%.${ext}' AND length(${name})>${ext.length + 1} AND substr(${name},length(${name})-${ext.length + 1},1) NOT IN ('/','\\'))`,
  ).join(" OR ");
  const genericClause = excludedExt ? ` OR (${mime} IN (${genericIn}) AND (${excludedExt}))` : "";
  return `(${mime} IN (${excludedIn})${genericClause})`;
}
