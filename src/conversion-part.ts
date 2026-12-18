// Conversion rows (attachment_conversions) cover a mail's attachments, as `part_<index>`,
// and the files downloaded from its links (ADR 0023), as `link_<index>`, stored with
// part_index DOWNLOAD_PART_BASE + the link's candidate index.

/** Where downloaded files start in `attachment_conversions.part_index`. */
export const DOWNLOAD_PART_BASE = 1000;

/** The id a conversion row is shown under: `part_3` for an attachment, `link_2` for a download. */
export function conversionPartId(partIndex: number): string {
  return partIndex >= DOWNLOAD_PART_BASE
    ? `link_${partIndex - DOWNLOAD_PART_BASE}`
    : `part_${partIndex}`;
}
