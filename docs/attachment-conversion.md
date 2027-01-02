# Attachment conversion and local ZIP extraction

Status: implemented with synthetic Workers tests. Controlled production checks
on 2026-11-12 verified local ZIP extraction, isolated child PDF decryption and
managed DOCX conversion, plus managed OCR of the decrypted PDF and a PNG, under
a private source allowlist. All four conversions completed; eleven authenticated
original/derivative/member downloads passed full hash and provenance checks, and
the expected text and amounts were present. All four lexical marker queries also
passed exact original/derivative hash, authenticated URI and supported-excerpt
checks. Conversion opt-in was then disabled; the three reserved conversion calls
remained complete without further conversion submissions. A separately targeted
managed corpus then returned all four converted formats in semantic and hybrid
search. Eight format/mode checks verified derived, original attachment and raw
MIME hashes, representations, authenticated URIs and exact supported excerpts
against retained downloads and conversion ledger identities. This is controlled
fixture acceptance, not archive-wide conversion or retrieval coverage,
exhaustive search-quality evaluation or hostile-input CPU/memory limit
enforcement. Retained, byte-verified originals also corroborate related-mail
password lookup: the attachment message body lacks the key, while a distinct
related message has the exact password-shaped hint. Participants and normalized
subject match, and header dates are within thirty days. The activation binding
snapshot has no manual password dictionary. Independently rechecked hosted ZIP
member bytes and the decrypted PDF match their saved hashes; the PDF reopens
without a key and contains the expected visible text. This is corroborating
evidence, without per-candidate telemetry or an independent replay of catalog
eligibility checks. Production evidence and exact source identities remain
private. The service does not require converting each original into a custom
`.txt` before managed ingestion.

