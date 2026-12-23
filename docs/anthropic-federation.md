# Claude without a stored key

Offline prototype and evaluation of 2026-12-23 for
[issue 520](https://github.com/risu729/fumi/issues/520). Fumi's two Claude calls,
the [classifier](routing-policy.md) and
[link selection](link-downloads.md#implemented-model-selection), send the
`ROUTING_ANTHROPIC_API_KEY` secret. Cloudflare's
[federated credential binding for Anthropic](https://developers.cloudflare.com/workers/configuration/federated-credentials/anthropic/)
sends a short-lived token instead, which the Worker never sees.

**Result:** both calls work through a fake of the binding with the source code
unchanged, and every failure tried is held as today. Nothing was sent to
Cloudflare or Anthropic, so the real binding is untested. Production still uses
the key; a change needs a staging test and the owner's decision.

## What the binding does

As documented on 2026-12-23. The pages no longer say that the feature is in beta,
as the issue does, and state no price.

- The Worker calls `env.<BINDING>.fetch()` in place of `fetch()`. Cloudflare
  signs a token that names the Worker, exchanges it at Anthropic for a token of a
  service account, keeps that outside the Worker's memory and adds it to the
  request.
- It removes the caller's `Authorization` and `X-Api-Key` headers, sends only to
  `https://api.anthropic.com`, and refuses redirects and the organization and
  token paths.
- A refusal is
  [thrown as an `Error`](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-identity/#handle-errors)
  whose message starts with a code, such as `anthropic_exchange_denied` or
  `anthropic_unavailable`. An error that Claude's API answers is an ordinary
  response.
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
| Refused exchange, wrong configuration, wrong scope, exchange unavailable | One call, no retry in that run, no other provider. The classifier holds the message (`model_invalid_or_unavailable`) and link selection returns the same code |
| 302, 400, 401, 429 or 529 from the API | Held as `model_http_error`; the redirect is not followed |
| Deadlines (20 seconds; link selection's own) | Kept, if the binding obeys the request's `signal` |
| Daily budget and the switches | Unchanged: the binding is not called once either says no |
| Logs and D1 | Neither call logs. The stored failure is fumi's own code, without the binding's message |

Points an adoption has to handle:

1. **The key check comes first.** Both calls stop at `model_not_configured`
   without `ROUTING_ANTHROPIC_API_KEY`. The prototype sets the placeholder
   `binding`, which the binding would strip. An adoption should instead choose
   the credential by configuration: the binding when it is configured, else the
   key, never one after the other failed.
2. **A failed exchange spends budget.** The classifier reserves its call before
   the request and never returns it, so a refused exchange counts against
   `maxCallsPerDay` although Claude was not asked. After three attempts the
   message stays held under that policy. A wrong federation rule would therefore
   hold unresolved mail until it is fixed and could use up the day's calls.
3. **The cause is hidden.** Every refusal is stored as
   `model_invalid_or_unavailable`. Store the documented code (not the message)
   so a wrong rule can be told from an outage.
4. **The deadline depends on `signal`.** The documentation does not mention it,
   and gives 60 minutes for an API that does not answer. Test it in staging, or
   race the call with the deadline as `abortable` in `src/model-request.ts`
   does for reads.

## Toolchain

The installed `cf` 1.3.0 has `bindings.federatedCredential`, and `cf build` with
such a binding and synthetic IDs added to `cloudflare.config.ts` succeeds and
writes it to the Worker's configuration (tried on 2026-12-23 and reverted). Not
known: whether the deploy workflow's action and token accept the binding.

## Before a decision

Each step needs the owner.

1. Confirm the Admin role in the Anthropic organization and which workspace the
   present key belongs to.
2. In a staging Worker of its own, with its own service account and a federation
   rule limited to `worker:<its ID>` and the scope `workspace:inference`: call
   `GET /v1/models`, then both calls with synthetic content. Repeat the refusals
   by breaking the rule, and check the deadline and the logs. The inference calls
   are billed.
3. Decide. For: no long-lived key to leak or rotate, and access tied to one
   Worker. Against: classification then also depends on the token exchange, and
   the present key is already a Worker secret with one use.

If adopted: deploy the binding with the key still stored, watch real mail, and
delete the key only after that. Until then the rollback is a deploy without the
binding. The federation rule must name fumi's Worker exactly, without a trailing
`*`, so that no Preview matches.
