/** The limits of attachment conversion (docs/attachment-conversion.md). The PDF parser's own
 * bundle takes its limits from here too, so this imports nothing but other limits. */
import { ARCHIVE_LIMITS } from "../catalog/limits.ts";

export const CONVERSION_LIMITS = {
  /** Any source read into memory, and each ZIP member.
   * From: MIME extraction's attachment limit (ADR 0022, ADR 0023). */
  sourceBytes: ARCHIVE_LIMITS.rawBytes,
  /** How long reading such a source from R2 may take.
   * Choice: half of `MIME_LIMITS.readMs`, as `leaseMs` runs. A late source is read again by the retry. */
  sourceReadMs: 5_000,
  /** Workers AI Markdown conversion of a document that is not a PDF.
   * Choice: what one call of `rpcMs` can upload and convert. */
  documentBytes: 10 * 1024 * 1024,
  /** Local depth-1 message/rfc822 (.eml) parsing.
   * From: postal-mime takes about 3.25 times its input, some 33 MiB. */
  rfc822Bytes: 10 * 1024 * 1024,
  /** Platform: AI Search takes a PDF with OCR up to this size. */
  ocrPdfBytes: 10 * 1024 * 1024,
  /** Platform: AI Search takes an image up to this size. */
  ocrImageBytes: 4 * 1024 * 1024,
  /** UTF-8 bytes of the text kept of one part.
   * From: `outputCharacters` at some 2.6 bytes each; Japanese text has up to 3. */
  outputBytes: 256 * 1024,
  /** Characters of the text kept of one part. A longer one is refused, not cut.
   * Choice: its file is still in the mail; only its text is not searched. One part was refused
   * beside 88 results of up to 90,100 characters (2027-01-02), so measure what a higher value
   * costs the search index before you raise it. */
  outputCharacters: 100_000,
  /** Entries of one ZIP. Choice: a mail's archive holds a few documents. */
  entries: 8,
  /** Characters of the name of a ZIP entry. Choice: a file name, not a deep path. */
  entryNameCharacters: 200,
  /** All members of one ZIP together.
   * From: with the archive of `sourceBytes` and one member being assembled, this keeps a ZIP's
   * peak near 60 MiB of the Worker's 128 MiB. */
  expandedBytes: 16 * 1024 * 1024,
  /** How many times its compressed size an entry may say it expands to.
   * Choice: office files and text stay below 20; a ZIP bomb starts in the hundreds. */
  ratio: 40,
  /** How long unpacking one ZIP may take, all passwords included.
   * From: `expandedBytes` inflate in well under a second. The rest is for eight passwords. */
  unpackMs: 5_000,
  /** One provider or password RPC.
   * Choice: long enough to upload or convert 10 MiB. */
  rpcMs: 30_000,
  /** The parts that one run of the scheduled repair takes.
   * From: some 145 s each at worst (`leaseMs`), five minutes of the hourly sweep's 15. */
  repair: 2,
  /** The mails that one look for such parts reads.
   * Choice: one for each of `repair`, and a spare, as one with a broken list is passed over. */
  mails: 3,
  /** The parts that one try of a mail takes outside its Workflow.
   * From: some 145 s each at worst (`leaseMs`), ten minutes of a consumer's 15. */
  retry: 4,
  /** The parts that one run of a mail's Workflow takes, and that are read of one mail.
   * From: the attachments of a mail (`MIME_LIMITS.attachmentCount`). At most 16 parts were
   * in one (2027-01-02); what is left over is the next run's. */
  mailParts: 32,
  /** Downloaded files that one run discovers.
   * From: the files of a mail (`LINK_SELECTION_LIMITS.maxSelected`). */
  downloads: 16,
  /** The shared conversion lease, from its start or its renewal before a part, and the claim of
   * that part.
   * From: an encrypted PDF takes the longest, some 145 s: four calls of `rpcMs`, and reading,
   * probing, looking up a password and unlocking, 25 s together. The rest is to write. */
  leaseMs: 180_000,
  /** How long the provider may take for a part that it has accepted.
   * Choice: OCR ends within minutes. After a day its item is not coming any more. */
  submittedMs: 24 * 60 * 60_000,
  /** When a part that failed for now is due again.
   * Choice: a provider's short outage is over, and its paid calls are bounded anyway. */
  againMs: 5 * 60_000,
  /** The same for a part that waits for a password.
   * Choice: the password comes in a later mail, and the lookup reads several mails. */
  passwordAgainMs: 60 * 60_000,
  /** Text chunks that OCR may give for one part, and that are asked for at once.
   * Choice: one page of them. What needs more is mostly over `outputCharacters` as well. */
  ocrChunks: 32,
} as const;

