# Optional processing activation

The normal deployment workflow reads these optional repository/environment
variables. Empty values omit the corresponding binding:

| Variable | Binding |
| --- | --- |
| `FUMI_PDF_PARSER_ENABLED=1` | `PDF_LOADER`, local isolated decryption |
| `FUMI_DOCUMENT_CONVERSION_ENABLED=1` | `AI`, managed document conversion |
| `FUMI_ATTACHMENT_OCR_INSTANCE` | `ATTACHMENT_OCR`, a pre-existing private default-namespace AI Search instance |

These bindings alone do not enable processing. Private configuration and finite
call budgets are separately required; see
[attachment conversion](attachment-conversion.md). Configure the OCR instance
with OCR enabled and keep its public endpoints disabled. (The optional managed
mail search binding `FUMI_MANAGED_SEARCH_INSTANCE` / `MANAGED_MAIL_SEARCH` was
retired on 2026-12-31 at 21:08 UTC in
[#800](https://github.com/risu729/fumi/issues/800); see
[managed retrieval](managed-mail-search.md).)

Apply migrations before deploying the integrated runtime. Preserve raw MIME and
existing migration records. Verify the actual deployed bindings and private
settings after rollout; neither a successful build nor an instance name proves
the provider is ready.

The initial retention policy remains keep-all. No automatic deletion, Gmail
mutation or forwarding retirement is introduced. Originals, decrypted
derivatives and managed OCR items need a coordinated, explicitly selected
deletion policy before enabling deletion. Search always fences current local
provenance; that visibility fence is not proof of remote item deletion or
storage reclamation.
