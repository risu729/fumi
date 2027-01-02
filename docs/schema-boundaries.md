# Library conventions and schema interoperability

Valibot is in use at fumi's boundaries ([in the code](#in-the-code)). The rest
of this page is the research of 2026-11-07 that selected it, before any of it
was built. Its evidence comes from public repository source and official
integration documentation.

## In the code

As of 2027-01-02 ([#767](https://github.com/risu729/fumi/issues/767)). The rule
is in [`AGENTS.md`](../AGENTS.md#check-external-input-with-valibot).

| What comes in                                       | Where its schema is                                                                                                                                                                                                                               |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP tool arguments                                  | [`src/mcp/mcp-schemas.ts`](../src/mcp/mcp-schemas.ts)                                                                                                                                                                                             |
| JSON bodies of HTTP requests                        | Beside the route, read by `jsonBody` in [`src/shared/http.ts`](../src/shared/http.ts). [SMS intake](../src/sms/sms-ingest.ts) reads its own, because the signature covers the bytes                                                               |
| Page tokens                                         | Beside each list, read by [`src/shared/page-token.ts`](../src/shared/page-token.ts)                                                                                                                                                               |
| Settings and secrets that hold JSON                 | Beside their reader, such as `MAIL_GRANTS` in [`src/shared/auth.ts`](../src/shared/auth.ts)                                                                                                                                                       |
| Delivery events of Cloudflare Email Sending         | [`src/outbound/outbound-events.ts`](../src/outbound/outbound-events.ts)                                                                                                                                                                           |
| Parameters of the processing Workflow               | [`src/processing/processing-jobs.ts`](../src/processing/processing-jobs.ts)                                                                                                                                                                       |
| Receipts and metadata of originals in R2            | [`receipt-schema.ts`](../src/catalog/receipt-schema.ts), [`gmail-provenance.ts`](../src/catalog/gmail-provenance.ts), [`pst-provenance.ts`](../src/catalog/pst-provenance.ts) and [`raw-metadata.ts`](../src/catalog/raw-metadata.ts) in `src/catalog/`; SMS in [`src/sms/sms-ingest.ts`](../src/sms/sms-ingest.ts) |
| Extracted bodies and sent messages in R2            | [`src/extraction/body-json.ts`](../src/extraction/body-json.ts), `readSentEnvelope` in [`src/outbound/outbound-input.ts`](../src/outbound/outbound-input.ts)                                                                                      |
| Answers of models, AI Search, Workers AI and owners | Beside each call, such as [`attachment-conversion-backends.ts`](../src/extraction/attachment-conversion-backends.ts) and [`plugin-offer.ts`](../src/routing/plugin-offer.ts)                                                                      |

A `*_json` column of D1 holds what fumi wrote after such a check, so its readers
may cast it.

Still checked by hand:

- On purpose, as no library is as strict: the SVG reader of BIMI logos, the DKIM
  parser, and the limits of the MIME parser.
- The JSON-LD of a mail in
  [`src/extraction/reservation.ts`](../src/extraction/reservation.ts), which
  takes what it can use of any shape.
- An outgoing message in
  [`src/outbound/outbound-input.ts`](../src/outbound/outbound-input.ts), whose
  checks depend on the sender's grant and on D1. The MCP tools check its shape
  with their schemas first.
- The input of the web client's server functions, in [`web/`](../web/mail.ts) or
  in the functions that they call.
- The answer of the isolated PDF parser, in
  [`attachment-conversion-pdf.ts`](../src/extraction/attachment-conversion-pdf.ts).
- Metadata of an original that is compared with a receipt or a catalog row that
  was already checked, such as `gmailRawMatches` in
  [`gmail-provenance.ts`](../src/catalog/gmail-provenance.ts).

## Findings for Fumi

The owner's current instruction selects **Valibot** and asks for
**Standard Schema at integration boundaries**. That is supported by a close
Pateat precedent, but it is not a uniform convention across every inspected
repository. Hono, the official MCP TypeScript SDK, AI SDK, and Workers-runtime
testing all have useful precedents. Keep their adoption separate from choosing
the schema authoring library.

Use Valibot to author Fumi's schemas, `StandardSchemaV1` for validation-capable
consumer interfaces, and Standard JSON Schema where an integration also needs a
model/tool/API description. Hono's `@hono/standard-validator` supports Valibot
directly. MCP v2 and AI SDK also need JSON Schema conversion; plain Standard
Schema validation alone does not supply it. A schema-library switch still
requires semantic compatibility tests for coercion, transforms, strict objects,
optional/default values, async validation, and generated JSON Schema.

## Public repository sample

Default-branch heads were freshly fetched. The sample deliberately includes two
close application repositories and three different public projects; it is not an
exhaustive inventory or evidence of a global personal preference. Manifest
entries below were checked against actual imports/configuration.

| Repository / inspected commit                                                                                                       | Installed and actually used                                                                                                                                                                                                                                                                                                                                       | Implication                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Pateat](https://github.com/risu729/pateat/tree/a9e96280b51f137422e0a867aec206eb4b28ba38)                                           | Hono 4.13.16; Valibot 1.5.0; `@hono/standard-validator` 0.4.1. Its validation wrapper invokes `sValidator`, catches failures, and returns fixed codes rather than echoing rejected input. Inference uses AI SDK 7.0.163, `@ai-sdk/valibot` 3.0.75, and `@valibot/to-json-schema` 1.8.0; `structured.ts` calls `valibotSchema`. Vitest/Playwright are test layers. | Closest direct precedent. Its wrapper's generic parameter is still `v.GenericSchema`, so copying it unchanged would retain Valibot-specific coupling at the wrapper boundary. |
| [Kogane](https://github.com/risu729/kogane/tree/88eeb21a72f3fae101810d5c099f1fd9d6eff354)                                           | App package uses Hono 4.13.16, official `@modelcontextprotocol/server` 2.4.0, and Zod 4.6.7. Hono routes and Zod operation/tool schemas are real code, not unused manifest entries. Workers tests use the Cloudflare Vitest plugin; pure suites also use Bun.                                                                                                     | Strong Hono/MCP/testing precedent; counterexample to an owner-wide Valibot-only claim.                                                                                        |
| [Kuebiko](https://github.com/risu729/kuebiko/tree/50869fde158b408bda01c6ca0c699382b9b6c0ba)                                         | Zod 4.6.7 imports in CLI, config and validation; Bun test imports. Shared `@risu729/tsconfigs` 3.0.1 and mise/hk tooling.                                                                                                                                                                                                                                         | CLI application context differs; another actual Zod use, not a reason to override Fumi's new selection.                                                                       |
| [github-notification-cleanup](https://github.com/risu729/github-notification-cleanup/tree/5ca3542b39ffb8df563773c54b181a18073f849a) | Octokit application dependencies; cf 1.0.0-beta.28, Wrangler 4.158.0, Vitest 5.1.0, Cloudflare Vitest plugin 1.6.0. Test config runs Workers/D1 migrations.                                                                                                                                                                                                       | Confirms Workers testing/build conventions in a smaller service. No schema-library preference established by its root manifest.                                               |
| [emulate](https://github.com/risu729/emulate/tree/c77cb73e7ab525c5260dd36c04c91a54a23e7e75)                                         | This project uses pnpm/Turbo, ESLint/Prettier and Vitest. Web docs-chat imports AI SDK `streamText`; manifest has `ai` ^6.0.116 and `@ai-sdk/react` ^3.0.118. Core's `Hono` class is a local HTTP compatibility layer based on Hono's design, not proof it imports the Hono package.                                                                              | Useful AI SDK usage evidence, but project-specific tooling should not be converted into a new global convention.                                                              |

Primary code pointers:

- Pateat:
  [API dependencies](https://github.com/risu729/pateat/blob/a9e96280b51f137422e0a867aec206eb4b28ba38/services/api/package.json),
  [boundary validator](https://github.com/risu729/pateat/blob/a9e96280b51f137422e0a867aec206eb4b28ba38/services/api/src/validation.ts),
  [inference dependencies](https://github.com/risu729/pateat/blob/a9e96280b51f137422e0a867aec206eb4b28ba38/packages/inference/package.json),
  [structured generation](https://github.com/risu729/pateat/blob/a9e96280b51f137422e0a867aec206eb4b28ba38/packages/inference/src/structured.ts),
  [development decisions](https://github.com/risu729/pateat/blob/a9e96280b51f137422e0a867aec206eb4b28ba38/docs/development.md).
- Kogane:
  [app manifest](https://github.com/risu729/kogane/blob/88eeb21a72f3fae101810d5c099f1fd9d6eff354/services/app/package.json),
  [Hono operations API](https://github.com/risu729/kogane/blob/88eeb21a72f3fae101810d5c099f1fd9d6eff354/services/app/src/ops-api.ts),
  [MCP adapter](https://github.com/risu729/kogane/blob/88eeb21a72f3fae101810d5c099f1fd9d6eff354/services/app/src/mcp.ts).
- Kuebiko:
  [manifest](https://github.com/risu729/kuebiko/blob/50869fde158b408bda01c6ca0c699382b9b6c0ba/package.json),
  [validation](https://github.com/risu729/kuebiko/blob/50869fde158b408bda01c6ca0c699382b9b6c0ba/src/validation.ts),
  [test example](https://github.com/risu729/kuebiko/blob/50869fde158b408bda01c6ca0c699382b9b6c0ba/src/config.test.ts).
- Notification cleanup:
  [manifest](https://github.com/risu729/github-notification-cleanup/blob/5ca3542b39ffb8df563773c54b181a18073f849a/package.json),
  [Workers tests](https://github.com/risu729/github-notification-cleanup/blob/5ca3542b39ffb8df563773c54b181a18073f849a/vitest.config.ts).
- Emulate:
  [root manifest](https://github.com/risu729/emulate/blob/c77cb73e7ab525c5260dd36c04c91a54a23e7e75/package.json),
  [web manifest](https://github.com/risu729/emulate/blob/c77cb73e7ab525c5260dd36c04c91a54a23e7e75/apps/web/package.json),
  [AI SDK call site](https://github.com/risu729/emulate/blob/c77cb73e7ab525c5260dd36c04c91a54a23e7e75/apps/web/app/api/docs-chat/route.ts),
  [local Hono-compatible implementation](https://github.com/risu729/emulate/blob/c77cb73e7ab525c5260dd36c04c91a54a23e7e75/packages/@emulators/core/src/http.ts).

## Official interoperability contracts

**Hono:** `sValidator('json', schema)` from `@hono/standard-validator` accepts
Valibot directly; its official guide demonstrates both Valibot and Zod with the
same middleware. Define Fumi's wrapper against Standard Schema rather than
importing Valibot-specific generic types. Preserve fixed public error responses
and keep raw validation input/issues out of logs.
[Hono validation guide](https://hono.dev/docs/guides/validation#standard-schema-validator-middleware).

**Standard Schema versus Standard JSON Schema:** `StandardSchemaV1` standardizes
validation, issue paths and input/output type inference; validation may be
asynchronous. `StandardJSONSchemaV1` separately supplies input/output JSON
Schema conversion. Valibot implements the first natively and provides the second
through `@valibot/to-json-schema`'s `toStandardJsonSchema`. The Valibot guide
also notes its standard validation path uses global configuration. Do not assume
every validation transform or refinement can be faithfully described as JSON
Schema.
[Specification](https://standardschema.dev/),
[JSON Schema specification](https://standardschema.dev/json-schema),
[Valibot integration](https://valibot.dev/guides/integrate-valibot/).

**MCP TypeScript SDK v2:** official examples use
`inputSchema: toStandardJsonSchema(v.object(...))`. The SDK derives the
advertised JSON Schema and uses Valibot to validate calls. Output schemas and
prompt argument schemas follow the same contract. This does not require making
Zod Fumi's schema authoring library; retain the necessary transitive
dependencies of the chosen SDK. Pin versions and test generated schemas and
transport on workerd before claiming compatibility.
[Official schema-library guide](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/advanced/schema-libraries.md).

**AI SDK:** its current schema implementation accepts Standard Schema but
requires JSON Schema conversion when constructing the provider schema; it throws
if conversion is absent and requests draft-07 input conversion. Therefore use a
Standard JSON Schema-capable wrapper, or isolate the documented
`@ai-sdk/valibot` helper in an adapter. `jsonSchema(document, { validate })` is
another explicit adapter path; omitting its optional validation is not
equivalent to a Valibot runtime validator. No model/API call was made to verify
a provider's accepted subset.
[Official implementation](https://github.com/vercel/ai/blob/main/packages/provider-utils/src/schema.ts),
[Valibot helper](https://ai-sdk.dev/docs/reference/ai-sdk-core/valibot-schema),
[JSON Schema helper](https://ai-sdk.dev/docs/reference/ai-sdk-core/json-schema).

## Selected integration policy

- Author schemas with Valibot, which replaced the earlier Zod-versus-Valibot
  proposal.
- Keep reusable validators and plugin adapters typed as Standard Schema
  consumers. Author concrete schemas with Valibot internally; do not wrap every
  internal parsing call merely to hide the library.
- For MCP/model integrations require both validation and JSON Schema conversion,
  or provide one narrow adapter. Test wire-schema equivalence against actual
  runtime acceptance; reject unsupported conversions rather than silently
  broadening validation.
- Standard Schema objects contain executable validation functions and are not a
  remotely portable plugin manifest. Remote owner plugins still publish
  authenticated, versioned declarative manifests/JSON Schema and execute
  privileged domain code in their own Workers. Fumi may use Standard Schema for
  its local adapter contract without evaluating arbitrary remote JavaScript.
- Keep Hono, MCP SDK, AI SDK/provider selection, deployment tooling and
  test-runtime adoption scoped to the feature that needs them. Existing usage is
  evidence of familiarity, not blanket approval or proof of production
  compatibility.
