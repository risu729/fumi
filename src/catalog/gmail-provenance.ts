import { ARCHIVE_LIMITS } from "./limits.ts";
import * as v from "valibot";
import { archiveCandidate, validArchiveTime } from "./archive-key.ts";

export const TAKEOUT_LIMITS = {
  /** UTF-8 bytes of X-Gmail-Labels kept in a receipt.
   * From: half of `ARCHIVE_LIMITS.receiptBytes`. The longest imported one has 350. */
  labelsBytes: ARCHIVE_LIMITS.receiptBytes / 2,
} as const;
const utf8 = new TextEncoder();
export const takeoutLabelsFit = (labels: string) =>
  labels.length <= TAKEOUT_LIMITS.labelsBytes &&
  utf8.encode(labels).length <= TAKEOUT_LIMITS.labelsBytes;

export const takeoutObjectKey = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 256 &&
  /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(value) &&
  !value.split("/").some((part) => part === "." || part === "..");

export const gmailId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
export const gmailNamespace = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

const common = {
  accountNamespace: v.custom<string>(gmailNamespace),
  messageId: v.custom<string>(gmailId),
  threadId: v.custom<string>(gmailId),
  /** Milliseconds since the epoch, in digits. */
  internalDate: v.pipe(
    v.string(),
    v.regex(/^\d{1,16}$/),
    v.check((value) => Number(value) <= 8_640_000_000_000_000),
  ),
  importedAt: v.pipe(
    v.string(),
    v.check((value) => validArchiveTime(value, value.slice(0, 10))),
  ),
  rawKey: v.string(),
  // No upper bound: imported mail is not limited to what Email Routing accepts.
  rawSize: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  rawSha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
};

/** Where a Takeout-imported message came from (ADR 0004). */
const takeoutSourceSchema = v.strictObject({
  runId: v.custom<string>(gmailNamespace),
  /** Object key in the Takeout bucket that holds the entry's From_ line. */
  objectKey: v.custom<string>(takeoutObjectKey),
  /** Stream offset of the entry's From_ line across the run's ordered objects. */
  entryOffset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  /** X-Gmail-Labels as stored: localized names, not API label IDs. */
  labels: v.pipe(v.string(), v.check(takeoutLabelsFit)),
});
export type GmailTakeoutSource = v.InferOutput<typeof takeoutSourceSchema>;

/**
 * `gmail-import-v1` comes from the Gmail API (OAuth or connector). `gmail-takeout-v1`
 * comes from a Google Takeout mbox: its `internalDate` is the From_ date (second
 * precision), `labelIds` is empty, and `takeout` says where the entry was.
 */
const provenanceSchema = v.variant("schemaVersion", [
  v.object({
    schemaVersion: v.literal("gmail-import-v1"),
    ...common,
    labelIds: v.pipe(
      v.array(v.custom<string>(gmailId)),
      v.maxLength(100),
      v.check((ids) => new Set(ids).size === ids.length),
    ),
    takeout: v.exactOptional(v.never()),
  }),
  v.object({
    schemaVersion: v.literal("gmail-takeout-v1"),
    ...common,
    internalDate: v.pipe(
      common.internalDate,
      v.check((value) => Number(value) % 1000 === 0),
    ),
    labelIds: v.pipe(v.array(v.string()), v.length(0)),
    takeout: takeoutSourceSchema,
  }),
]);
export type GmailProvenance = v.InferOutput<typeof provenanceSchema>;

/** A receipt whose raw key is an archive key on the day of its internal date. */
export function parseGmailProvenance(value: unknown): GmailProvenance | null {
  const parsed = v.safeParse(provenanceSchema, value);
  if (!parsed.success) return null;
  const p = parsed.output;
  const candidate = archiveCandidate(p.rawKey);
  return candidate &&
    p.rawKey === `${candidate.prefix}/raw.eml` &&
    validArchiveTime(new Date(Number(p.internalDate)).toISOString(), candidate.day)
    ? p
    : null;
}

export function gmailRawMatches(raw: R2Object, p: GmailProvenance): boolean {
  const m = raw.customMetadata;
  const candidate = archiveCandidate(p.rawKey);
  const checksum = raw.checksums.sha256
    ? Array.from(new Uint8Array(raw.checksums.sha256), (b) => b.toString(16).padStart(2, "0")).join(
        "",
      )
    : null;
  return (
    raw.key === p.rawKey &&
    raw.size === p.rawSize &&
    checksum === p.rawSha256 &&
    m?.["schemaVersion"] === "1" &&
    m["sourceKind"] === "gmail" &&
    m["ingestId"] === candidate?.ingestId &&
    m["sha256"] === p.rawSha256 &&
    m["receivedAt"] === new Date(Number(p.internalDate)).toISOString() &&
    m["gmailNamespace"] === p.accountNamespace &&
    m["gmailMessageId"] === p.messageId &&
    m["eventNotifications"] === "0"
  );
}
