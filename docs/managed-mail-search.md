# Optional managed body corpus and semantic retrieval (retired)

Status: removed on 2026-12-31 at 21:08 UTC
([#800](https://github.com/risu729/fumi/issues/800)). The optional Cloudflare AI
Search body/attachment corpus (`MANAGED_MAIL_SEARCH`,
`MANAGED_MAIL_SEARCH_CONFIG`, `index-managed-corpus-v1`,
`repairManagedMailCorpus`, `managed_corpus`, and the `search_mail_semantic` MCP
tool) remained disabled in production while the semantic retrieval architecture
(AI Search vs Vectorize vs DecisionRAG) is still undecided. `ATTACHMENT_OCR`
remains for attachment OCR ([attachment conversion](attachment-conversion.md)),
and local lexical phrase search remains in `search_mail_content`
([content search](content-search.md)).

The pre-removal implementation is preserved in git at commit
[`f2e94c2`](https://github.com/risu729/fumi/commit/f2e94c278257970e26d41707642b45fef20b8bab)
(`src/managed-mail-corpus.ts`, `src/managed-mail-search.ts`,
`src/managed-mail-sources.ts`, `src/managed-search-runtime.ts`, and
`migrations/0013_managed_mail_search.sql`). Release 1 removes all runtime code,
bindings, and tool definitions while leaving the unused D1 tables and triggers
from migration `0013` in place for zero-downtime deployment; Release 2 drops
them in a follow-up migration tracked by
[#800](https://github.com/risu729/fumi/issues/800).

## Historical fixture acceptance (2026-11-12)

A bounded production body-source sample on 2026-11-12 verified that lexical,
semantic and hybrid retrieval returned the same historical source. Authenticated
text/raw downloads matched their SHA-256 citations, provider excerpts were
supported by verified local text, and raw provenance matched. The two managed
queries used no rewriting or answer generation. This is source/citation
acceptance, not exhaustive search-quality evaluation or complete archive
coverage.

A separate administrator-targeted corpus indexed a controlled fixture body and
four completed attachment representations: local ZIP text, decrypted PDF OCR,
DOCX conversion and PNG OCR. Two successful shared production queries returned
all four formats in semantic and hybrid modes. All eight format/mode checks
verified derived and original attachment SHA-256, raw MIME SHA-256,
representation, authenticated download URIs and exact excerpts against retained
source bytes and conversion ledger identities. Independent verification reused
saved responses and made no additional queries. This scoped acceptance does not
establish full-corpus coverage, provider availability or general retrieval
quality.
