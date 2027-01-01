# Claude without a stored key

Fumi's two Claude calls, the [classifier](routing-policy.md) and
[link selection](link-downloads.md#implemented-model-selection), authenticate
exclusively through Cloudflare's
[federated credential binding for Anthropic](https://developers.cloudflare.com/workers/configuration/federated-credentials/anthropic/),
`CLAUDE`, which sends a short-lived token that the Worker never sees.

The owner decided on 2026-12-23 at 19:22 UTC to complete the move to the binding
([ADR 0027](adr/0027-call-claude-without-a-stored-key.md),
[issue 520](https://github.com/risu729/fumi/issues/520)). **Production uses the
binding since 2026-12-25 at 19:23 UTC and has no stored key since 2026-12-26.**
On 2026-12-31 at 20:15 UTC
([issue 795](https://github.com/risu729/fumi/issues/795)), the owner approved
removing the retired `ROUTING_ANTHROPIC_API_KEY` fallback, the
`CLAUDE_CREDENTIAL` switch, and the one-off
`/api/admin/claude-credential/check` probe route from the runtime.

## Configuration

- **`FUMI_ANTHROPIC_FEDERATION`**, a variable of the GitHub `production`
  environment, adds the `CLAUDE` binding to the build
  (`anthropic-federation-options.ts`). Its identifiers are not secrets, and the
  public deployment logs show them. Without it a build has no binding and the
  deployment stops; a malformed value fails every build:

  ```json
  {
    "organizationId": "00000000-0000-0000-0000-000000000000",
    "federationRuleId": "fdrl_01example",
    "workspaceId": "wrkspc_01example"
  }
  ```

- `claudeFetch` (`src/shared/claude-credential.ts`) wraps `env.CLAUDE` directly
  for both calls. Without the binding, calls stop at `model_not_configured`.

- **The federation rule** at Anthropic trusts Cloudflare's `/federated` issuer
  for exactly `worker:<ID of the fumi Worker>`, without a trailing `*`, so that
  no Preview matches, with the condition `claims.execution == "deployed"` and
  the scope `workspace:inference`. The workspace is the one of the key, so rate
  limits and billing stay where they are.

## Failures

A refusal of the binding is recorded as its documented code with `model_` before
it, never its message: `model_anthropic_exchange_denied`,
`model_anthropic_config_invalid`, `model_anthropic_scope_not_allowed`,
`model_anthropic_path_not_allowed`, `model_anthropic_host_not_allowed`,
`model_anthropic_unavailable`, `model_authorization_error`, and
`model_credential_internal_error` for Cloudflare's `Internal error`. Anything
else is `model_invalid_or_unavailable`, as before.

- **Classifier:** the message is held. Because Claude was not asked, neither the
  day's budget nor one of the message's three attempts is spent, so it is
  classified once the rule works again; the wait of 15 minutes between attempts
  stays. From an hour after the first refusal the mail is instead
  [notified as a failure](routing-policy.md#mail-the-classifier-cannot-judge).
  Between them the mail list and the tools can show `model_attempt_held`; the
  refusal's code stays in the classification's row and, for mail, in the counts
  of `GET /api/admin/routing/policy/status`. After
  `model_credential_internal_error` both are spent, since the request may have
  been sent.
- **Link selection:** the Workflow step makes up to three calls. After that the
  links of that mail are not selected again, and files of mail received while
  the rule is wrong are not downloaded.
- **Deadline:** Cloudflare's documentation says nothing about `signal`, so
  `claudeFetch` ends the wait itself at the caller's deadline.

## Moving production

1. Done on 2026-12-25: create the rule and the service account at Anthropic, and
   set `FUMI_ANTHROPIC_FEDERATION`. Both are in risu729/infra's OpenTofu. The
   service account must be a member of the workspace, unless that is the default
   one; otherwise the exchange is denied.
2. Done on 2026-12-25: deploy while mail still uses the key (19:06 UTC), and run
   the temporary `POST /api/admin/claude-credential/check` probe (19:09 UTC). It
   answered `models` with 200 in 489 ms, `selection` with one link in 618 ms,
   and `deadline` with `timeout`.
3. Done on 2026-12-25 at 19:23 UTC: set `CLAUDE_CREDENTIAL` to `binding` and
   deploy. Until step 4, mail that arrived afterwards was classified without a
   failure.
4. Done on 2026-12-26 at 07:25 UTC, after the owner approved it: delete
   `ROUTING_ANTHROPIC_API_KEY` from the Worker. The GitHub `production`
   environment did not have it. The owner deletes the key itself in the Claude
   Console, which agents cannot operate.
5. Done on 2026-12-31 at 20:15 UTC
   ([issue 795](https://github.com/risu729/fumi/issues/795)): remove the unused
   `ROUTING_ANTHROPIC_API_KEY` code path, the `CLAUDE_CREDENTIAL` switch, and
   `/api/admin/claude-credential/check` from the Worker.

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

## Tests

[`test/anthropic-federation.test.ts`](../test/anthropic-federation.test.ts) runs
both calls with a fake binding that follows the points above: the expected
Anthropic requests, every refusal, HTTP errors, the deadline of a binding that
ignores `signal`, the budget, and missing-binding behavior. The real binding
cannot be called from a local test.
