# ADR 0027: Call Claude without a stored key

Status: accepted (amended 2026-12-31; see
[Amendment (2026-12-31)](#amendment-2026-12-31)). The owner said on 2026-12-23
at 19:22 UTC to carry
[issue 520](https://github.com/risu729/fumi/issues/520) on from the prototype to
completion ("please carry on further, to completion"). The design below is an
agent choice within that. Implemented: production uses the binding, and the
stored key was deleted on 2026-12-26
([steps](../anthropic-federation.md#moving-production)).

Date: 2026-12-23

## Context

The classifier and link selection send the Worker secret
`ROUTING_ANTHROPIC_API_KEY`, which never expires and works from anywhere.
Cloudflare's federated credential binding, in beta since 2026-12-16, exchanges a
token that names the Worker for a short-lived one at Anthropic and adds it
outside the Worker. An offline prototype
([#632](https://github.com/risu729/fumi/pull/632)) found that both calls work
through it unchanged, and what a real use has to handle.

## Decision

- Fumi calls Claude through the binding, and the stored key is deleted once mail
  has been classified through it in production.
- The configuration names the credential. Neither is a fallback for the other: a
  wrong rule must show as such, and a forgotten key must not keep working
  unnoticed.
- The binding is tried in production, with synthetic content only, while mail
  still uses the key. A separate staging Worker would need its own service
  account and rule at Anthropic for the same three requests.
- The binding's documented refusals are recorded by their code. A classifier
  call that they stopped spends neither the budget nor an attempt.
- The identifiers of the organization, rule and workspace are a GitHub
  environment variable, like the other production identifiers. They are not
  secrets: without a token that Cloudflare signs for the fumi Worker they give
  no access. The public logs of the deployment show them.

## Alternatives considered

- **Keep the stored key:** nothing to build, but a leaked key works from
  anywhere until someone notices and revokes it.
- **Switch both calls at once:** one deployment fewer, but a wrong rule would
  hold real mail while it is found.
- **Fall back to the key when the binding fails:** no held mail, but the key
  would have to stay, and a broken rule would go unnoticed.

## Consequences

- There is no key to leak or rotate, and only the deployed fumi Worker can use
  the access.
- Classification also depends on Cloudflare's and Anthropic's token exchange,
  and on a feature in beta. When it is refused, mail is held as when Claude is
  unavailable, and classified later.
- After the key is deleted, going back needs a new key.
- A deleted and recreated Worker has another ID, and needs a new rule. A renamed
  one keeps its ID.

## Amendment (2026-12-31)

With production running exclusively on the `CLAUDE` federated credential binding
since 2026-12-25 and no stored key since 2026-12-26, the owner approved on
2026-12-31 at 20:15 UTC removing the retired `ROUTING_ANTHROPIC_API_KEY`
fallback, the `CLAUDE_CREDENTIAL` switch, and the temporary
`POST /api/admin/claude-credential/check` probe
([issue 795](https://github.com/risu729/fumi/issues/795)). `claudeFetch` now
uses `env.CLAUDE` directly and fails closed with `model_not_configured` when the
binding is absent.
