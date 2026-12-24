# Mail API activation

The native configuration declares `fumi.takuk.me`, a delivery-event consumer
and its dead-letter queue. These declarations and a passing build do not prove
that production resources or authentication are active. Keep account IDs,
sender addresses, grants and acceptance evidence outside Git.

## Prepare and deploy

Apply the catalog migrations and configure the secrets described in the
[agent mail API](agent-mail.md#authentication-and-sender-policy) before
deploying the new code. `API_ORIGIN` must be `https://fumi.takuk.me`, with no
trailing slash. `/mcp`, `/api/mail/*` and `/api/admin/gmail-import/*` must be
covered by the owner-only Access application; retain the Worker's JWT checks.
Keep Workers.dev and preview URLs disabled.

This hostname is the requested target configuration. Before changing the current
deployment, reconcile its Worker domain, Access application and protected paths,
and `API_ORIGIN` together. Verify denied anonymous access and authenticated MCP
at the new hostname. Editing configuration alone does not move an existing
endpoint or change secrets, DNS or Access policy.

Verify the intended sending domains are enabled and review current quotas.
Inspect existing Queues, consumers and subscriptions before creating anything;
reuse matching resources. Run these commands from the repository with its locked
tools and an already authorized operator identity.

## Queues and consumer

Create missing queues, with the same jurisdiction for both:

```sh
mise exec -- cf queues create --queue-name fumi-delivery-events-dlq
mise exec -- cf queues create --queue-name fumi-delivery-events
```

Keep the returned IDs private. After the new Worker code is deployed, create the
consumer only if one is absent. Set `DELIVERY_QUEUE_ID` to the verified main
queue ID in the operator's environment:

```sh
mise exec -- cf queues consumers create "$DELIVERY_QUEUE_ID" \
  --type worker --script-name fumi \
  --dead-letter-queue fumi-delivery-events-dlq \
  --settings-batch-size 10 --settings-max-retries 5
```

This targets `POST /accounts/{account}/queues/{queue}/consumers`; it does not
deploy unrelated triggers. Read back the consumer's Worker, batch size, retry
limit and DLQ. Do not attach fumi as the DLQ consumer: its handler intentionally
accepts only `fumi-delivery-events`. Inspect and recover DLQ records separately;
they are not retained indefinitely.

## Email Sending subscriptions

Create one subscription per enabled sending domain, even when both use the same
queue. Create a private temporary directory outside the checkout with
`subscription_dir=$(mktemp -d)`. Prepare
`$subscription_dir/delivery-subscription.json` with the verified zone ID, exact
sending domain and main queue ID replacing the uppercase values:

```json
{
  "name": "fumi-delivery-SENDING_DOMAIN",
  "enabled": true,
  "source": {
    "type": "email.sending",
    "zone_id": "ZONE_ID",
    "domain": "SENDING_DOMAIN"
  },
  "destination": {
    "type": "queues.queue",
    "queue_id": "DELIVERY_QUEUE_ID"
  },
  "events": [
    "message.delivered",
    "message.deferred",
    "message.bounced",
    "message.failed",
    "message.rejected",
    "message.complained"
  ]
}
```

```sh
mise exec -- cf queues subscriptions create --body "@$subscription_dir/delivery-subscription.json" --dry-run
mise exec -- cf queues subscriptions create --body "@$subscription_dir/delivery-subscription.json"
```

The endpoint is `POST /accounts/{account}/event_subscriptions/subscriptions`.
The pinned cf version's source flags omit `email.sending`; raw `--body` supports
the request. Subscription configuration uses `zone_id`, while delivered event
envelopes use `zoneId`. Read back the enabled subscription, source domain and
zone, queue ID and six event names. Repeat for the other sending domain.
Delete the temporary JSON and its directory after verification.

## Protected hostname and trigger synchronization

After the Access policy, secrets and code are ready, inspect the domain's DNS
and current Worker association. The native `worker.domains` configuration can be
applied with the full trigger command:

```sh
mise run build
mise exec -- cf workers triggers deploy --prebuilt --mode production --worker fumi --dry-run
mise exec -- cf workers triggers deploy --prebuilt --mode production --worker fumi
```

This synchronizes all configured trigger categories, including Cron, Workflows,
queue consumers and domains. A dry run does not prove remote configuration.
Review the complete desired configuration before using it. When applying only
the hostname, the targeted API is `PUT /accounts/{account}/workers/domains`,
with `hostname`, `service: "fumi"`, the verified `zone_id`, `enabled: true` and
`previews_enabled: false`. The pinned cf version does not expose a
`workers domains` command. Read back the hostname association and verify
unauthenticated access is blocked before owner testing. An existing Cloudflare
One/WARP owner session can authenticate a direct request without an explicit
token header. That request is not a negative authentication test; use a separate
genuinely unauthenticated context to check denial. Since 2026-11-23 the CI
deployment runs the same trigger synchronization after every production version
([ADR 0002](adr/0002-continuous-deployment.md)), so these declarations are
applied on each deploy. The commands above remain for a new environment or a
maintenance run outside CI.

## Owner login and acceptance

First reuse an existing owner Access session, including an accepted WARP
session, and verify the authenticated profile. A new login is unnecessary when
that works. Otherwise, the pinned cf CLI manages its cloudflared helper; a
separate executable on PATH is not required. Use the existing Access user policy
and complete the browser login as the owner. Quiet login suppresses JWT output:

```sh
mise exec -- cf access login --quiet https://fumi.takuk.me
mise exec -- cf access curl https://fumi.takuk.me/mcp -- \
  --request POST --header 'Content-Type: application/json' \
  --header 'Accept: application/json, text/event-stream' \
  --header 'MCP-Protocol-Version: 2026-07-28' --header 'MCP-Method: server/discover' \
  --data '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"fumi-owner-check","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

The endpoint [accepts only MCP 2026-07-28](agent-mail.md#mcp-version). For
`tools/list` or `tools/call`, change `method` and the `MCP-Method` header
together. A call also needs `params.name` with the tool, the same name in an
`MCP-Name` header, and `params.arguments`. Every request carries `_meta`.

`access curl` injects the application token. Do not print or copy it into logs
or create a service token for this interactive test. An allowed Access identity
still needs its server-side `MAIL_GRANTS` entry. Verify MCP discovery and
scoped tools, authenticated downloads, one authorized send and its received
copy, then provider-event projection. Signed MCP notifications are deferred; see
the
[roadmap](roadmap.md).

Email Sending events exclude Email Routing forwards, routing replies and
deliveries to verified routing recipients. Sending to the Gmail forwarding
destination may prove receipt while producing no delivery event. To validate
the Queue path, use an explicitly authorized controlled recipient outside that
category; correlate its provider message ID, queue event and catalog outcome.
Do not resend automatically to manufacture event evidence.

References:
[subscription source type](https://github.com/cloudflare/workers-sdk/blob/d434f33d2f7d85c07ac6381822461267891a8ef8/packages/wrangler/src/queues/subscription-types.ts),
[Email Sending events](https://developers.cloudflare.com/email-service/reference/event-subscriptions/),
[DLQ behavior](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/),
[native domains configuration](https://developers.cloudflare.com/cf/projects/config-explorer/#domains),
[domain API](https://developers.cloudflare.com/api/resources/workers/subresources/domains/methods/update/),
[interactive Access identity](https://developers.cloudflare.com/cloudflare-one/access-controls/authenticate-agents/).
