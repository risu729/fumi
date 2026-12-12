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
