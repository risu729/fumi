# ADR 0023: Download linked files at receipt and treat them like attachments

Status: accepted by the owner on 2026-12-12, answering the open decisions in
[link downloads](../link-downloads.md) for parts C and D of
[#146](https://github.com/risu729/fumi/issues/146). At 04:27 UTC: "past mail can
be out of scope" (imported mail). At 04:39 UTC, in one message: D1 may be used;
no daily cap, about 16 downloads per mail; raise conversion's size limit as far
as Worker memory allows and the download limit to match; convert what is
downloaded; store files in R2 and keep URLs in D1 even when they hold a token;
compare Haiku, Sonnet and Opus for accuracy and take the fastest adequate one;
allow `http:` but not non-default ports; new mail only, since older links may
have expired; no end date for stored files until storage becomes a problem. At
04:48 UTC: the same `ROUTING_ANTHROPIC_API_KEY`, counted apart from routing's
daily budget with no cap. At 05:01 UTC, after a measured estimate of 50 to 65
calls a day, every new mail with a candidate goes to the model ("then do that").
Step names, the ledger's shape, the spam rule and the other points marked
(agent) were chosen by agents and are not confirmed by the owner. Implemented
and live since 2026-12-18 ([fumi#535](https://github.com/risu729/fumi/pull/535),
[fumi#537](https://github.com/risu729/fumi/pull/537),
[fumi#538](https://github.com/risu729/fumi/pull/538) and
[fumi#539](https://github.com/risu729/fumi/pull/539); see
[link downloads](../link-downloads.md)). Amended on
[2027-01-02](#amendment-2027-01-02).

Date: 2026-12-18

## Context

- Parts A (candidate extraction, URL policy, safe fetcher) and B (model
  selection by index) exist as library code that production does not call for
  downloads; part A's policy and fetcher also serve remote images (ADR 0016, ADR
  0019).
- Live mail measured on 2026-12-01 to 2026-12-11: 67 new mails a day on average
  (27 to 105), of which about 70% have a URL in the text body; with HTML-only
  links about 50 to 65 a day would reach the model. Routing's classifier made 27
  to 79 calls a day.
- [ADR 0022](0022-process-live-mail-in-the-receipt-workflow.md) moves main work
  into the receipt workflow and makes conversion cover all live mail.

## Decision

1. **A receipt-workflow step, live mail only.** Selection and download run as
   steps of `MailProcessing` (since 2027-01-01 of `MailEnrichment`,
   [ADR 0022](0022-process-live-mail-in-the-receipt-workflow.md#amendment-2027-01-01))
   for new live mail (`email_routing`), not as a
   scheduled pass, and never for imported mail or for a re-extraction or repair
   of an older mail. (agent) Mail treated as spam
   ([ADR 0021](0021-flag-and-close-spam.md)) is neither sent to the model nor
   fetched, for the same reason ADR 0019 holds its images.
2. **The model.** Every new live mail with at least one candidate that passes
   the URL policy goes to the model once. Haiku, Sonnet and Opus are compared on
   a labelled set of real mail before the first run, and the fastest model whose
   accuracy is adequate is used (expected: Haiku); the comparison is recorded in
   docs/link-downloads.md. It uses `ROUTING_ANTHROPIC_API_KEY`; its calls are
   counted on their own, not in `routing_model_budget`, with no daily cap.
   (agent) The model also sees each HTML link's text and labels (`alt`,
   `aria-label`, `title`), which part B leaves out.
3. **Limits.** At most 16 downloads per mail and no daily cap. Candidates per
   mail stay at 64. The download size limit equals conversion's source limit,
   both raised as far as the Worker's memory allows; the measured value is
   recorded in docs/link-downloads.md and docs/attachment-conversion.md.
4. **URLs.** `http:` is allowed, including a redirect from `https:` to `http:`;
   ports other than the scheme's default stay refused. Every other rule of the
   URL policy is unchanged.
5. **Storage.** Downloaded bytes go to R2 as derivatives of the mail with their
   provenance. A D1 ledger holds one row per selected link with its full URL
   (even when it holds a token), its state (fetched, pending login, pending
   HTML, blocked, failed) and the stored file. There is no end date for files or
   rows; revisit if storage grows.
6. **Processing.** Every downloaded file goes through attachment conversion and
   search like an attachment, including the password search and decryption of
   protected ZIP and PDF files. Passwords stay out of logs, MCP results and
   indexes.
7. **MCP.** The attachment read and copy tools also serve downloaded files, and
   a tool lists downloads that wait for a sign-in or a browser, with their full
   URL and stated expiry.

## Consequences

- About 50 to 65 model calls a day are added to routing's 27 to 79, on the same
  key.
- A selected link is fetched within seconds of receipt, before most expiries.
- A link that the hard policy allows is fetched if the model selects it,
  including a link an attacker wrote into the mail (docs/link-downloads.md,
  "what the code cannot enforce"); the spam rule and the policy narrow this but
  do not remove it.
- Storage grows with every download until a retention rule is added.

## Amendment 2027-01-02

- **Kept for good.** The owner decided on 2026-12-31
  ([#783](https://github.com/risu729/fumi/issues/783))
  that downloaded files never get an end date: the link expires, so the stored
  file is the only copy. This settles the "revisit if storage grows" of decision
  5. The caps per mail and per file stay.
- **Ignored mail is left out** (agent, which the same issue left open). Mail
  that routing ignored is neither sent to the model nor fetched, like spam. From
  2026-12-18 to 2027-01-02 the model was asked about 71 ignored mails and chose
  no link in any of them. The links stay in the mail.
