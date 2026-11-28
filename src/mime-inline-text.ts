/**
 * Estimates, before parsing, how many encoded bytes of a message postal-mime would turn
 * into text or HTML body strings. postal-mime decodes such parts into several full-size
 * strings before any output bound can be checked, so a large body costs about five times
 * its size in memory (docs/mime-extraction.md#limits-and-coverage).
 *
 * The estimate never undercounts on its own terms: a part without a readable header
 * section, a multipart part without a boundary that occurs in its body, and a part with a
 * missing or unrecognized Content-Type, and a calendar part (which postal-mime decodes to
 * text even as an attachment) all count in full. Only parts that postal-mime keeps as
 * attachment bytes with the extractor's options (an `attachment` disposition, a
 * `message/rfc822` part, or any other recognized non-text type) count as zero.
 */

const latin1 = new TextDecoder("latin1");
const LF = 10;
const CR = 13;
const DASH = 45;
const mediaType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

function headerEnd(bytes: Uint8Array, start: number, end: number, budget: number) {
  const limit = Math.min(end, start + budget);
  for (let index = start; index < limit; index++) {
    if (bytes[index] !== LF) continue;
    // A header section ends with an empty line, with or without CR.
    if (bytes[index + 1] === LF) return { headers: index + 1, body: index + 2 };
    if (bytes[index + 1] === CR && bytes[index + 2] === LF)
      return { headers: index + 1, body: index + 3 };
  }
  // A part that starts with its empty line has no headers at all.
  if (bytes[start] === LF) return { headers: start, body: start + 1 };
  if (bytes[start] === CR && bytes[start + 1] === LF) return { headers: start, body: start + 2 };
  return null;
}

function header(text: string, name: string): string | null {
  const match = new RegExp(`^${name}[ \\t]*:([^\\n]*)`, "im").exec(text);
  return match?.[1] === undefined ? null : match[1].replaceAll("\r", "");
}

/** Line starts of `--boundary` delimiters in [start, end), and whether one closed it. */
function delimiters(bytes: Uint8Array, start: number, end: number, boundary: Uint8Array) {
  const found: { line: number; next: number; close: boolean }[] = [];
  for (let line = start; line < end;) {
    let next = bytes.indexOf(LF, line);
    next = next === -1 || next >= end ? end : next + 1;
    let index = line;
    if (bytes[index] === DASH && bytes[index + 1] === DASH) {
      index += 2;
      let matches = index + boundary.length <= next;
      for (let offset = 0; matches && offset < boundary.length; offset++)
        matches = bytes[index + offset] === boundary[offset];
      if (matches) {
        index += boundary.length;
        const close = bytes[index] === DASH && bytes[index + 1] === DASH;
        if (close) index += 2;
        while (index < next && (bytes[index] === 32 || bytes[index] === 9)) index++;
        if (index === next || bytes[index] === CR || bytes[index] === LF) {
          found.push({ line, next, close });
          if (close) break;
        }
      }
    }
    line = next;
  }
  return found;
}

export function inlineTextBytes(
  bytes: Uint8Array,
  headerBudget: number,
  maxDepth: number,
  start = 0,
  end = bytes.byteLength,
  depth = 0,
): number {
  const split = headerEnd(bytes, start, end, headerBudget);
  if (!split) return end - start;
  const headers = latin1.decode(bytes.subarray(start, split.headers)).replace(/\r?\n[ \t]+/g, " ");
  const contentType = header(headers, "content-type");
  const type = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const disposition = header(headers, "content-disposition")?.split(";")[0]?.trim().toLowerCase();
  const bodyBytes = end - split.body;
  if (type.startsWith("multipart/")) {
    const boundary = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? "");
    // postal-mime ignores trailing whitespace in a boundary.
    const value = (boundary?.[1] ?? boundary?.[2])?.trimEnd();
    if (!value || depth >= maxDepth) return bodyBytes;
    const marks = delimiters(bytes, split.body, end, new TextEncoder().encode(value));
    if (marks.length === 0) return bodyBytes;
    let total = 0;
    for (let index = 0; index < marks.length; index++) {
      const mark = marks[index]!;
      if (mark.close) break;
      const partEnd = marks[index + 1]?.line ?? end;
      total += inlineTextBytes(bytes, headerBudget, maxDepth, mark.next, partEnd, depth + 1);
    }
    return total;
  }
  // postal-mime decodes calendar parts to text even when they are attachments.
  if (type === "text/calendar" || type === "application/ics") return bodyBytes;
  if (disposition === "attachment" || type === "message/rfc822") return 0;
  if (type === "text/plain" || type === "text/html" || !mediaType.test(type)) return bodyBytes;
  return 0;
}
