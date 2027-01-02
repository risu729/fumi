/** The limits of writing mail in the web client, for the Worker and the page. */
export const WEB_WRITE_LIMITS = {
  /** Drafts one list shows. Choice: nobody keeps that many; the list says when there are more. */
  drafts: 50,
  /** Mails held, and as many waiting for their time, that one list shows. Choice: as for drafts. */
  waiting: 50,
  /** Addresses offered to send from.
   * From: those that the grant of a principal names (`GRANT_LIMITS.addresses`). */
  senders: 20,
  /** Characters of a draft's text its row shows. Choice: a row has one line of them. */
  previewCharacters: 160,
  /** Saves without an answer that the page remembers and sends with the next, so that fumi knows
   * its own text again.
   * Choice: each holds another text. The first is kept with the newest two, as a connection is
   * mostly lost after a save and before its answer. */
  lostSaves: 3,
} as const;
