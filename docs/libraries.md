# Library and service evaluation

Status: selected decisions and proposals checked against primary sources on
2026-11-07. Valibot, Cloudflare Email Sending and CEL are selected for later
stages. The initial R2/Gmail handler uses native platform APIs with no
third-party application dependencies; the cf build and Workers runtime tests are
installed.

## Installed foundation

Bun 1.4.4, Node 26.13.0, mise tasks/lockfile, hk 2.11.1 with
[repo-checks v3.1.0](https://github.com/risu729/repo-checks/tree/v3.1.0),
TypeScript 7.0.2,
[@risu729/tsconfigs 3.0.1](https://github.com/risu729/tsconfigs), Oxlint 1.91.0,
Oxfmt 0.75.0, shared
[Renovate configuration](https://github.com/risu729/renovate-config/tree/3.23.0).
The task graph and pinned actions follow
[pateat](https://github.com/risu729/pateat/blob/b5da8bc93903323478b04cb94c12b12ad28dbc65/mise.toml)
and
[kogane](https://github.com/risu729/kogane/blob/02a915ac67bb28412e1294fe531ea4c4ba121089/mise.toml).
Bun installs are selected for this small package, as in Kogane; Pateat's aube
installer and monorepo-specific checks are not copied.

## Runtime stack

| Area                      | First candidate                   | Why / adoption gate                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workers toolchain         | `cf` and native configuration     | Installed: cf 1.0.0-rc.2 with native TypeScript configuration, following Pateat. See [cf agents guide](https://developers.cloudflare.com/cf/agents/).                                                                                                                                                                                                        |
| Runtime tests             | Vitest + Cloudflare Vitest plugin | Installed: Vitest 5.1.1 and Cloudflare Vitest plugin 1.8.5 exercise the handler and R2 in the Workers runtime. SMTP forwarding acceptance is verified separately. [Testing guide](https://developers.cloudflare.com/workers/testing/vitest-integration/).                                                                                                       |
| MIME                      | `postal-mime`                     | Installed: `postal-mime@4.2.1` for bounded Workflow body/attachment decoding; see [MIME extraction](mime-extraction.md). [Upstream](https://github.com/postalsys/postal-mime).                                                                                                                                                                                                          |
| HTTP API                  | Hono + @hono/standard-validator   | Installed: `hono` 5.0.7 routes `src/http/http.ts` (owner, 2026-12-11 03:14 and 04:19 UTC, [ADR 0013](adr/0013-web-client-server-rendering-and-libraries.md)); paths match the URL path without percent-decoding, and a HEAD request gets the status and headers without a body. Each area's routes are a Hono app, with the checks they share in `src/shared/http.ts` ([#766](https://github.com/risu729/fumi/issues/766)). `TrieRouter` stays: `RegExpRouter` refuses a parameter pattern beside a catch-all (checked with 5.0.7). `@hono/standard-validator` is selected, not installed: no route validates input through Hono yet. Follow the current Pateat pattern with a schema-neutral wrapper. Keep native email/queue handlers separate. [Integration policy](schema-boundaries.md). |
| Runtime schemas           | Valibot + Standard Schema         | Selected: Valibot authoring, Standard Schema validation boundaries, and explicit Standard JSON Schema conversion for MCP/model APIs. [Integration policy](schema-boundaries.md).                                                                                                                                                                                |
| Claude/GPT abstraction    | Vercel AI SDK                     | Useful when both providers are required; direct provider SDKs remain a smaller alternative. Check the pinned version's structured-output API and budgets. [Official docs](https://ai-sdk.dev/docs/introduction).                                                                                                                                                |
| MCP                       | `@modelcontextprotocol/server`    | Current v2 server package and Streamable HTTP. Avoid starting on the old v1 `@modelcontextprotocol/sdk` line. Optional Cloudflare transport adapter, no DO solely for stateless tools. [SDK](https://github.com/modelcontextprotocol/typescript-sdk), [Workers transport](https://developers.cloudflare.com/agents/model-context-protocol/protocol/transport/). |
| Search                    | AI Search hybrid baseline         | Evaluate exact-match filters, Japanese tokenization, attachment coverage, freshness and costs before selection. [Limits](https://developers.cloudflare.com/ai-search/platform/limits-pricing/).                                                                                                                                                                 |
| Custom search alternative | D1 FTS5 + Vectorize               | More control, more indexing/ranking maintenance. [D1 indexes](https://developers.cloudflare.com/d1/best-practices/use-indexes/), [Vectorize limits](https://developers.cloudflare.com/vectorize/platform/limits/).                                                                                                                                              |
| State and background work | D1 + R2 + Workflows               | Long-lived state, immutable bytes and durable execution respectively. Catalog-stage Workflows is implemented; see [processing Workflows](processing-workflows.md). Queues remain optional for throttling; DO requires a specific coordination need. |
| BIMI certificates         | `pkijs` + `asn1js`                | Installed: `pkijs` 4.0.1 and `asn1js` 4.1.0 parse mark certificates, CRLs and the RFC 3709 logotype extension and check signatures with WebCrypto ([BIMI logos](bimi.md), [ADR 0018](adr/0018-show-bimi-logos-verified-by-fumi.md)). Chosen over `@peculiar/x509`, whose path builder checks no dates, constraints, usage or revocation and which needs a global `Reflect` polyfill; fumi writes those checks itself. |
| BIMI logo drawing         | `@resvg/resvg-wasm`               | Installed: 2.6.2 draws a checked SVG Tiny PS logo into a PNG on the Worker, so only PNG is served (ADR 0018). Its WebAssembly (2.4 MB, about 0.95 MB compressed) is imported as a module; the Worker upload was 2.3 MB compressed with it (2026-12-12). |

## Web client

Selected by the owner on 2026-12-11
([ADR 0013](adr/0013-web-client-server-rendering-and-libraries.md)). Installed
so far: `hono`, React, TanStack Start and Router, Tailwind CSS, `lucide-react`,
`@block65/webcrypto-web-push`, `pdfjs-dist`, the two fonts and Playwright, at
the versions below; [web client](web-client.md) says what they do today. The
other rows are npm `latest` on 2026-12-11, and the installing PR pins what is
current then.

| Area | Selected | Version | Role |
| --- | --- | --- | --- |
| UI framework | React | `react` 19.3.1, `@vitejs/plugin-react` 6.3.1 | Rendered on the Worker for the first response, then in the browser |
| Server rendering, routing, typed calls | TanStack Start and TanStack Router | `@tanstack/react-start` 1.170.1, `@tanstack/react-router` 1.171.0 | Runs inside the existing Worker entry behind the Access JWT check. Server functions call fumi's own code. Search parameters are validated with Valibot |
| HTTP layer | Hono | `hono` 5.0.1, `@hono/standard-validator` 0.4.1 | Routes `/mcp`, `/api/*` and the mail HTML route, and hands other requests to Start |
| Components | shadcn/ui on Base UI | `shadcn` CLI 4.24.1, `@base-ui/react` 1.9.0, `class-variance-authority` 0.7.1, `clsx`, `tailwind-merge` 3.7.3, `tw-animate-css` 1.4.0 | Component source is copied into the repository and updated by hand |
| Styling | Tailwind CSS | `tailwindcss` 4.3.5, `@tailwindcss/vite` 4.3.5 | Colours, type and spacing as CSS variables; light and dark by `prefers-color-scheme` |
| Icons, toasts | Lucide, Sonner | `lucide-react` 1.90.0, `sonner` 2.0.8 | Icons are imported one module each (`lucide-react/icons/<name>`): the main entry loads every icon |
| Fonts | IBM Plex Sans and Mono (OFL-1.1) | `@fontsource-variable/ibm-plex-sans` 5.3.1, `@fontsource/ibm-plex-mono` 5.3.2 | The Latin files alone, copied into the build and served by fumi, as the page's policy allows no other font host ([ADR 0030](adr/0030-redesign-the-web-client.md)) |
| Mail HTML | `HTMLRewriter` | built into Workers | Allow-list cleaning on the Worker; shown in a sandboxed frame with its own policy |
| PDF attachments | PDF.js | `pdfjs-dist` 6.5.438 | Draws a mail's PDF attachments on canvases in the page, loaded only for such a mail; its data files are copied into the build by `vite.config.ts` (owner, 2026-12-11 15:16 UTC) |
| Web Push sending | `@block65/webcrypto-web-push` | 2.0.0 | Web Crypto only; `web-push` depends on Node-only packages |
| Installable app | hand-written manifest and service worker | no library | `push` and `notificationclick` only; no `vite-plugin-pwa` |
| UI checks | Playwright | `playwright` 1.66.0 | Screenshots at 412 × 915 and 1440 × 900, light and dark, with synthetic fixtures (`mise run test:screens`); the library without the `@playwright/test` runner, because the check is one Node script |
| Lint | Oxlint `react` and `jsx-a11y` plugins | installed Oxlint | |

Added only if a screen needs it: TanStack Query (`@tanstack/react-query` 5.108.7
with `@tanstack/react-router-ssr-query` 1.167.3) for "load 50 more" paging. Not
used: a state library, a form library, a rich-text editor, a date library, list
virtualization, a translation library.

## Rule language

**CEL is the Google-origin library/language family.** Google moved the official
repositories to `cel-expr` in June 2026. Its listed official implementations are
Go/C++/C/Java/Python; this review did not establish an official Google TS
runtime. Buf's ECMAScript package below is an independent implementation, not
Google's TypeScript SDK.
[Google announcement](https://opensource.googleblog.com/2026/06/cel-finds-a-new-home-at-githubcomcel-expr.html),
[official implementations](https://cel.dev/reference/api-reference).

**CEL is selected, subject to a review before routing implementation.** The
language choice is provisional until the evaluator, supported subset, resource
limits and owner-plugin contract pass the gates below. No CEL runtime is
installed in the initial R2 sink. It expresses typed predicates with familiar
operators and separates matching from privileged actions. A manifest can carry
an upstream-owned expression such as this synthetic candidate selector:

```text
mail.kind == "authentication_code" && mail.recipient_group == "demo-account"
```

This only selects a plugin candidate. It does not prove the code was requested,
authorize a destination or cause an action; the owner validates current state.

| Language                                             | Strength                                            | Trade-off                                                                                             |
| ---------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [CEL](https://github.com/cel-expr/cel-spec)          | Readable predicates, types, useful policy ecosystem | JS implementation conformance and evaluation limits need verification                                 |
| [Sieve](https://www.rfc-editor.org/rfc/rfc5228.html) | Standard language specifically for mail filtering   | Worker/plugin/model flows need extensions; consider if mail-server interoperability becomes important |
| [JSON Logic](https://jsonlogic.com/)                 | JSON AST works well with a future visual editor     | Verbose to author; coercion/typing semantics need care                                                |

Spike [@bufbuild/cel](https://github.com/bufbuild/cel-es) first, compare
[@marcbachmann/cel-js](https://github.com/marcbachmann/cel-js) for size and
runtime compatibility. CEL as a language does not guarantee any particular JS
engine is safe, conformant or cost-metered. Verify the used subset, no dynamic
code/native addons, bounded AST/input/comprehension/regex evaluation, prototype
escape resistance, startup/bundle size and Workers CPU. Pin the evaluator
version with the adopted manifest. Do not run arbitrary plugin JS in fumi. An
official Go runtime would require another execution strategy; do not add a
server just for predicates. WASM would be a separate evaluated option, not a
presumed drop-in.

## Outbound and mailbox reuse

Cloudflare Email Sending's native binding is selected; see
[outbound MCP](outbound-mcp.md). Historical Gmail SENT backfill is included;
ongoing Gmail SENT capture was dropped (owner, 2026-11-29 15:35 UTC). For
mailbox and UI reuse rather than individual backend libraries, see
[existing projects](existing-projects.md) and
[maintained UI options](web-client-options.md).

## Schema boundaries and attachment representations

Use Valibot internally and Standard Schema at reusable validation boundaries.
Hono's standard validator accepts Valibot directly; MCP and model APIs also need
JSON Schema conversion. This keeps integrations replaceable without pretending
all library semantics are identical.
[Schema policy, where each schema is, and the evidence](schema-boundaries.md).

Attachment RAG does not require fumi to turn every file into `.txt`. Supported
objects can use managed conversion/OCR, and visual retrieval can use image
representations. Keep originals and retrieval derivatives distinct.
[Attachment retrieval design](attachment-retrieval.md).

## Encrypted attachments

Implementation update, 2026-11-12: `@zip.js/zip.js` 2.24.0 is pinned and tested
with native streams, AES and ZipCrypto in local workerd, without browser workers
or WASM. `@libpdf/core` 0.5.3 is pinned only inside a build-time bundled Dynamic
Worker with no network/bindings, bounded input/output and fixed resource limits.
It does not execute in the archive isolate. Synthetic compressed AES-256
fixtures, authentication failures and structure/resource failures are covered;
hosted limit acceptance and real-document activation remain separate. See
[conversion limits and activation](attachment-conversion.md).

| Format                 | Candidate                                                                 | Gate                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| ZIP (AES / ZipCrypto)  | [@zip.js/zip.js](https://gildas-lormeau.github.io/zip.js/)                | Disable browser Web Worker assumptions; verify Workers runtime, integrity validation, expansion/path limits and non-ASCII passwords |
| Encrypted PDF          | [@libpdf/core](https://github.com/LibPDF-js/core)                         | Beta candidate with encryption support; validate compatibility, memory use, malformed files and decrypted output preservation       |
| PDF preview/extraction | [PDF.js](https://mozilla.github.io/pdf.js/api/draft/module-pdfjsLib.html) | Password-aware reading is different from producing an unencrypted archival derivative                                               |

[pdf-lib explicitly does not decrypt](https://github.com/Hopding/pdf-lib#encryption-handling);
`ignoreEncryption` is not a solution. Native qpdf cannot run directly inside an
isolate; a WASM port would require its own audit. Do not promise universal
Office, RAR, PDF or OCR support within Workers before measuring it.

## Minimum experiments before adopting runtime dependencies

1. Gmail forwarding plus byte-preserved R2 capture, including partial failures.
2. MIME stress corpus and attachment size/CPU/memory measurements in Workers.
3. CEL subset tests and plugin replay with side effects disabled.
4. Hybrid versus DecisionRAG retrieval on cited bilingual evidence.
5. Classifier schema failures, prompt injection, provider errors and cost
   ceilings.
6. Encrypted ZIP/PDF corpus: wrong passwords, corrupt files, nested archives,
   bombs, Unicode passwords and high-memory documents.

Production observations and real-mail fixtures remain private. Public examples
and tests use synthetic data only.
