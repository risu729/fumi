# Optional managed body corpus and semantic retrieval

This adapter incrementally uploads verified MIME plain-text bodies and completed
attachment conversion/OCR text to a dedicated
private AI Search instance. `search_mail_semantic` retrieves evidence using managed
vector search (`mode: semantic`) or vector/keyword fusion (`mode: hybrid`). It does
not generate answers or execute mail instructions. The existing local literal
phrase search remains available independently.

Implementation and synthetic tests do not establish a production corpus, search
quality, account configuration or paid processing. No resources or credentials are
created by this code.

A bounded production body-source sample on 2026-11-12 verified that lexical,
semantic and hybrid retrieval returned the same historical source. Authenticated
text/raw downloads matched their SHA-256 citations, provider excerpts were
supported by verified local text, and raw provenance matched. The two managed
queries used no rewriting or answer generation. This is source/citation
acceptance, not exhaustive search-quality evaluation or complete archive coverage.

A separate administrator-targeted corpus indexed a controlled fixture body and
four completed attachment representations: local ZIP text, decrypted PDF OCR,
DOCX conversion and PNG OCR. Two successful shared production queries returned
all four formats in semantic and hybrid modes. All eight format/mode checks
verified derived and original attachment SHA-256, raw MIME SHA-256, representation,
authenticated download URIs and exact excerpts against retained source bytes and
conversion ledger identities. Independent verification reused saved responses and
made no additional queries. This scoped acceptance does not establish full-corpus
coverage, provider availability or general retrieval quality.

## Activation and scope

Apply migration `0013_managed_mail_search.sql`. An administrator must separately
provision a dedicated **instance** binding named `MANAGED_MAIL_SEARCH`, review its
privacy, retention and pricing, and privately set `MANAGED_MAIL_SEARCH_CONFIG`:

```json
{"version":1,"enabled":true,"revision":"operator-reviewed-v1","instanceId":"private-corpus","maxUploads":100,"maxQueries":100,"hybrid":true}
```

Absent configuration, `enabled:false`, or an absent binding disables ingestion and
makes the semantic tool return `managed_search_not_configured`. A strict enabled
configuration requires version one, an immutable revision, expected instance ID,
finite upload/query caps (1–10,000 each), and the hybrid flag. The binding's `info()`
must match the configured ID and report vector indexing; hybrid retrieval also
requires keyword indexing. The application never changes instance configuration.
Bindings and configuration are operator capabilities, never mail/MCP arguments.

The optional private `sourceRawKeys` field restricts discovery, uploads, polling
and returned evidence to one through ten distinct exact canonical originals:
`ingest/YYYY-MM-DD/<UUID-v4>/raw.eml`. Receipt keys, prefixes, invalid dates,
duplicates, URLs and empty lists are rejected. Both live and imported originals
use this layout. Select keys from trusted catalog observations; message content,
provider results and MCP requests cannot choose them. An absent field retains
archive-wide discovery; a finite call cap alone does not restrict sources.

Filtering happens before discovery's three-source limit and throughout lease,
reservation and publication guards. Body text and up to four already completed
attachment text/OCR conversions for each selected original remain eligible. This
does not enable attachment conversion, bypass current MIME/part provenance, or
upload raw attachments. Search also filters provider candidates and coverage
counts to the current source set before reading/returning local text, and reports
`source_scope: administrator_allowlist` without exposing the configured keys.

Source keys are sorted before policy hashing: reordering the same set does not
create new reservations, and configurations without the field retain their old
hash semantics. Adding, removing or changing the source set deliberately creates
a new policy and finite upload/query budgets. That can upload the selected bytes
again under the new policy, so retain the previous configuration and review costs
before changing it. Previous upload/query reservations and unknown outcomes remain
in the durable call ledger. Targeting does not clear an old unknown receipt,
automatically bump a revision, or automatically retry its upload. The existing
per-policy reservation caps and two-part processing bound remain unchanged.

A new live mail's receipt Workflow (`src/mail-processing.ts`) uploads its body and up to
four converted attachment texts in step `index-managed-corpus-v1`, after attachment
conversion (ADR 0022 A-3); a failure only logs `managed_mail_corpus` `deferred`. The
scheduled handler still mounts `repairManagedMailCorpus(env)` after MIME extraction
repair: it polls submitted items, discovers at most three current bodies and processes
at most two parts per invocation, including live and imported archive sources. Neither
forwards, sends, generates mail events or enables historical notifications. Both do
nothing without the opt-in.

The corpus includes UTF-8 MIME plain-text bodies up to one MiB and at most four
completed searchable attachment derivatives per message, each up to 256 KiB. It reads
the immutable MIME manifest, verifies its own content-addressed SHA-256, verifies
the original MIME SHA and exact body/attachment reference, then checks the complete text
bytes/hash before upload. It uploads that existing body representation unchanged;
it does not ask an LLM to rewrite messages. HTML-only bodies, oversized text and
binary attachments are excluded. The independently optional migration0011
attachment projection supplies only current complete `managed_document_text`,
`managed_ocr_indexed_text` and `local_zip_text` derivatives. Its exact original part,
manifest, conversion policy, representation and result hash are fenced throughout
ingestion and retrieval. A local decrypted PDF or ZIP extraction manifest is not
searchable text. Attachment OCR/conversion keeps separate provider bindings,
ledgers, provenance and retention; this corpus copies only its verified local text
into the dedicated retrieval instance. If migration0011 is absent, body retrieval
continues with explicit disabled attachment coverage.

