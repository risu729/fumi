/** The limits of sending mail. The web client takes them from here too, so this imports nothing. */
export const OUTBOUND_LIMITS = {
  /** Platform: Cloudflare Email Service sends to at most 50 recipients. */
  recipients: 50,
  /** Text and HTML together, with what they quote.
   * Choice: some 70 pages of text. A longer quote is cut, and what one writes oneself is refused. */
  bodyBytes: 256 * 1024,
  /** Decoded bytes in one upload_attachment call, which carries them as base64 text.
   * From: `attachmentBytes`. */
  inlineAttachmentBytes: 10 * 1024 * 1024,
  /** One staged attachment, uploaded or copied from the archive. Choice: ADR 0009. */
  attachmentBytes: 10 * 1024 * 1024,
  /** Raw attachment bytes in one message: 16 MiB is about 21.9 MiB once encoded.
   * From: `encodedMessageBytes`, with the bodies beside them (ADR 0009). */
  totalAttachmentBytes: 16 * 1024 * 1024,
  /** Estimated size of the encoded message.
   * Platform: 25 MiB. The estimate does not know every header that the provider adds. */
  encodedMessageBytes: 24 * 1024 * 1024,
  /** Platform: Cloudflare Email Sending rejects more than 32 attachments with
   * E_TOO_MANY_ATTACHMENTS, and this reports that before a send. */
  attachments: 32,
  /** IDs of the References header before the Message-ID itself: the root and the newest.
   * From: as many as are read of a mail (`MESSAGE_ID_LIMITS.replyLinks`, 21 with it). */
  references: 20,
  /** Bytes of that header.
   * Platform: Cloudflare takes 16 KB of custom headers in all. Choice: far less, as some servers
   * refuse a long one; the root and the newest IDs place the reply. */
  referencesBytes: 2048,
  /** UTF-8 bytes of the name of an attachment. A longer one is cut, or refused
   * when a caller of MCP names it.
   * Platform: most file systems take 255. */
  filenameBytes: 200,
  /** Characters of the ID that the provider gives a send.
   * Standard: a Message-ID is part of a line of at most 998 (RFC 5322, 2.1.1);
   * this is just above it. */
  providerIdCharacters: 1024,
  /** The receipt of an accepted send. Choice: it holds two IDs and a time. */
  receiptBytes: 4096,
} as const;

/** Scheduled sends, and those by hand that can be taken back (ADR 0025). */
export const SCHEDULE_LIMITS = {
  /** How far ahead a send may be. Choice: the owner's (ADR 0025). */
  aheadDays: 30,
  /** How late a send may go. After that it is held for its owner.
   * Choice: ADR 0025; what was approved for a time may be wrong later. */
  graceMs: 15 * 60 * 1000,
  /** How long the message of a held send is kept, for its owner to look at and send again.
   * Choice: a month to see that it was held. */
  heldMs: 30 * 24 * 60 * 60 * 1000,
  /** How long a send by hand waits before it goes, so that it can be taken back.
   * Choice: ADR 0030; one sees a slip at once or not at all. */
  undoSeconds: 10,
  /** The shortest pause after a send met a transient failure; it grows with how late the send
   * is. Choice: a moment's failure is over. */
  retryMs: 5_000,
  /** The longest such pause. From: `graceMs`, which leaves some 19 tries. */
  retryMostMs: 60_000,
  /** Sends one query of a pass reads; the pass goes on while there are more. Also the messages
   * of ended sends that a pass removes; more of them are the next pass's.
   * Choice: a few at a time, as each is claimed and sent before the next. */
  page: 20,
  /** How long one pass starts further sends. What is left is the next pass's.
   * Platform: an alarm has 15 minutes. Choice: far less, so that a slow pass ends. */
  passMs: 60_000,
} as const;

/** One send, from the call of the provider to its known result. */
export const SUBMISSION_LIMITS = {
  /** How long the provider may take. After that the result is unknown until a later look.
   * Choice: it answers within seconds, and the one who sends waits for it. */
  providerMs: 15_000,
  /** How long a send waits to index its body before answering (ADR 0022).
   * Choice: the send itself stands, and a later look indexes what is late. */
  indexMs: 5_000,
  /** How long the answer to a send waits for the list of its files.
   * Choice: the send stands without the list. */
  filesMs: 5_000,
  /** How long after it is handed over a send is looked at again (outbound-settle.ts).
   * From: after `providerMs` and `indexMs`. */
  settleMs: 60_000,
  /** Sends without a known result that one pass reads, those looked at longest ago first.
   * Choice: there are mostly none, and the next pass goes on. */
  unsettled: 25,
  /** Delivery events that one pass joins to their sends.
   * From: twice the recipients of one send. */
  events: 100,
} as const;
