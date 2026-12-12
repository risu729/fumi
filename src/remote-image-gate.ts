// Whether a mail may load its remote images by itself (ADR 0019 decision 5). A mail
// treated as spam may not: it is not fetched at receipt, its frame names no remote image
// and the image route refuses its images, until the owner presses "Show images" on its
// page (owner, 2026-12-12 04:51 UTC). Every place that decides this asks here.
//
// The spam boolean does not exist yet: routing will store it with its decision (the spam
// signals work). Until then every mail may load. When it lands, a live mail that is spam,
// or whose routing has not decided yet, answers false; imported mail, which routing never
// sees, answers true. The image route asks on every request of a mail, so the answer
// should come from the row it already reads (`readMailHtmlKey`) rather than a query of
// its own.
import type { MailReadEnvironment } from "./mail-read.ts";

/** True when the mail's remote images load without the owner asking. */
export async function mayLoadRemoteImages(
  _env: MailReadEnvironment,
  _mailId: string,
): Promise<boolean> {
  return true;
}

/**
 * True when the receipt Workflow may fetch the mail's remote images before anyone opens
 * it (ADR 0019 decision 2). Unlike `mayLoadRemoteImages` this fails closed: until routing
 * stores the spam boolean nothing is fetched at receipt, since fetching spam's images
 * would tell its sender the address is live (owner, 2026-12-12 04:51 UTC: "DO NOT open
 * images for them"). Set `SPAM_BOOLEAN_READY` with the change that wires the boolean.
 */
export async function mayFetchAtReceipt(
  env: MailReadEnvironment,
  mailId: string,
): Promise<boolean> {
  return SPAM_BOOLEAN_READY && mayLoadRemoteImages(env, mailId);
}

/** Whether `mayLoadRemoteImages` answers from the spam boolean yet. */
export const SPAM_BOOLEAN_READY: boolean = false;