Discovery, the projection write, the cleanup fence, upload and poll claims, retrieval
and coverage counts use only a current extraction, the definition in
[agent mail](agent-mail.md#tools-and-bounded-results) and `get_mail_health`: status
`complete`, original `present` in the catalog, and the extraction's original SHA-256
equal to the catalog's. When a completed extraction is later blocked, a migration0013
trigger deletes its local rows with that status change; when its original goes missing
or changes, the next repair deletes them. Discovery does not select it again, so nothing
is uploaded or polled for it. `search_mail_semantic` treats
its remote items as unmapped candidates (counted in `omitted_candidates`), and coverage
`documents` no longer counts them. The projection write applies the cleanup fence to the
new row itself, so a source that goes stale between discovery and that write is not
projected, and cleanup and discovery cannot delete and recreate the same row. The upload
call ledger keeps each attempt identity: if the same original becomes current again,
rediscovery polls the recorded item ID or keeps the unknown outcome instead of uploading
again.

## Durability and budgets

The per-part ledger pins original MIME SHA, current extraction manifest, source text
key/hash, original attachment key/hash where applicable, conversion policy,
configuration policy hash, generated remote item key and provider item ID. Remote keys
are derived from immutable source/part/text/policy identities; filenames or message
content cannot choose URLs, remote destinations or object paths.

Each conditional source lease precedes asynchronous work. An atomic D1 batch reserves
one upload and marks `uploading` before the remote call. A crash or timeout after that
point becomes `unknown`, which never resubmits automatically. A unique upload-attempt
identity remains in the call ledger even if MIME invalidation removes its rebuildable
projection. Rediscovering the same original MIME/part/text and policy therefore
preserves uncertainty even if re-extraction changes the manifest or derivative keys. If
the prior response durably recorded a provider item ID, rediscovery can poll that same
item. Received item IDs are persisted as `submitted`; later runs poll that exact ID/key
until `completed`, a fixed failure, or a 24-hour indexing deadline. Each run polls
before it applies the deadline, so an item that is already `completed` becomes ready
even when rediscovery happens more than 24 hours after its upload. Past the deadline, a
`queued` or `running` status or a failed poll blocks the part with
`managed_search_indexing_timeout`. Submitted polling never uploads again. Source
invalidation removes the local projection and prevents late completion or search results
from becoming visible.

If a projection is rebuilt while an older upload remains in flight, it can remain
quarantined even if the old response later records an item ID. This conservative
case requires reviewed reconciliation or a deliberate new policy revision; it
never starts an automatic duplicate upload.

Upload and query reservations are separate finite counters for the exact validated
configuration. They are not refunded after uncertain outcomes. Changing revision
or other policy fields establishes new counters and reprocesses the corpus, so do
so deliberately. Caps count application calls, not currency, tokens, documents
processed internally by the provider, or provider retries. Query text and provider
exceptions are never written to this ledger or logs. Provider methods and bounded
source streams have five-second parent deadlines; timeout cannot cancel an already
accepted provider request.

## Evidence returned through MCP

`search_mail_semantic` requires `mail:read`. Query length is 1–1,000 characters and
results are limited to ten. Metadata filters use the existing archive operators, at
most 1,000 characters and 33 operators ([agent mail](agent-mail.md));
`archive_source` and retained label IDs are optional. The tool requests at most
thirty ranked provider candidates and applies these filters locally. This may
return fewer matches even when additional relevant documents exist. It reports
that coverage explicitly and offers no pagination or completeness guarantee.

The current AI Search binding performs retrieval only, with query rewriting,
reranking, similarity cache and answer generation disabled. `return_on_failure`
is false so a provider failure becomes an explicit unavailable result rather than
a successful empty search. Provider scores rank candidate relevance; they do not
establish factual accuracy.

Every returned item key must resolve to a current, ready local ledger entry under the
current policy. The adapter reads and hashes the local source text again and requires
the returned passage to occur verbatim in that source. It checks the current manifest
once more after reading. Unmapped, stale, corrupt or transformed passages are omitted.
Returned excerpts are at most 800 UTF-16 code units, one fewer when the cut would split
a surrogate pair, and remain untrusted mail content. Body
citations contain the exact body SHA and authenticated `/text` URL. Attachment citations
distinguish derivative SHA and `/conversions/part_N/<sha>` from original attachment SHA
and `/attachments/part_N`. Both include original MIME SHA and `/raw` URL. Provider chunk
IDs are descriptive metadata; they never become download paths or authorization.

Local invalidation does not delete remote items or prior revision copies, including
items whose original later went missing or changed. Private
remote retention and eventual cleanup require a separate reviewed decision. Local
source fences keep those old copies out of tool results, and original archive
bytes remain preserved independently.

References:
[AI Search search binding](https://developers.cloudflare.com/ai-search/api/search/workers-binding/),
[item uploads and polling](https://developers.cloudflare.com/ai-search/api/items/workers-binding/),
[instance information](https://developers.cloudflare.com/ai-search/api/instances/workers-binding/),
[search modes](https://developers.cloudflare.com/ai-search/concepts/search-modes/).
