# Standalone email ingress (retired)

Status: retired on 2026-12-31 in
[#804](https://github.com/risu729/fumi/issues/804).

The unactivated `archive-only` ingress mode (`ingress-options.ts`,
`FUMI_INGRESS_MODE` / `INGRESS_MODE`, `boundedWrite`, permanent SMTP
`setReject`, v2 `archive_only` receipts, and the standalone two-stage
reconciliation branch) was removed while Gmail remains a passive backup
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md)).

The pre-removal prototype is preserved in git at commit
[`c7f682d`](https://github.com/risu729/fumi/commit/c7f682d6ce37327d25fb12aebf1e74c0503565d1).
Current ingress behavior and the passive-backup failure invariant live in
[email capture](ingress.md#gmail-forwarding-failure-invariant).

## Capture and failure behavior

See
[delivery and storage boundaries](ingress.md#delivery-and-storage-boundaries)
for active forwarding-mode capture and failure behavior; any future retirement
of Gmail passive backup is tracked separately once its prerequisites are met.