Since ADR 0022 (owner decision 2026-12-12), every new live mail's attachments
are converted at receipt, since 2027-01-01 by the
[enrichment Workflow](processing-workflows.md#enrichment), with no paid-call
cap; imported mail is not converted. What that run leaves is done by
[tasks](mail-tasks.md#a-stage-of-a-mail), and the hourly sweep is only their
safety net.

Files downloaded from a live mail's links ([link downloads](link-downloads.md),
ADR 0023) are converted the same way, in the same step and under the same
policy, as part `1000 + <link index>` of `attachment_conversions` (migration
`0057` widened the part range to 0 to 31 and 1000 to 1063). They are shown as
`link_<index>` where attachments are `part_<index>`. A download's row stays
current while its `mail_link_downloads` row is `fetched` with the same object,
hash and size, and the mail's extraction is current. Both email attachments and
downloaded files share one MIME resolution and exclusion module
([`src/extraction/attachment-mime.ts`](../src/extraction/attachment-mime.ts);
[#811](https://github.com/risu729/fumi/issues/811)): non-standard aliases
(`image/jpg`, `image/pjpeg`, `application/x-pdf`,
`application/x-zip-compressed`, `application/x-zip`, `text/x-markdown`,
`text/md`) are normalized to canonical types, legacy Office mismatches
(`application/msword` + `.docx`, `application/vnd.ms-excel` +
`.xlsx`/`.xlsm`/`.xlsb`, `application/vnd.ms-powerpoint` + `.pptx`) resolve to
their OOXML types, and generic types (`application/octet-stream` and similar)
fall back to the filename extension (including `.eml` → `message/rfc822`).
Plain-text and Markdown files (`text/plain`, `text/markdown`, `.txt`, `.md`,
`.markdown`) are indexed natively as UTF-8 by lexical search
([`src/search/content-search.ts`](../src/search/content-search.ts)) and skipped
by `attachment_conversions` discovery, alongside non-document transport parts
(`application/pkcs7-signature`, `application/x-pkcs7-signature`, and
`application/tlsrpt+gzip`). Password lookup treats a downloaded file like an
attachment of its mail.

## Supported paths

| Input | Processing | Representation |
| --- | --- | --- |
| DOCX, XLSX/XLSM/XLSB/XLS, ODT/ODS, CSV, HTML | Workers AI `AI.toMarkdown(original Blob)` with embedded image conversion disabled | `managed_document_text` |
| PDF | Two-stage ([#813](https://github.com/risu729/fumi/issues/813)): synchronous `AI.toMarkdown()` first (`pdf: { metadata: false, images: { convert: false } }`); on failure or empty text, probe/unlock encrypted PDFs in an isolated LibPDF child (`PDF_LOADER`) and retry `AI.toMarkdown()`; fall back to AI Search OCR only when unencrypted parsing fails or lightweight quality checks detect scanned, garbled-font, or low-density hybrid output | `managed_document_text`, `managed_ocr_indexed_text`, or `local_decrypted_pdf` |
| PNG, JPEG, WebP | Dedicated AI Search instance with OCR enabled (never `AI.toMarkdown()`): upload original Blob, poll item, retrieve indexed chunks | `managed_ocr_indexed_text` |
| ZIP, including AES and ZipCrypto | Local `@zip.js/zip.js` custom core at the version locked in `bun.lock`; verify authentication/CRC before saving members | `local_zip_text` or `local_zip_manifest` |
| `message/rfc822` (`.eml`) | Local depth-1 `postal-mime` parse (never recursive; HTML-only bodies converted via `src/extraction/html-text.ts`), bounded by `CONVERSION_LIMITS` | `local_rfc822_text` |
| Other or oversized input | Explicit fixed coverage reason | Blocked, never claimed indexed |

PDF Stage 1 (`AI.toMarkdown()`) avoids remote AI Search copies, async polling,
and OCR token billing for clean digital text-layer PDFs. Stage 3 fallback to
`ATTACHMENT_OCR` uses only cheap checks on the extracted string and source size
(`assessPdfMarkdownQuality`): fewer than 24 non-whitespace characters
(`empty_or_minimal_text`), 5%+ replacement/PUA/control characters or under 25%
alphanumeric/CJK characters (`garbled_text`), or a large PDF (>= 200 KiB) with
fewer than 400 non-whitespace characters and density under 0.5 chars/KiB
(`low_text_density`, catching common hybrid PDFs without secondary PDF parsing
passes; minor misses on unusual hybrid PDFs are an intentional trade-off).
Raster images (`PNG`, `JPEG`, `WebP`) stay on `ATTACHMENT_OCR` because
`AI.toMarkdown()` downscales images and generates English scene captions rather
than verbatim Japanese/numeric OCR. Paid calls in `attachment_conversion_calls`
are reserved for PDFs only when `ATTACHMENT_OCR` actually runs, and
`provenance_json` records `pdf_stage: "toMarkdown"` or
`preprocessing.pdf_fallback_reason`.

Managed OCR output can include recognized text and managed document conversion;
it is a derived indexed representation. AI Search chunk byte ranges describe its
indexed representation, not original PDF byte offsets. Page numbers are not
invented. Image descriptions from Markdown conversion are not called OCR: that
conversion path and embedded image generation are disabled here.

References:
[Workers AI binding](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/usage/binding/),
[conversion behavior](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/how-it-works/),
[formats](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/supported-formats/),
[AI Search OCR](https://developers.cloudflare.com/ai-search/configuration/data-source/),
[instance binding](https://developers.cloudflare.com/ai-search/api/instances/workers-binding/),
[upload, status and chunks](https://developers.cloudflare.com/ai-search/api/items/workers-binding/).

## Private activation

Apply migration `0011_attachment_conversion.sql`. A new live mail's enrichment
Workflow (`src/processing/mail-enrichment.ts`) runs
`convertMailAttachments(env, rawKey)` as its last steps, after BIMI and S/MIME:

1. `convert-attachments-v1` discovers the mail's parts and converts up to 32 of
   them, one at a time, with the same related-mail password resolver as the
   repair. A mail without attachments returns at once. Another run holding the
   shared lease throws `ConversionBusy`, and the step retries five times with
   exponential backoff from 30 seconds.
2. When it converted something or a link download was fetched,
   `index-content-search-v1-converted-0` indexes the mail again, because a
   conversion's change or a native-text link download drops its search document.
3. `queue-stages-v1` queues a [task](mail-tasks.md#a-stage-of-a-mail) while an
   OCR item is still processing or a part is to be tried again. The task takes
   up to four parts of the mail, collects what is finished and indexes the mail
   again. It comes after a minute and then less and less often, for a day.

A failure logs `attachment_conversion` `deferred` and queues the same task. The
hourly sweep calls `repairAttachmentConversions(env)` before
`repairContentSearch(env)`; it processes at most two parts per run, goes on in
tasks while there are more, and converts what the tasks left. Both are disabled
without private opt-in. Provisioning an AI binding or OCR instance is an
operator action, not a side effect of mail receipt. The application never
creates/updates an AI Search instance, changes its OCR settings, or enables a
public endpoint.

The optional private `ATTACHMENT_CONVERSION_CONFIG` must match this strict
schema:

```json
{"version":1,"enabled":true,"revision":"live-all-v1","documents":true,"ocr":true,"zip":true,"pdf":true,"liveSince":"2026-12-18T00:00:00.000Z"}
```

Without `sourceRawKeys`, discovery covers only Email Routing (live) sources, and
with `liveSince` (an ISO 8601 time) only those received at or after it, so
turning conversion on converts new mail and not the backlog (ADR 0022).

For synthetic-only acceptance, the optional `sourceRawKeys` array restricts
discovery, claims and processing to one through ten distinct exact canonical
original keys. Use `ingest/YYYY-MM-DD/<UUID-v4>/raw.eml`, the shared layout for
Email Routing and imported Gmail originals. Receipt keys, prefixes, invalid
dates, duplicates and noncanonical paths are rejected. Keys come from trusted
catalog observations, never from a message or MCP argument. With the array, the
listed keys of any source kind are processed; an absent array means live mail
only; an empty array is invalid. The allowlist participates in the policy hash,
so changing or removing it deliberately starts a new policy budget and can
reprocess selected parts. A call cap alone does not restrict processing to test
mail. Existing completed downloads remain governed by current MIME provenance.

`enabled:false` disables work. Malformed JSON, a value that is not an object or
a schema mismatch stops the run with the fixed code `invalid_conversion_config`,
which never quotes the value. `documents` also requires an `AI` binding. `ocr`
requires `ATTACHMENT_OCR`, a server-owned **instance** binding, and its `info()`
must confirm `indexing_options.use_ocr:true` before upload. Use a dedicated
private instance; copies of opted-in originals enter its built-in storage and
retention must be managed there separately. No instance name, model, URL or
credentials can come from a message or MCP request. Absent
configuration/bindings makes no paid requests. Synthetic tests inject these
documented binding methods locally.

The optional `maxCalls` is a finite reservation cap (1–1000) for the exact
canonical policy, including revision and options. The live policy omits it, so
every new live mail is converted (ADR 0022); a reservation is still recorded for
each paid call. A reservation precedes each potentially billable document
conversion or OCR upload and is never refunded after an uncertain outcome. It
limits requests, not currency, tokens, provider retries or OCR pages; approve
provider pricing and instance settings before activation. Policy changes create
a new budget and reprocess previously covered parts, so change them
deliberately. Bump revision to retry an uncertain outcome or permanent failure.

Paid attempt identities bind raw key, original MIME SHA, part index, exact
uploaded attachment hash/size/MIME and policy. Rebuildable manifest/object paths
are fences, not paid identities. Their receipts survive projection deletion:
rediscovery of the same immutable source bytes restores known
submitted/completed outcomes or quarantines a prior unknown/reserved attempt,
never automatically bills the same identity again. A provider receipt accepted
during MIME invalidation remains durable but is exposed only through a current
fenced projection. A late known receipt can recover a quarantined projection.

Bindings and secrets are optional runtime capabilities; adding a TypeScript type
does not provision or preserve them across deployment. Verify native
configuration, binding persistence and a protected synthetic acceptance before
enabling real mail.

Local `message/rfc822` (`.eml`) extraction runs locally whenever `enabled:true`
with no separate config flag or binding (preserving existing
`ATTACHMENT_CONVERSION_CONFIG` and `policy_hash`). Local PDF decryption
additionally requires `pdf:true` and `PDF_LOADER`. The exact locked native
`cf/config` API supplies `bindings.workerLoader()`; the build flag
`FUMI_PDF_PARSER_ENABLED=1` includes that binding, absent by default. It points
to no external resource. This opt-in is separate from the conversion policy. The
pinned parser is bundled by `mise run build:attachment-parser` before type
checks, tests and application builds. Its generated JavaScript is imported as
**text**, never executed inside the archive isolate. Console calls are dropped
from this child bundle, including library diagnostics.

## Durability and bounds

Scheduled discovery examines at most three complete MIME manifests per
invocation and processes at most two parts sequentially; a receipt run discovers
only its own mail and processes up to 32 parts. A D1 lease serializes all runs:
three minutes, renewed before each part and released when the run ends. A
paid-call reservation that finds the lease lost, with no `maxCalls`, leaves the
part `pending` for the next run. Every source is bounded to 25 MiB, MIME
extraction's attachment limit, and checked against its MIME part SHA-256 and
size before local processing or external upload. Provider limits then apply per
path: Workers AI document conversion 10 MiB, AI Search OCR of a PDF 10 MiB and
of an image 4 MiB, and local `message/rfc822` parsing 10 MiB (with 1 MiB
single-line and decoded inline-text bounds before `postal-mime` string
allocation); a larger part is blocked as `source_size` from its recorded size,
before it is read. Outputs are bounded to 100,000 characters and 256 KiB.
Provider methods have a 30-second parent deadline, enough for a 10 MiB upload;
timeout does not cancel an already accepted provider request. Unknown submission
outcomes are retained as `unknown` and are not automatically submitted again.

OCR submission persists the item ID before a later invocation polls.
Queued/running items defer for five minutes for the hourly sweep's runs, while
the mail's own task collects them from a minute after the receipt run; polling
never uploads again. Complete ingestion must fit one page of at most 32 indexed
chunks, all returned with matching item identity and complete pagination.
Partial/oversized output is blocked. A missing OCR binding, a missing PDF
loader, a lost password or a malformed `ATTACHMENT_PASSWORDS` defers the item
without uploading again. The 24-hour limit counts from submission. After it, the
next run still polls the item once when the OCR binding is present and keeps a
completed result. Any other outcome of that run blocks the row. A provider
failure or rejected output keeps its own code, such as `ocr_failed` or
`output_limit`. An item still queued or running, a wait for a binding or a
password, or any other failure before the result is committed to the call
receipt, including a transient one, becomes `ocr_processing_timeout`. A result
already committed to the receipt is kept even if the row write after it fails.
So a pause in scheduled runs does not discard a finished item unless that one
collection attempt fails. Fixed diagnostics omit provider exception text.

The ledger distinguishes `pending`, `running`, `submitted`, `complete`,
`blocked` and `unknown`. Each result records source manifest, original
key/hash/size/MIME, policy hash, representation, derivative key/hash/size and
provider provenance. Local provenance names the `zip.js`, `LibPDF`, or
`postal-mime` version that ran, read from the locked package metadata at build
time. Discovery, claims and writes are fenced by the current extraction
(complete, with its original present and unchanged since extraction), exact part
identity and lease token, so an attachment of a replaced original is neither
processed nor billed. A crash after a paid call cannot cause automatic duplicate
submission. R2 artifacts are content-addressed; D1 exposes them only after
durable verification/commit. MIME invalidation removes conversion and search
projections, preserving originals. Conversion emits no mail events, sends or
historical notifications.

## Passwords and ZIP members

The trusted `AttachmentPasswordResolver` callback receives only canonical raw
key, attachment SHA-256 and candidate limit eight. The conversion pipeline
supplies the bounded related-mail resolver: same source kind/namespace, sender
and recipient set (addresses compared with ASCII-only case folding, as SQLite
`lower()` does), within 30 days, and the same parsed RFC thread, normalized
subject or an exact attachment-filename reference. It checks at most 12 metadata
candidates and reads at most four verified UTF-8 bodies, each at most 24 KiB,
with one-second get/stream deadlines and a four-second lookup window.
Password-shaped English or Japanese hints remain guesses until cryptographic
verification. Untrusted message text never grants archive access. A private
`ATTACHMENT_PASSWORDS` JSON dictionary keyed by original SHA-256 supplies
optional manual candidates. Malformed JSON or a schema mismatch there blocks the
encrypted item as `invalid_password_config`. Like a missing password, it is
rechecked hourly, because a fix to the dictionary does not change the conversion
policy hash that would otherwise reopen a blocked item. A submitted OCR item
likewise keeps its submission and waits with that code, like a missing binding,
so a corrected dictionary still collects the paid result within the 24-hour
limit. Both sources are validated and combined with at most eight distinct
strings of 1–128 characters. No credential is accepted through MCP or attachment
HTTP routes. Password lookup has a five-second deadline and runs only for an
item known to be encrypted: an encrypted PDF, or a ZIP whose entry list, read
and checked against the limits below before anything is decrypted, has an
encrypted entry. An unencrypted ZIP makes no lookup. Candidate strings and
provider/parser exceptions are never persisted in the ledger, exposed through
MCP or logged.

Cryptographic verification decides success. ZIP processing permits eight
entries, 25 MiB per member, 16 MiB total expansion (so one ZIP's peak stays near
60 MiB of the Worker's 128 MiB), a maximum 40:1 declared expansion ratio, and a
five-second abort signal shared by every decryption and decompression, which
starts after the password lookup. It rejects unsafe paths, corrupt payloads, and
nested processing; no filesystem, worker scripts or WASM are used. Password
required/rejected coverage is reconsidered hourly for at most eight lookup
rounds, allowing a later password message to arrive. A round is counted in
`password_checks` when a lookup for an encrypted item returns, including one
that finds no candidate, and before any candidate is tried, so a failure while
decrypting still uses the round. A lookup that times out or fails, and a storage
failure before it, uses no round: the item returns to `pending` as
`temporarily_unavailable` (a submitted OCR item stays `submitted` within its
24-hour limit) and is retried after five minutes, like any other transient
failure. A failure after the lookup, such as saving extracted members, uses the
round. After eight rounds the item is blocked as `password_attempt_budget`.
Further attempts require a deliberate policy revision. A submitted encrypted PDF
re-resolves its password to redact the OCR text; that lookup uses no round, so a
password found in the eighth round still collects the paid result, and its waits
are bounded by the 24-hour submission limit instead. Other permanent failures
are not retried automatically.

zip.js reports a wrong password and a corrupt encrypted entry with the same
errors: a synthetic check on 2026-11-21 10:15 UTC with zip.js 2.24.0 found that
a correct password with a corrupted declared size fails as
`Invalid uncompressed size` (stored AES/ZipCrypto, deflated AES) or
`Invalid CRC32` (deflated ZipCrypto), while wrong passwords fail as
`Invalid password`, `Invalid CRC32` (stored ZipCrypto) or
`Invalid compressed data` (deflated). So such an encrypted entry ends as
`password_rejected` and is retried within the eight rounds instead of being
blocked as `invalid_archive`, which would end retries for an archive whose right
password had not arrived yet.

Verified members are separate immutable R2 derivatives. UTF-8 `.txt`, `.md` and
`.csv` members contribute searchable text; other members remain downloadable
with explicit `unsupported_member` coverage. Nested documents/archives are not
recursively converted. A ZIP without supported text still exposes an extraction
manifest and members without falsely indexing manifest metadata as document
evidence. Candidate values found for an encrypted ZIP are redacted from all of
its newly generated searchable text and member names before hashing it. This
does not retroactively remove password text already present in original mail.

## Search and authenticated downloads

Completed searchable derivatives enter the existing lexical index. Each message
adds at most four converted attachments or downloaded files (attachments first)
and 64,000 derived characters; omitted and truncated projections are explicit.
[Reading an attached image](agent-mail.md#reading-an-attached-image) with
`include_image` returns the selected raster file through MCP independently of
conversion. It does not enable OCR or submit the attachment to a provider.

Search and `read_messages`/`read_attachment` expose conversion coverage. A
conversion-state snapshot fences index replacement so an in-flight rebuild
cannot publish stale derivative citations.

Derived citations have `representation`, derivative `sha256`, original
`original_sha256`, `file_uri` and `original_file_uri`. The derivative URL is
`/api/mail/<id>/conversions/part_<index>/<sha256>` (`link_<index>` for a
downloaded file). Verified ZIP member descriptors add
`/members/<index>/<sha256>`. All downloads require the existing same-origin,
Access/JWT and `mail:read` checks, verify current MIME identity and exact bytes,
and use opaque attachment responses with no-store and a sandbox CSP. Original
attachments and MIME remain available independently. OCR is not proof that a
scan was transcribed correctly; inspect original visual evidence when accuracy
matters.

Retention must reconcile archive, extracted members, local text and remote OCR
storage, including paid-attempt receipts/tombstones. This implementation does
not delete originals or remote AI Search items.

## Isolated encrypted PDF bounds and evidence

`pdf-lib`'s `ignoreEncryption` bypasses a guard and does not decrypt. PDF.js
accepts passwords but renderer assumptions and resource limits need separate
evaluation. LibPDF 0.5.3 is a stronger pure-JS candidate: a synthetic AES-256
PDF was decrypted, saved unencrypted and reopened in actual workerd, including a
fresh Worker Loader child with no bindings/network and configured CPU/subrequest
limits. Wrong-password `PDF.load()` can return an unauthenticated document:
`getSecurity().authenticatedAs` must be checked before claiming success. New
RC4/AES-128 fixture generation is not supported by that version, despite
decryption APIs covering older revisions.

The parser never runs in the archive isolate. Each candidate gets a fresh
Dynamic Worker containing only trusted build-time code, with no bindings, no
outbound network, zero subrequests and a fixed 2,000 ms CPU ceiling. The parent
bounds each RPC to five seconds and the candidate sequence to ten seconds.
Inputs and saved PDFs are at most 10 MiB, what OCR accepts, but the 2,000 ms CPU
ceiling and the uncompressed save mean most encrypted PDFs over a few MiB end as
`pdf_resource_limit_or_unavailable` or `pdf_output_limit`; parsed page counts
are limited to 100 and the registry's next object number to 2,000. The decrypted
PDF is saved and reopened without credentials to verify removal of encryption
and page-count consistency. Original encrypted bytes are retained, including
when parsing fails.

LibPDF exposes no decoded-stream byte/depth budget and uses `pako.inflate()`. A
parent timeout cannot interrupt synchronous parsing; the child isolate and
platform 128 MiB memory limit contain that parser independently. There is no
configurable per-child memory ceiling here. CPU, memory or RPC failures become
fixed `pdf_resource_limit_or_unavailable` coverage; malformed PDFs, excess
structure, and invalid credentials have explicit results. Local workerd tests
prove child execution, compressed AES-256 decryption, wrong-password rejection,
101-page rejection, malformed compressed input and parent
output/resource-failure handling. The native built artifact test runs the
complete synthetic capture/MIME/scheduled decryption/R2 path. Controlled
production acceptance also verified the isolated decryption path. Hostile-input
limit enforcement still needs separate synthetic production acceptance; no CPU
or OOM enforcement is claimed from a successful decryption. No brittle PDF token
filter substitutes for isolation.

The custom parent-Worker `/Encrypt` pre-parser
(`src/attachment-conversion-pdf-encryption.ts`) is retired
([#813](https://github.com/risu729/fumi/issues/813)). Instead, no untrusted PDF
bytes are parsed in the archive isolate: when `AI.toMarkdown()` fails (with a
non-transient rejection; timeouts and 429/5xx errors retry instead of spilling
into paid OCR) or yields empty/minimal text (or when `documents` / `AI` is
disabled), the isolated LibPDF child (`PDF_LOADER`) probes whether the PDF is
encrypted (`probePdfEncryption`). Owner-password-only PDFs (empty user
password) are unprotected directly inside the child without a password-lookup
round and retried on `AI.toMarkdown()`; user-password-encrypted PDFs (including
PDF 1.5+ files whose `/Root` lives inside an encrypted `/ObjStm`) unlock via
`unlockPdf()` and retry synchronous `AI.toMarkdown()` before falling back to
`ATTACHMENT_OCR` only if needed. Unencrypted PDFs proceed directly to
`ATTACHMENT_OCR` without spending a password-lookup round (note that an
unusually complex unencrypted scanned PDF that exceeds the isolated child's
2,000 ms CPU ceiling during probing blocks as
`pdf_resource_limit_or_unavailable`). When `pdf:true` is configured without
`PDF_LOADER`, probing defers as `backend_disabled`; when `pdf:false`, encrypted
PDFs that fail `AI.toMarkdown()` are not probed and fall through to
`ATTACHMENT_OCR` if enabled.

Without OCR the decrypted PDF is downloadable and explicitly excluded from text
indexing when synchronous `AI.toMarkdown()` cannot extract usable text. With
opted-in OCR, the managed service receives the verified decrypted PDF, and
provenance retains both original encrypted and decrypted hashes (alongside
`pdf_fallback_reason`). Before indexing returned OCR text (or synchronous
`AI.toMarkdown()` text from an unlocked PDF), candidates are resolved and
verified again for redaction; loss of a password or of the `PDF_LOADER` binding
defers an existing OCR submission instead of uploading again. The first
upload's identity remains durable throughout that wait.

References: [LibPDF](https://github.com/LibPDF-js/core),
[pdf-lib encryption](https://github.com/Hopding/pdf-lib#encryption-handling),
[Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/getting-started/),
[custom limits](https://developers.cloudflare.com/dynamic-workers/usage/limits/),
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[zip.js custom core](https://gildas-lormeau.github.io/zip.js/api/).
