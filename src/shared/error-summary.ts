// Safe diagnostic metadata for internal server-side error logs (Workers Logs / Workers
// Issues). Extracts structured error class, code, HTTP status, and sanitized stack frames
// while stripping untrusted error messages, SQL parameters, addresses, URLs/tokens, and
// passwords (#816).

export interface SafeErrorSummary {
  errorName: string;
  errorCode?: string;
  httpStatus?: number;
  stack?: string[];
}

const SAFE_NAME = /^[A-Za-z0-9_$.:-]{1,64}$/;
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
// Only start-anchored SQLite / D1 platform error prefixes (uppercase letters and
// underscores only) are scraped from error.message so echoed mail content can never match.
const SQLITE_CODE = /^(?:D1_[A-Z_]{2,48}:\s*)?(SQLITE_[A-Z_]{2,48})(?::|\s|$)/;
const D1_CODE = /^(D1_[A-Z_]{2,48})(?::|\s|$)/;
const FRAME_INDENT = /^(?: {2,}|\t+)at /;
const SAFE_FN = /^(?:new )?[A-Za-z0-9_$#.<>]{1,64}(?: \[as [A-Za-z0-9_$#.<>]{1,64}\])?$/;
const LOCATION_LINE_COL = /^(.+):(\d+):(\d+)$/;
const LOCATION_LINE_ONLY = /^(.+):(\d+)$/;
const SAFE_PATH = /^[A-Za-z0-9_./<>-]{1,120}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9_.-]{1,64}$/;
const ERROR_SUMMARY_LIMITS = {
  /** A longer line of a stack is left out. Choice: a frame is a name and a place in a file. */
  lineCharacters: 512,
  /** Choice: the frames next to the error say where it was; the rest is the caller's. */
  frames: 6,
  /** Causes looked at for a name or a code. Choice: fumi wraps an error once or twice. */
  causes: 3,
} as const;

function safeToken(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

function safeName(error: unknown): string {
  if (error === null) return "null";
  if (typeof error !== "object") return typeof error;
  const record = error as { name?: unknown; constructor?: { name?: unknown } };
  const ownName = safeToken(record.name, SAFE_NAME);
  const ctorName = safeToken(record.constructor?.name, SAFE_NAME);
  // Error subclasses that do not override `this.name` inherit `Error.prototype.name === "Error"`.
  if (ownName && ownName !== "Error") return ownName;
  if (ctorName && ctorName !== "Object") return ctorName;
  return ownName ?? (error instanceof Error ? "Error" : "Object");
}

function extractCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as { code?: unknown; message?: unknown };
  const direct = safeToken(record.code, SAFE_CODE);
  if (direct) return direct;
  if (typeof record.code === "number" && Number.isSafeInteger(record.code)) {
    return String(record.code);
  }
  if (typeof record.message === "string") {
    const sqlite = SQLITE_CODE.exec(record.message);
    if (sqlite?.[1]) return sqlite[1];
    const d1 = D1_CODE.exec(record.message);
    if (d1?.[1]) return d1[1];
  }
  return undefined;
}

function extractHttpStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as { status?: unknown; statusCode?: unknown };
  for (const candidate of [record.status, record.statusCode]) {
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 100 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return undefined;
}