/** When the text that Workers AI gives for a PDF is too poor to keep, so that OCR reads it. */
export const PDF_TEXT_LIMITS = {
  /** Characters without white space. Choice: fewer are a page number or a header. */
  leastCharacters: 24,
  /** The share of characters that no font maps to text.
   * Choice: a symbol here and there is no harm. */
  garbledShare: 0.05,
  /** The share of letters and digits. Choice: a table of prices still has more. */
  leastLetterShare: 0.25,
  /** From this size on, a PDF is asked for more text, as it may be scanned pages with a typed
   * header. Choice: pages of text alone stay below it. */
  sparseFromBytes: 200 * 1024,
  /** Such a PDF is sparse below this many characters, if it also is below `sparsePerKib`.
   * Choice: a few lines. */
  sparseCharacters: 400,
  /** Characters for each KiB. Choice: a page of text in such a PDF gives several times that. */
  sparsePerKib: 0.5,
} as const;

export const PDF_LIMITS = {
  /** An encrypted PDF decrypted in its child Worker, in and out.
   * From: what OCR then accepts. */
  bytes: CONVERSION_LIMITS.ocrPdfBytes,
  /** Choice: an encrypted PDF in a mail is a statement or a bill of some pages. */
  pages: 100,
  /** Objects, which are what makes a small file slow to parse. From: 20 for each page. */
  objects: 2000,
  /** CPU time of the child Worker.
   * Choice: it contains a file made to be slow. Most encrypted PDFs over a few MiB end here or
   * at `bytes` (docs/attachment-conversion.md). */
  cpuMs: 2_000,
  /** How long one call of the child Worker may take. From: `cpuMs`, and its start. */
  callMs: 5_000,
  /** How long all passwords of one file may take.
   * From: two calls that hang; a password that does not fit is answered at once. */
  unlockMs: 10_000,
} as const;

export const PASSWORD_LIMITS = {
  /** Passwords tried for one file.
   * Choice: a file that none of them opens is not opened by more guesses. */
  candidates: 8,
  /** Times that passwords are looked up for one file, an hour apart.
   * Choice: the mail with the password comes the same day. The column's CHECK has it too. */
  rounds: 8,
  /** Characters of one password. Standard: a PDF takes 127 bytes (ISO 32000-2, 7.6.4). */
  characters: 128,
  /** Characters of the private dictionary of passwords.
   * Platform: a secret of a Worker has at most 5 KB, so this only refuses a broken binding. */
  dictionaryCharacters: 64 * 1024,
  /** Mails of the same sender looked at. Choice: the password comes just before or after. */
  mails: 12,
  /** Days before and after the mail that they are looked for in.
   * Choice: most senders put it in a mail of the same minute. */
  days: 30,
  /** Characters of the attachment's name that make a mail naming it a match by itself.
   * Choice: a shorter one occurs in any text. */
  nameLeast: 4,
  /** And at most. Standard: a file name has at most 255 bytes on common file systems. */
  nameMost: 256,
  /** Of those, the bodies that are read. From: one of `bodyMs` each, `lookupMs` in all. */
  bodies: 4,
  /** Bytes of such a body. Choice: a mail that tells a password is short. */
  bodyBytes: 24 * 1024,
  /** How long reading one body may take. Choice: a late one is left out. */
  bodyMs: 1_000,
  /** How long the whole lookup may take. From: `bodies` of `bodyMs` each. */
  lookupMs: 4_000,
  /** Message-IDs of a header that tie two mails together.
   * From: most of `MESSAGE_ID_LIMITS.replyLinks`; the lookup also goes by the subject. */
  threadIds: 16,
  /** Characters of a header that they are read from. From: `MIME_LIMITS.fieldBytes`. */
  headerCharacters: 4096,
  /** Characters of the JSON that lists a mail's attachments.
   * From: `MIME_LIMITS.metadataBytes`, which bounds it when it is written. */
  attachmentsCharacters: 32 * 1024,
} as const;
