# ADR 0007: Notify live mail whose MIME processing failed

Status: accepted by the owner on 2026-11-29 at 13:52 UTC ("進めて", "go ahead"),
after the owner shaped it on 2026-11-28 and 2026-11-29. Implemented. See
[failed MIME processing](../routing-dispatch.md#failed-mime-processing) for the
behavior.

Date: 2026-11-29

## Context

- Routing dispatch took only sources with a complete, current `mime-v1`
  extraction. A live mail whose extraction was `blocked`, or whose MIME Workflow
  failed, never got a routing job, so its notification was lost. Nothing retried
  it: the processing repair selects only `pending` and `running` jobs, and a
  `failed` job needs the operator retry.
- On 2026-11-28, 3 of 1,374 notifiable live sources were in this state. Two were
  blocked by the old 4 MiB input limit (`input_too_large`, which leaves the
  extraction's `raw_sha256` NULL). One had a failed Workflow and no extraction
  row at all. All three were re-extracted the same day after the limit was
  raised ([#232](https://github.com/risu729/fumi/pull/232)).
- The owner asked that notifications arrive even when extraction fails
  (2026-11-28 13:23 UTC:
  "抽出とか失敗などしても通知は届くようにちゃんとしてよ？", "make sure
  notifications arrive even when extraction fails").
- Recipient lists held complete mail forever as `invalid_source`: more than 32
  `To` addresses, an address over 4 KiB, or a group such as
  `To: undisclosed-recipients:;`, which the extraction stores without an
  address.

## Decision

- **Notify only the outcome** (owner, 2026-11-28 16:55 UTC: "通知は、成功 or
  失敗、 でいいんじゃないの？途中で送るんじゃなくて", "notify success or
  failure, not midway"). A source notifies once its MIME processing has an
  outcome:
  - success: a complete current extraction, routed as before;
  - failure: its `mime-v1` processing job is `failed` and it has no complete
    current extraction. This covers a `blocked` extraction, a failed Workflow
    with no extraction row, and a lost Workflow that the processing repair has
    ended `failed`. A job still `pending` or `running` is not an outcome and
    never notifies early.
- **A failure is always notified** (owner, 2026-11-29 06:01 UTC:
  "失敗は常に送る、 でいいんじゃない？", "always send failures"). No CEL rule,
  exclusive owner, classifier or notification gate runs for it. Its
  classification is fixed:
  `{outcome: "review", category: null, urgent: false, evidenceCode: "extraction_failed"}`.
  The webhook body keeps its shape (`kind`, `messageId`, `source`,
  `classification`, `input: {}`), so the relay is unchanged.
- **One notification per source.** A failure uses the same logical operation ID
  (`['fumi-routing-v1', rawKey, 'action']`) as a success. If a later retry of
  the extraction completes:
  - an accepted failure notification stays the only one;
  - a failure notification sent at least once but not yet accepted keeps
    retrying its own frozen body and `webhook-id` until it ends;
  - a failure notification never sent is rebuilt as an ordinary notification,
    which follows the rules, owners and classifier.
- **The cutoff and destination still apply.** A failure received before
  `notifyReceivedAfter` is ignored, and without a destination it is held, as for
  any source.
- **`read_email` shows header fields** when no extraction metadata exists: the
  subject (encoded words decoded), the sender, the recipients, the date and the
  Message-ID from the complete `identity-v2` row of the current original, with
  `metadata_source: "headers"` (otherwise `"mime"`, or `null`). The receiver can
  then say what arrived and that its body could not be extracted.
- **Recipient lists no longer hold mail.** Routing uses a group's members in its
  place and keeps the first recipients that fit its 4 KiB field bound instead of
  rejecting the list.

Added by agents and not confirmed by the owner: the header fields come from the
existing `mail_identity` row instead of a new header parser or table; the MIME
Workflow dispatches routing right after it records a failure; every scheduled
routing pass (not only the hourly full pass) looks for failed sources through
the `processing_jobs` state index; a failure's notification grants no input
fields; and a failure notification that ended `dead` or `rejected` does not stop
a later successful extraction from being routed normally.

## Consequences

- A failure notification reaches the receiver with only an ID and
  `extraction_failed`. The receiver reads the header fields through
  `read_email`; the body and attachments stay unavailable until an extraction
  succeeds.
- An exclusive owner, such as the OTP owner, never sees mail whose processing
  failed. The ordinary notification goes out instead, and the owner is not
  offered it later, because the accepted notification ends the source.
- An `ignore` rule does not suppress a failure.
- A failed job retried by the operator stops being a failure until its new
  attempt ends.
- Rows written before this change are unchanged. No migration is needed: a
  failure's routing job and outbox row store minus the failed job's `updated_at`
  as `extraction_updated_at` and `mime-v1:failed` as `manifest_key`, so they can
  never match an extraction.

## Alternatives

- **A header-only fallback routed through the rules** (an earlier proposal).
  Rules, owners and `ignore` would have applied to header fields. Rejected by
  the owner's "always send failures": a failure notification should not depend
  on partial data.
- **Notifying after a grace period while a job is still running.** Rejected by
  the owner: notify the outcome, not midway.
- **A new header table read from the whole original.** Not needed:
  `mail_identity` already holds the header fields of every present original,
  read through a bounded 64 KiB range checked against the stored SHA-256.
