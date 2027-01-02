// The manifest.jsonl of a converted PST export: one line per item, each ending with LF
// (docs/outlook-pst-import.md#manifest).

import * as v from "valibot";
import { validArchiveTime } from "../catalog/archive-key.ts";
import {
  pstConverter,
  pstFolder,
  pstHeaders,
  pstItemKind,
  pstObjectKey,
} from "../catalog/pst-provenance.ts";

export const PST_MANIFEST_LIMITS = {
  /** Manifest bytes read at once.
   * From: one line is far shorter (`PST_PROVENANCE_LIMITS.folderBytes` is its longest part). */
  readBytes: 256 * 1024,
} as const;

const sha256 = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const lineSchema = v.strictObject({
  line: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  key: v.custom<string>(pstObjectKey),
  size: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  sha256,
  pstNodeId: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  folder: pstFolder,
  itemKind: pstItemKind,
  deliveredAt: v.pipe(
    v.string(),
    v.check((value) => validArchiveTime(value, value.slice(0, 10))),
  ),
  headers: pstHeaders,
  exportSha256: sha256,
  converter: pstConverter,
});
export type ManifestLine = v.InferOutput<typeof lineSchema>;

/** The JSON value of a line, or undefined when it is not JSON in UTF-8. */
export function lineValue(text: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(text));
  } catch {
    return undefined;
  }
}

export function parseLine(value: unknown): ManifestLine | null {
  const parsed = v.safeParse(lineSchema, value);
  return parsed.success ? parsed.output : null;
}

/** A manifest that is not what the run was configured with. The run stops with `code`. */
export class ManifestError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/**
 * The lines from `offset`, without their LF and with the offset after it. One window of
 * the manifest is held at a time, and a line is a view of it.
 */
export async function* manifestLines(
  bucket: R2Bucket,
  manifest: { key: string; size: number; etag: string },
  offset: number,
  readBytes: number,
) {
  for (let start = offset; start < manifest.size;) {
    const length = Math.min(readBytes, manifest.size - start);
    // oxlint-disable-next-line no-await-in-loop -- One manifest window at a time, in order.
    const part = await bucket.get(manifest.key, { range: { offset: start, length } });
    if (!part) throw new ManifestError("pst_manifest_missing");
    // oxlint-disable-next-line no-await-in-loop -- See above.
    const window = new Uint8Array(await part.arrayBuffer());
    if (part.etag !== manifest.etag) throw new ManifestError("pst_manifest_changed");
    if (window.byteLength !== length) throw new ManifestError("pst_manifest_size_mismatch");
    let position = 0;
    for (;;) {
      const newline = window.indexOf(10, position);
      if (newline < 0) break;
      yield { text: window.subarray(position, newline), end: start + newline + 1 };
      position = newline + 1;
    }
    // A window without a whole line: an overlong line, or a manifest that does not end
    // with LF (the converter writes one after every line, the last one too).
    if (position === 0)
      throw new ManifestError(
        start + length === manifest.size ? "pst_manifest_invalid" : "pst_manifest_line_too_long",
      );
    start += position;
  }
}
