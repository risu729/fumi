# Claude without a stored key

Offline prototype and evaluation of 2026-12-23 for
[issue 520](https://github.com/risu729/fumi/issues/520). Fumi's two Claude
calls, the [classifier](routing-policy.md) and
[link selection](link-downloads.md#implemented-model-selection), send the
`ROUTING_ANTHROPIC_API_KEY` secret. Cloudflare's
[federated credential binding for Anthropic](https://developers.cloudflare.com/workers/configuration/federated-credentials/anthropic/)
sends a short-lived token instead, which the Worker never sees.

**Result:** both calls work through a fake of the binding with the source code
unchanged, and every failure tried is held as today. Nothing was sent to
Cloudflare or Anthropic, so the real binding is untested. Production still uses
the key. The binding is in beta and an adoption has five points to handle, so
there is no hurry: a staging test comes first, then the owner's decision.

## What the binding does

As documented on 2026-12-23. The binding has been
[in beta since 2026-12-16](https://developers.cloudflare.com/changelog/post/2026-12-16-federated-credential-bindings/);
the pages state no price.

- The Worker calls `env.<BINDING>.fetch()` in place of `fetch()`. Cloudflare
  signs a token that names the Worker, exchanges it at Anthropic for a token of
  a service account, keeps that outside the Worker's memory and adds it to the
  request.
- It removes the caller's `Authorization` and `X-Api-Key` headers, sends only to
  `https://api.anthropic.com`, and refuses redirects and the organization and
  token paths.
- A refusal is
  [thrown as an `Error`](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-identity/#handle-errors)
  whose message starts with a code, such as `anthropic_exchange_denied` or
  `anthropic_unavailable`, or is `authorization_error` or
  `Internal error (reference: <id>)`. An error that Claude's API answers is an
  ordinary response.
- A federated token has its
  [workspace's rate limits and usage](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation),
  as an API key does, so billing does not move when the workspace is the key's.
- There is no local signer. A test injects a fake.

## What the prototype checks

[`test/anthropic-federation.test.ts`](../test/anthropic-federation.test.ts) runs
the real `resolveRoutingPolicy` and `selectLinkDownloads` with a fake binding
that follows the points above, in the ordinary test suite.

| Question | Result |
| --- | --- |
| Is the request the same? | Yes: same address, body and `anthropic-version`; only the credential differs |
| Refused exchange, wrong configuration, wrong scope, exchange unavailable, internal error | One call, no retry in the function itself, no other provider. The classifier holds the message (`model_invalid_or_unavailable`) and link selection returns the same code |
| 302, 400, 401, 429 or 529 from the API | Held as `model_http_error`; the request asks for `redirect: "manual"` |
| Deadlines (20 seconds; link selection's own) | Kept, if the binding obeys the request's `signal` |
| The classifier's daily budget, and both switches | Unchanged: the binding is not called once either says no. Link selection has [no daily cap](link-downloads.md#implemented-model-selection), with a key or without |
| Logs and D1 | Neither call logs. The stored failure is fumi's own code, without the binding's message |

Points an adoption has to handle:

1. **The key check comes first.** Both calls stop at `model_not_configured`
   without `ROUTING_ANTHROPIC_API_KEY`, and their callers in production pass no
   `fetch`. The prototype passes both, with the placeholder `binding` as the
   key. An adoption should instead choose the credential by configuration: the
   binding when it is configured, else the key, never one after the other
   failed.
2. **The binding must be wrapped.** `src/model-request.ts` calls the `fetch` it
   is given as a plain function. Workers bindings refuse that with
   `Illegal invocation`, which would be stored as if Claude were unavailable.
   Pass `(input, init) => env.CLAUDE.fetch(input, init)`, as Cloudflare's
   example does.
3. **A wrong rule costs more than the time it is wrong.**
   - The classifier reserves its call before the request and never returns it,
     so each refusal counts against `maxCallsPerDay` although Claude was not
     asked. After three attempts, at least 15 minutes apart, a message stays
     `model_attempt_held` even once the rule is fixed, until the policy or the
     message's extraction changes. Recovery is a new policy version, or the
     owner handling those messages.
   - Link selection throws, so its Workflow step makes up to three calls. After
     that the links are not selected again, and those of mail received meanwhile
     are not downloaded.
4. **The cause is hidden.** Every refusal is stored as
   `model_invalid_or_unavailable`. Store the documented codes from a fixed list,
   with one code for anything else and never the message, so a wrong rule can be
   told from an outage.
5. **The deadline depends on `signal`.** The documentation does not mention it.
   It gives five seconds for the exchange and 60 minutes for an API that does
   not answer. Test it in staging, or race the call with the deadline as
   `abortable` in `src/model-request.ts` does for reads.

## Toolchain

The installed `cf` 1.3.0 has `bindings.federatedCredential`, and `cf build` with
such a binding and synthetic IDs added to `cloudflare.config.ts` succeeds and
writes it to the Worker's configuration (tried on 2026-12-23 and reverted). Not
known: whether the deploy workflow's action and token accept the binding. A
Worker with it gets no version URLs, which fumi has turned off anyway.

## Before a decision

Each step needs the owner.

1. Confirm the Admin role in the Anthropic organization and which workspace the
   present key belongs to. In a workspace other than the default one, the
   service account must be a member, or exchanges fail with a 401 that gives no
   reason.
2. In a staging Worker of its own, with its own service account and a federation
   rule limited to `worker:<its ID>`, the scope `workspace:inference`,
   Cloudflare's `/federated` issuer and `claims.execution == "deployed"`: call
   `GET /v1/models`, then both calls with synthetic content. Repeat the refusals
   by breaking the rule, and check the deadline and the logs. The inference
   calls are billed.
3. Decide. For: no long-lived key to leak or rotate, and access tied to one
   Worker. Against: the binding is in beta, classification then also depends on
   the token exchange, and a wrong rule leaves messages to recover (point 3).

If adopted: deploy the binding with the key still stored, watch real mail, and
delete the key only after that. Until then the rollback is a deploy without the
binding. The same secret also serves the administrator's model comparison
(`src/link-selection-compare.ts`), which has to move too before the key goes.
Fumi's rule must name its Worker exactly, without a trailing `*`, so that no
Preview matches.