function sanitizeLocation(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "<anonymous>" || trimmed === "native") return trimmed;
  const match = LOCATION_LINE_COL.exec(trimmed) ?? LOCATION_LINE_ONLY.exec(trimmed);
  if (!match) return null;
  let path = match[1] ?? "";
  const line = match[2];
  const col = match[3];
  path = path.split(/[?#]/, 1)[0] ?? "";
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(path)) {
    const slash = path.indexOf("/", path.indexOf("://") + 3);
    path = slash === -1 ? "" : path.slice(slash + 1);
  }
  path = path.replaceAll("\\", "/").replace(/^[A-Za-z]:\//, "");
  const segments = path.split("/").filter(Boolean);
  const compact = segments.length > 3 ? segments.slice(-3).join("/") : segments.join("/");
  if (!compact || compact.includes("@") || !SAFE_PATH.test(compact)) {
    return `<frame>:${line}${col ? `:${col}` : ""}`;
  }
  return `${compact}:${line}${col ? `:${col}` : ""}`;
}

function parseFrameLine(rawLine: string): string | null {
  if (rawLine.length > ERROR_SUMMARY_LIMITS.lineCharacters) return null;
  const line = rawLine.trimEnd();
  const indent = FRAME_INDENT.exec(line);
  if (!indent) return null;
  let rest = line.slice(indent[0].length);
  let isAsync = false;
  if (rest.startsWith("async ")) {
    isAsync = true;
    rest = rest.slice(6);
  }
  let fn: string | undefined;
  let rawLocation: string;
  if (rest.endsWith(")")) {
    const open = rest.lastIndexOf(" (");
    if (open <= 0) return null;
    const candidateFn = rest.slice(0, open);
    if (!SAFE_FN.test(candidateFn)) return null;
    fn = candidateFn;
    rawLocation = rest.slice(open + 2, -1);
  } else {
    rawLocation = rest;
  }
  const location = sanitizeLocation(rawLocation);
  if (!location) return null;
  const prefix = isAsync ? "at async " : "at ";
  return fn ? `${prefix}${fn} (${location})` : `${prefix}${location}`;
}

function stripMessagePrefix(error: Error, stack: string): string[] {
  const header = error.message ? `${error.name}: ${error.message}` : error.name;
  if (stack === header) return [];
  if (stack.startsWith(`${header}\n`)) return stack.slice(header.length + 1).split(/\r?\n/);
  if (stack.startsWith(`${header}\r\n`)) return stack.slice(header.length + 2).split(/\r?\n/);
  // Fallback when stack was customized: skip at least the number of lines in `error.message`.
  const lines = stack.split(/\r?\n/);
  const skip = Math.max(1, error.message ? error.message.split(/\r?\n/).length : 1);
  return lines.slice(skip);
}

function sanitizeStack(error: Error): string[] | undefined {
  if (typeof error.stack !== "string") return undefined;
  const lines = stripMessagePrefix(error, error.stack);
  const frames: string[] = [];
  for (const line of lines) {
    const frame = parseFrameLine(line);
    if (frame) {
      frames.push(frame);
      if (frames.length >= ERROR_SUMMARY_LIMITS.frames) break;
    }
  }
  return frames.length > 0 ? frames : undefined;
}

/**
 * Extracts non-sensitive diagnostic metadata from an unknown thrown value.
 * Never includes free-form `error.message` text, SQL parameters, URLs/query strings,
 * mail addresses, body snippets, passwords, or tokens.
 */
export function safeErrorSummary(error: unknown): SafeErrorSummary {
  const summary: SafeErrorSummary = { errorName: safeName(error) };
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth <= ERROR_SUMMARY_LIMITS.causes && current !== undefined; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (summary.errorCode === undefined) {
      const code = extractCode(current);
      if (code !== undefined) summary.errorCode = code;
    }
    if (summary.httpStatus === undefined) {
      const status = extractHttpStatus(current);
      if (status !== undefined) summary.httpStatus = status;
    }
    if (current === null || typeof current !== "object" || !("cause" in current)) break;
    current = (current as { cause?: unknown }).cause;
  }
  if (error instanceof Error) {
    const stack = sanitizeStack(error);
    if (stack) summary.stack = stack;
  }
  return summary;
}

/**
 * Safe structured context for a mail/import rawKey: keeps only the top-level prefix
 * (e.g. `ingest`, `import`, `sms`) and, for `ingest/` keys, the ingest ID segment.
 */
export function safeRawKeyContext(rawKey: string): { rawKeyPrefix?: string; ingestId?: string } {
  const parts = rawKey.split("/");
  const prefix = safeToken(parts[0], SAFE_SEGMENT);
  if (!prefix) return {};
  if (prefix === "ingest") {
    const ingestId = safeToken(parts[2], SAFE_SEGMENT);
    return ingestId ? { rawKeyPrefix: prefix, ingestId } : { rawKeyPrefix: prefix };
  }
  return { rawKeyPrefix: prefix };
}

/** Formats a fixed diagnostic error string for Workflows / Workers Issues without message text. */
export function formatSafeError(prefix: string, summary: SafeErrorSummary): string {
  const parts = [summary.errorName];
  if (summary.errorCode) parts[0] = `${summary.errorName}: ${summary.errorCode}`;
  if (summary.httpStatus !== undefined) parts.push(`HTTP ${summary.httpStatus}`);
  return `${prefix} (${parts.join(", ")})`;
}

/** The error log of one failed stage of the Worker's event handlers. */
export function logStageError(
  event: string,
  status: "deferred" | "failed" | "not_accepted",
  error: unknown,
  extra?: Record<string, string | number>,
): void {
  console.error(
    JSON.stringify({
      event,
      status,
      ...(extra ?? {}),
      ...safeErrorSummary(error),
    }),
  );
}
