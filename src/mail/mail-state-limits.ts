/** The limits of the mail state. The web client takes them from here too. */
export const MAIL_STATE_LIMITS = {
  /** Items one call sets. From: one page of the list (`WEB_MAIL_LIMITS.rows`). */
  ids: 50,
  /** Characters of a note.
   * Measured 2027-01-02: 238 at most. */
  note: 500,
  /** Changes of one mail that a read returns, the newest first.
   * Choice: a mail is decided once or twice. */
  history: 10,
  /** Other live originals of the same message that are named.
   * Choice: a mail comes again for each address of its receiver, which are few. */
  copies: 10,
} as const;
