import * as v from "valibot";
import { type ArchiveCandidate, validArchiveTime } from "./archive-key.ts";

/** What fumi writes beside every original of a mail. */
const rawMetadataSchema = v.object({
  schemaVersion: v.literal("1"),
  ingestId: v.string(),
  receivedAt: v.string(),
  sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
});

/** The receive time and digest of an original in R2, or null when its metadata is not of this
 * mail or does not agree with the checksum R2 took. */
export function readRawMetadata(
  raw: R2Object,
  candidate: ArchiveCandidate,
): { receivedAt: string; sha256: string } | null {
  const parsed = v.safeParse(rawMetadataSchema, raw.customMetadata);
  if (!parsed.success || !raw.checksums.sha256) return null;
  const { ingestId, receivedAt, sha256 } = parsed.output;
  const checksum = Array.from(new Uint8Array(raw.checksums.sha256), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return ingestId === candidate.ingestId &&
    validArchiveTime(receivedAt, candidate.day) &&
    sha256 === checksum
    ? { receivedAt, sha256 }
    : null;
}
