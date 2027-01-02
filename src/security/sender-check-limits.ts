/** The limits that the BIMI check and the S/MIME check of a mail share. */
export const SENDER_CHECK_LIMITS = {
  /** After a temporary failure, the check is made again after this long.
   * Choice: a short outage is over. */
  retryMs: 10 * 60 * 1000,
  /** Checks of one mail; a mail still failing after them stays `check_failed`.
   * Choice: at `retryMs` apart and more, the last comes after most of an hour. */
  attempts: 5,
  /** A temporary failure of a BIMI check is retried for this long after receipt. For S/MIME it
   * bounds only how far back live mail without a result is looked for.
   * Choice: an older mail has been read by then. */
  repairWindowMs: 2 * 24 * 60 * 60 * 1000,
  /** Mails the scheduled pass checks or retries at once.
   * Measured 2027-01-02: 4,401 mails all had a BIMI result by the first try, so few are left. */
  repair: 5,
  /** The scheduled pass starts no further mail after this long.
   * Platform: a cron run has 15 minutes for all of its stages. */
  passMs: 90_000,
} as const;

/** An RSA key of a certificate. */
export const RSA_LIMITS = {
  /** Standard: the least that CAs may certify (CA/Browser Forum Baseline Requirements, 6.1.5). */
  leastBits: 2048,
  /** Choice: no CA in use has a longer one, and a check takes longer with each bit. */
  mostBits: 8192,
} as const;
