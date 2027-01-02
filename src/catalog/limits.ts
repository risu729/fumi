/** The limits of one original. What reads an original whole takes its bound from here. */
export const ARCHIVE_LIMITS = {
  /** The largest original that is received, and that is ever parsed.
   * Platform: Email Routing refuses a message above 25 MiB. */
  rawBytes: 25 * 1024 * 1024,
  /** The header section of an original, for everything that reads it but the checks of DKIM and
   * S/MIME signatures (`DKIM_LIMITS.headerBytes`).
   * Measured 2027-01-02: none of 55,719 originals has a longer one. */
  headerBytes: 64 * 1024,
  /** How long reading an original from Email Routing may take.
   * Measured 2027-01-02: a whole `email()` event, with the storing and the forwarding, took
   * 1.5 s at the median and 10.9 s at the 99th percentile. */
  captureMs: 10_000,
  /** A receipt in R2.
   * Measured 2027-01-02: the largest of 55,719 has 550 bytes. An import adds its labels
   * (`TAKEOUT_LIMITS`), so this is twice the most of those. */
  receiptBytes: 16 * 1024,
  /** How long reading a receipt may take.
   * Choice: a try that is cut off is made again by its Workflow, its task or the next audit. */
  receiptReadMs: 5_000,
  /** The input.json of a send, which has its text but not its files.
   * From: four times the most of a body (`OUTBOUND_LIMITS.bodyBytes`) as JSON escapes it at
   * worst, 1.5 MiB. */
  sendBytes: 6 * 1024 * 1024,
  /** Tries of a catalog commit within one call: another writer of the same source, such as the
   * head start beside the Workflow (ADR 0029), may have moved its revision.
   * Choice: two writers at once are the rule, so a second loss in a row is rare. */
  commitTries: 3,
} as const;
