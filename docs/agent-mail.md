# Agent mail API

Status: authenticated production MCP reads, sends, replies, Gmail receipt and
provider delivery-event projection were verified on 2026-11-11. Private
acceptance evidence is retained outside this repository. Draft MCP Events was
removed on 2026-12-31 ([#790](https://github.com/risu729/fumi/issues/790);
re-introduction blocked in [#789](https://github.com/risu729/fumi/issues/789)).
Historical Gmail import uses Google Takeout ([historical Gmail
import](gmail-import.md)); the earlier `/api/admin/gmail-import/*` OAuth and
connector transports were retired on 2026-12-31
([#792](https://github.com/risu729/fumi/issues/792)). No UI is required.

## Authentication and sender policy

`/mcp` is a stateless Streamable HTTP MCP endpoint. `/api/mail/*` downloads and
`/api/admin/*` operator actions use the same authentication.
Cloudflare Access must front these paths. The Worker
verifies the RS256 assertion signature, issuer, application audience and expiry;
it never accepts an identity from mail or request arguments. Configure Access
Managed OAuth separately for clients that need OAuth discovery and login.

Three paths are exceptions ([paths without Access](#paths-without-access)).

### Paths without Access

Access bypasses exactly these paths, and the Worker answers them, and nothing
else, without the Access assertion. This section is the one list of them; the
ADRs hold why each exists.

| Path | Only credential | What it gives | Decided in |
| --- | --- | --- | --- |
| `PUT /api/uploads/<attachment_id>` | `X-Fumi-Upload-Token` from `create_attachment_upload`: 15 minutes, one stored file, ended by 5 counted failures | Stages one file with the size and SHA-256 declared before ([details](#uploading-attachment-bytes)) | [ADR 0009](adr/0009-attachment-upload-target.md) |
| `GET /api/downloads/<download_id>` | `X-Fumi-Download-Token` from `create_attachment_download`: 5 minutes, one GET, no retry | Reads one file of a mail ([details](#downloading-attachment-bytes)) | [ADR 0028](adr/0028-attachment-download-target.md) |
| `POST /api/sms/ingest` | `X-Signature`, the phone's HMAC-SHA256 over the body and `X-Timestamp`, within 5 minutes of the Worker's clock | Adds one SMS, from a listed device ([details](sms.md#ingest-contract)) | [ADR 0010](adr/0010-sms-from-the-owners-phone.md) |

- **Access.**
  [`access-fumi.tf`](https://github.com/risu729/infra/blob/main/cloudflare/access-fumi.tf)
  in risu729/infra has one Access application with a Bypass policy for each
  path. It covers the path's subpaths too, which the Worker answers with 404.
- **Rate limit.** One rule of the zone,
  [`rules-takuk-me-rate-limit.tf`](https://github.com/risu729/infra/blob/main/cloudflare/rules-takuk-me-rate-limit.tf),
  covers all three together: it blocks an IP address for 10 seconds after 10
  requests in 10 seconds, counted per Cloudflare data center. The zone's plan
  allows only one such rule, so a new path goes into its expression.
- **Worker.** The request must target `API_ORIGIN` without a foreign `Origin`
  header. Every check that needs no storage comes before the first read of D1 or
  R2. A refused token does not say why: an unknown, expired or used target and a
  wrong token all get the same 404. The two file transfers share these checks in
  [`src/shared/transfer-target.ts`](../src/shared/transfer-target.ts), which
  also checks the grant of the principal that created the target again.
- **A new path** needs, before it is merged: the owner's approval, recorded in
  an ADR; a credential that is checked before any storage is read and that gives
  one narrow thing; its row in this table; its entry in `WITHOUT_JWT` in
  [`test/http-architecture.test.ts`](../test/http-architecture.test.ts), which
  fails for any other route without the sign-in; a review of its security by an
  independent subagent; and the Bypass application and the rate limit in
  risu729/infra, for that path only.

### MCP version

`/mcp` supports only MCP 2026-07-28, as the
[handbook](https://github.com/risu729/handbook/blob/main/development/mcp-version.md)
asks. A JSON-RPC request in an older version, or with no version, gets HTTP 400
with the error code `-32022` and `supported: ["2026-07-28"]`. The version a
client uses with the MCP Portal does not matter here, because the
[Portal chooses the version for each side separately](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/#transport).

Evidence from the Worker's request logs, 2026-12-17 to 2026-12-24 UTC, before
older versions were refused
([#627](https://github.com/risu729/fumi/issues/627)): about 10,000 requests to
`/mcp`. All that came through the Portal used 2026-07-28, whichever client was
behind it. The other 74 look like `fetch` calls by hand from a signed-in browser
tab on 2026-12-24, 20 with 2025-06-18 and 54 with no version. No client
connected directly. Any client that later connects directly must use 2026-07-28.

Server secrets ([how to set one](repository-conventions.md#worker-secrets)):

| Name | Value |
| --- | --- |
| `ACCESS_ISSUER` | Exact `https://<team>.cloudflareaccess.com` issuer |
| `ACCESS_AUDIENCE` | The Access application's audience |
| `API_ORIGIN` | Exact HTTPS origin, without a trailing slash |
| `MAIL_GRANTS` | JSON object from principal IDs to grants |
| `WEB_PUSH_VAPID` | Optional VAPID key pair for the web client's [notifications](web-client.md#notifications) |

Principal IDs are `user:<verified sub>` or `service:<verified common_name>`. An
unlisted principal has no access. Grants contain `scopes`, `fromAddresses` and
optional `fromDomains`; every field is validated. The scopes are `mail:read`,
`mail:draft`, `mail:send`, `mail:import`, `mail:routing` and `mail:state`
([mail state](mail-state.md#changing-it)). To retire a scope, accept and strip
it first, remove it from the production `MAIL_GRANTS` next, and only then stop
accepting it, as [#877](https://github.com/risu729/fumi/issues/877) did for
`mail:events`, `sms:read` and `mail:routing:write`. `mail:import` grants the
operator archive-repair and processing-retry routes (`/api/admin/archive/*`).
`mail:routing` is the operator scope for the `/api/admin/routing/*` routes,
including activation, and for the routing tools below, which read and change the
rules and the classifier policy; it grants no mail read or send. Without it,
`mail:read` still shows the [outcome of each live mail](web-client.md#outcome)
in the web client's list: whether it was notified, the deciding rule's label or
ID or the classifier's reason code, the category and the owner plugin's ID, but
no rule's expression and no policy text (owner, 2026-12-09 16:44 UTC). The MCP
tool `read_messages` returns the same outcome as `routing_outcome` to any
`mail:read` principal, service principals included (2026-12-11, with the owner's
ask that the MCP read show what the mail page shows). No client is limited to
reading the rules. Such a limit would be a scope here, never a tool turned off
in the MCP Portal
([ADR 0020](adr/0020-live-routing-configuration-in-d1.md#amendment-2027-01-02-no-limits-in-the-mcp-portal)).
`mail:read` also reads the [SMS](sms.md) of the owner's phone, with the last SMS
time in `get_profile`. An SMS has the same `routing_outcome` as a mail (since
2026-12-28). `mail:state` adds `set_mail_state` to `mail:read`
([mail state](mail-state.md)), for mail and SMS alike. Deploy a release that
knows a new scope before adding it to `MAIL_GRANTS`: the whole secret is
validated at once, so a scope the running code does not know makes every
principal's grant fail. A domain grant permits any local part at that exact
domain, without permitting its subdomains or unrelated addresses. The provider
must also have verified the sending domain.

This is one owner's mailbox: `mail:read` permits all inbound and sent records,
and drafts, staged attachments and scheduled sends are shared by every principal
with the scope for them, whoever made them
([one mailbox](outbound-mcp.md#one-mailbox-each-principals-own-grant)). Sending
stays limited to the acting principal's own addresses. Scope checks run on the
server even if a caller bypasses tool discovery. Missing or malformed grants
fail closed. Requests and downloads are uncacheable; HTML is downloaded as
opaque content and never rendered. Both hold for `/mcp` and `/api/mail/*`; the
[web client](web-client.md) has its own pages, caches its own script and style
files, and renders a mail's HTML after cleaning it, in a frame that runs no
scripts, with its remote images fetched by the Worker and cached on the device
for a day ([mail HTML](web-client.md#mail-html)). A `/api/mail/*` download that
does not exist answers HTTP 404 with `{"error":{"code":"mail_unavailable"}}`. A
caller without `mail:read` gets HTTP 403 with `{"error":{"code":"forbidden"}}`
for every path there, whether or not the message exists.

An MCP tool and an HTTP route name the scopes they need in the same form, a
`ScopePolicy` of [`src/shared/principal.ts`](../src/shared/principal.ts):
`{ all: ["mail:read"], any: ["mail:draft", "mail:send"] }` is every scope of
`all` and at least one of `any`. Each tool has one in its entry in
[`src/mcp/`](../src/mcp/), but for `get_profile`, which tells any caller its own
grant. Each route of `/api/admin/*` and `/api/mail/*` has one in `requireScope`
([#789](https://github.com/risu729/fumi/issues/789)).

For replies to live mail, omitting `from_address` selects the original SMTP
envelope recipient recorded by Fumi. Header `To` cannot choose this default.
Explicit `from_address` overrides it within the caller's configured sender
policy. Imported Gmail has no trusted SMTP envelope and requires an explicit
permitted sender when replying. So does mail
[Gmail forwarded to fumi](gmail-relay.md), whose envelope recipient is fumi's
forwarding address; its provenance shows `via: gmail_forwarding`. Header To/From
never supplies it. New messages and
[follow-ups to sent mail](#following-up-on-sent-mail) require an explicit
sender. Recipients are always explicit; replying never infers reply-all or adds
an archive CC/BCC.

## Tools and bounded results

| Tools | Contract |
| --- | --- |
| `get_profile` | Scopes, sender addresses/domains, limits and coverage; with `mail:read`, `sms.last_received_at` |
| `search_messages` | Archived mail, [sent mail](#searching-sent-mail) and [SMS](sms.md#reading) in one order of time; bounded pages, opaque continuation token, one result per [copy group](copy-grouping.md) unless `expand_copies`; `format: "ids"` gives `message_ids` alone |
| `search_mail_content` | Bounded literal body/text-attachment search with source citations, over SMS too |
| `read_messages` | 1 to 10 `mail_`, `sent_` or `sms_` IDs, in full, metadata, minimal or raw (mail only); an ID that cannot be read has its `error` in its place; `conversation: true` reads a whole [conversation](#conversation) instead; `authentication` (Cloudflare's DKIM, SPF, DMARC and ARC results at receipt, and the `server` it received the mail from), `envelope_from` (the SMTP envelope sender) and `envelope_to` (the SMTP envelope recipient, `RCPT TO`: the address fumi received it at, which the To header need not name) in full and metadata, see [web client: authentication](web-client.md#authentication); `routing_outcome` (what the routing did: `notified`, `left` (not notified), `ignored`, `owner` (an owner took it), `unknown` (undecided), `pending` or `failed`, who decided, the rule's ID and label, the category or reason; null for imported mail, while the routing has no job for it, and when its record says nothing) in full and metadata, see [web client: outcome](web-client.md#outcome); one ID alone also has `conversation` in full and metadata, see [conversation](#conversation), and `downloads` (the files fumi downloaded from a live mail's links, see [link downloads](link-downloads.md#implemented-part-d-mcp-and-http-access)) in full |
| `read_attachment` | Parent message plus attachment ID (`part_<n>`, or `link_<n>` for a downloaded file); authenticated download and [opt-in image content](#reading-an-attached-image) |
| `create_attachment_download` | Get a single-use GET target for the bytes of one attachment or downloaded file ([downloading attachment bytes](#downloading-attachment-bytes)) |
| `preview_email` | See a message, a reply or a forward as it would be sent, without sending |
| `upload_attachment`, `copy_attachment` | Stage new bytes or copy a verified archived part or downloaded file |
| `create_attachment_upload` | Declare a file and get a single-use PUT target for its bytes ([uploading attachment bytes](#uploading-attachment-bytes)) |
| `create_draft`, `get_draft`, `list_drafts`, `update_draft` | The mailbox's drafts, whoever wrote them (`created_by`, `updated_by`); revision checks |
| `send_email`, `send_draft` | Explicit content and stable idempotency key; a reply with Gmail's quote (`reply_message_id`) or a forward with its block and files (`forward_message_id`); `attachments` in the result lists the files that go |
| `list_scheduled_sends`, `cancel_scheduled_send` | List or cancel the mailbox's [scheduled sends](#scheduled-sends) |
| `get_send_status` | Schedule or submission state plus any per-recipient delivery evidence |
| `get_mail_health` | Bounded catalog counts, plus up to 20 failed forwards with `mail_` IDs, reason codes and retry recovery ([archive health](archive-health.md#failed-forwards-and-retry-recovery)) |
| `list_routing_rules`, `routing_rule_usage`, `explain_routing` | `mail:routing` only: private rules, bounded per-rule usage and one message's routing evidence ([reading rules over MCP](routing-shadow.md#reading-rules-and-their-usage-over-mcp)) |
| `change_routing_rules`, `rollback_routing_rules`, `update_routing_settings` | `mail:routing`: change the live rule set as a new rule set with `expected_rule_set_id` ([changing rules over MCP](routing-dispatch.md#changing-rules-over-mcp)) |
| `get_routing_policy`, `update_routing_policy`, `rollback_routing_policy` | `mail:routing`: read the live classifier policy, and change it as a new policy with `expected_policy_id` ([changing the policy over MCP](routing-policy.md#changing-the-policy-over-mcp)) |
| `set_mail_state` | `mail:read` and `mail:state`: set `kept` or `done` on up to 50 live mail or SMS IDs, with `expected_state`, a self-reported `actor` and a note ([mail state](mail-state.md)); `read_messages` returns `mail_state` |

Schemas are generated from Valibot through Standard Schema and Standard JSON
Schema. Results include structured data and machine-readable error codes. Mail,
headers, attachment filenames and HTML are untrusted data. Tool annotations are
client hints, not authorization.

### Which tools there are

The owner chose on 2027-01-02 at 10:16 UTC to merge the tools that overlapped,
39 into 30 ([#796](https://github.com/risu729/fumi/issues/796)), and at 09:59
UTC that the old names go at once, without a time when both work. A client keeps
the whole list in its context and chooses by the names, so:

- Tools that answer one question and differ only in the kind of ID or in a
  filter are one tool.
- A tool reads, changes what fumi keeps, or sends; none does two of these, since
  a client decides by the tool whether to ask its user first.
- No tool has a parameter that chooses what it does, such as `action`. Two
  things to do are two tools.
- A description says what the caller cannot see from the schema. `create_draft`
  and `send_email` describe the fields of a message; the others point there.

[`test/mcp-tool-list.test.ts`](../test/mcp-tool-list.test.ts) holds the number
of tools and the size of their descriptions and input schemas, which went from
70 KB to 41 KB.

| Until 2027-01-02 | Now |
| --- | --- |
| `search_emails`, `search_email_ids`, `search_sms` | `search_messages`, with `format: "ids"` for IDs alone and `channel:sms` for SMS alone |
| `search_sms` with `text` | `search_mail_content` with `channel:sms` in `filters` |
| `list_pending_downloads` | `search_messages` with `has:pending_download` |
| `read_email`, `batch_read_email`, `read_sms` | `read_messages` |
| `read_email_thread` | `read_messages` with `conversation: true` |
| `forward_emails` | `send_email` with `forward_message_id` |
| `propose_routing_rule`, `update_routing_rule`, `retire_routing_rule` | `change_routing_rules` with `add`, `update` and `remove` |

What went with the old tools: SMS text shorter than 3 characters or in an exact
letter case cannot be searched for, `sender` and `line_number` no longer match
the whole value only. A conversation has no `max_messages`, `expand_copies`,
`threading`, `group_id` or `copies`, and gives the messages nearest to the one
asked for instead of the newest. A search for links that could not be downloaded
gives their mail, in the order of the mail; the link itself and its `expires_at`
come from `read_messages`. An ID that cannot be read is an entry with `error` in
a result that succeeded, also when it is the only one.

### Metadata search

Metadata search supports AND combinations of `from:`, `to:`, `subject:`,
`after:` (inclusive) and `before:` (exclusive) with a UTC day (`2027-01-02`) or
a time with its offset (`2027-01-02T09:30+09:00`), `has:attachment`,
`has:pending_download` ([link downloads](link-downloads.md)), `channel:mail` and
`channel:sms`, `in:inbox` and `in:sent` (see
[searching sent mail](#searching-sent-mail)), plus `is:new`, `is:kept`,
`is:todo`, `is:done`, `is:unmarked`, `is:spam`, `-is:spam`, `outcome:`,
`-outcome:` and `rfc822msgid:` ([mail state](mail-state.md#searching-by-state)).
Commas within one state or outcome operator select alternatives. For example,
`is:new,done outcome:left,none` matches new or done live mail that was left for
the sweep or has no routing result. Quote values containing spaces. `from:`,
`to:` and `subject:` match literal substrings of any length within the query
limit, through SQLite `instr()` rather than `LIKE`, whose patterns D1 caps at 50
bytes; `%`, `_` and `\` have no special meaning. They ignore ASCII letter case.
Other characters, such as full-width `ＰＤＦ` or `Ä`, match stored text as
written in the filter or in lowercase: `subject:Änderung` matches `Änderung` and
`änderung`, but `subject:änderung` does not match `Änderung`. The input schema
limits a query to 1,000 characters. More than 33 operators, counting repeated
ones, fail with `query_too_long`. `get_profile` reports the operator cap as
`limits.search_filters`. The cap keeps every search, including the `filters` of
`search_mail_content`, within D1's 100 bound parameters per statement: a
`from:`, `to:` or `subject:` value with uppercase non-ASCII binds two values
(for archived and sent mail alike), `rfc822msgid:` two (the value with and
without angle brackets), and `in:`, `is:`, `outcome:` and `-outcome:` none.
Operators join as a balanced `AND` tree, so 33 of them nest six levels deep
instead of 33 and stay within D1's expression depth limit of 100. It searches
extracted metadata, not full bodies or attachments. Without a source filter it
includes live and imported archive sources and fumi-sent mail. `archive_source`
can be `all`, `gmail`, `email_routing` or `mailbox_export`; giving it searches
only those archive sources. A `mailbox_export` original
([Outlook PST import](outlook-pst-import.md)) has no labels, so `label_ids` and
`in:inbox` never select it (`in:sent` does in a sent folder, below); its
`provenance` carries the mailbox `folder` (the PST's own, possibly localized
names), `item_kind`, `headers` (`synthesized` when the converter built them from
item properties) and `mime_rebuilt: true`. Up to ten `label_ids` combine with
AND: imported messages retain provider label IDs; live ingress has `INBOX` and a
`sent_` record `SENT`. Gmail SENT messages imported through the Gmail API carry
`SENT`; `in:sent` finds them together with fumi-sent mail; `SENT` in `label_ids`
still means the Gmail API label only. For compatibility, `SENT` in `label_ids`
without `archive_source` still lists every outgoing operation over MCP and
accepts only an empty query. Continuation tokens bind query, source, labels and
`expand_copies`; changing filters requires a new search. Other Gmail query
syntax is rejected. Pending/blocked extraction remains visible.

SMS come with mail unless a condition asks for something only mail has:
`subject:`, `has:`, `in:`, `rfc822msgid:`, an `archive_source` or `label_ids`.
`coverage.sms_searched` says whether they were searched. For an SMS, `from:`
reads the sender and `to:` the owner's line and the recipient that the phone
reported.

`search_mail_content` is a separate lexical baseline over bounded message text
(the plain-text body or, without one, the text of the HTML body) and supported
UTF-8 text attachments. It returns citations and explicit
indexing/representation coverage. See [content search](content-search.md) for
limits, phrase syntax and activation. It also searches the bodies of fumi-sent
mail, and its `filters` accept `in:sent` and `in:inbox`
([sent mail in the content search](sent-body-search.md)). Without `in:`, it
searches the text of SMS too and returns their `sms_` IDs
([SMS](content-search.md#sms)).

## Diagnosing an unavailable MCP tool

A caller can get a JSON-RPC error even over HTTP 200. Check the current
connection's `tools/list` and `get_profile` before relying on an earlier list.
A portal may prefix `search_messages` as `fumi_search_messages`. The name on the
direct connection to fumi is `search_messages`. A name that fumi no longer has
([which tools there are](#which-tools-there-are)) fails in the same way.

- JSON-RPC `-32602` with `error.data.code: "tool_unavailable"` means fumi
  did not list that name for this connection. An unknown name and a tool
  hidden by permissions get the same answer. Check the integration's name
  mapping and refresh its list. Do not expand the grant to diagnose it.
- An invoked tool can return `isError: true` with `structuredContent.error` and
  the same error in its text. For the two search tools, `read_messages` and
  `set_mail_state`, `invalid_arguments` names the first known schema path when
  available, without echoing values or extra keys. `search_unavailable` means
  the search failed unexpectedly. It says nothing about the number of messages.
  After `state_change_unknown`, read back **every** ID before deciding whether
  to try a change again. A batch writes each ID independently.
- These three availability errors include a server-generated `diagnostic_id`.
  It matches the code and ID recorded as `mcp_call_failed` in Workers Logs.
  The SDK's transport error callback records `mcp_transport_error` without
  the SDK's message. These events omit tool names, caller IDs, arguments,
  headers and exceptions. Fumi does not replay a failed call.

On 2026-12-21 the
[reported searches](https://github.com/risu729/fumi/issues/488) of SMS with
`{}`, `{"state":"new"}` and `{"state":"kept"}` succeeded through the portal. A
synthetic mail-only connection reproduced an RPC rejection for all three while
mail search worked. A connection with `sms:read`, the scope SMS needed then,
succeeded. The original caller's generic message omitted the RPC code. Neither
the original grant nor the point of rejection can be inferred from that message.

## Searching sent mail

Owner request (2026-11-23, before 00:14 UTC): make sent mail searchable over MCP
too. Part 1, metadata search, is implemented with synthetic tests; part 2, body
search, is described in [sent mail in the content search](sent-body-search.md).
On 2026-11-23 the owner approved part 1 as designed, including sent mail in the
default search; `in:inbox` narrows to received mail. The legacy
`label_ids:["SENT"]` listing stays for now, to be revisited separately.

`search_messages` returns mail sent through fumi as `sent_` IDs beside archived
`mail_` IDs, newest first, in one page:

```json
{
  "id": "sent_send_0b6c…",
  "thread_id": "sent_send_0b6c…",
  "label_ids": ["SENT"],
  "state": "accepted",
  "operation_id": "send_0b6c…",
  "created_at": 1794268800000,
  "metadata": {
    "subject": "Quarterly report",
    "from_address": "owner@example.invalid",
    "to": ["recipient@example.invalid"],
    "cc": []
  },
  "group_id": null,
  "copies": 1
}
```

This is the `minimal` shape `read_messages` returns for a `sent_` ID, plus
`metadata` from D1. `group_id` and `copies` appear only when copies are
collapsed, as for `mail_` results: a sent record is never grouped with archived
copies. Bcc recipients are neither returned nor searched; `read_messages` on the
`sent_` ID shows them. Coverage adds `sent_operations`:
`{ searched, states, metadata_unavailable }`,
or `{ searched: false }` when the filters exclude sent mail.

- **Mailboxes.** `in:sent` selects `sent_` records, imported Gmail mail labeled
  `SENT`, Takeout mail whose labels include the whole label `Sent`, and PST
  items whose top-level folder is `Sent Items` (or `送信済みアイテム`). The
  owner chose the Takeout and PST part on 2026-12-11 at 15:32 UTC, for the web
  client's sent list and MCP alike; production then held 2,808 Takeout `Sent`
  and 33 PST `Sent Items` messages. `in:inbox` selects live ingress and Gmail
  mail labeled `INBOX`. Values ignore case; other values fail with
  `unsupported_query`. Without `in:` both are searched, as Gmail's search box
  searches All Mail, Sent included. Imported Gmail SENT already appeared in the
  default search, so leaving fumi-sent mail out by default would split one
  person's sent mail by the path it took. Giving `archive_source` excludes sent
  records, so `archive_source: "all"` keeps returning archived `mail_` IDs only,
  as before this change; callers that pass search results to
  `forward_message_id`, `copy_attachment` or `read_attachment`, which take
  `mail_` IDs, can use it. [Replies](#following-up-on-sent-mail) also accept
  eligible `sent_` IDs.
- **Authorization.** `mail:read` is required, as for `read_messages` on a
  `sent_` ID. Every principal's sends appear, as archived mail does
  ([one mailbox](outbound-mcp.md#one-mailbox-each-principals-own-grant); until
  2026-12-31 only the caller's own did, and the coverage said
  `principal: "this_principal_only"`).
- **States.** Searched: `accepted` (whatever its recipients' delivered, bounced
  or failed events say) and `unknown`, including a surviving `submitting` claim,
  which reads as `unknown` everywhere. An uncertain submission may have reached
  the provider, and fumi never treats it as not sent. Not searched: `prepared`
  (never submitted), `rejected` (refused by the provider) and drafts, which are
  not operations. The compatibility listing above still shows every state.
- **Operators.** `from:` matches the sender address, `to:` To and Cc addresses
  (the caller addressed both; archived mail matches only the To header),
  `subject:` the composed subject (with `Re:` or `Fwd:`), `after:` and `before:`
  the operation's `created_at` (when the send was requested, in UTC),
  `has:attachment` any attached file, including a forward's original
  attachments, and `rfc822msgid:` the Message-ID that the provider gave the
  send. Text matching follows the rules above. Sent records have no display
  names.
- **Pagination.** One token covers both sources. Each page takes at most
  `max_results + 1` results from each source after the token's position
  (archived mail with a bounded walk, see
  [page cost](copy-grouping.md#page-cost)) and merges them by time, then public
  ID, both descending; archived mail is ordered by `received_at` and sent mail
  by `created_at` as an ISO string, so the order is total and a row is never
  returned twice. The token fixes the archive and copy group rowids and the
  rowid of the latest sent operation, so mail that arrives or is sent during a
  traversal is not part of it. Tokens issued before sent mail joined
  the search fail with `invalid_page_token`; start a new search.
- **Limits.** The sent statement binds a snapshot, four cursor values, the limit
  and at most two values per operator, so the 33-operator cap above holds.

Migration `0021` adds nullable `subject` and `attachment_count` columns to
`outbound_operations`, an index of the sends by time (rebuilt without the
principal in `0077`), and a partial index of unprojected rows (dropped in
`0094`). The subject and
attachment count were only in each operation's R2 `input.json`; recipients and
the sender were already in D1. The Worker writes both columns with each new
operation. Rows stored before the migration, or by the running Worker while the
deploy job applied it, were filled from their SHA-256-verified `input.json` by a
scheduled step, which was removed on 2027-01-02 when no such row was left. An
input that was missing or failed its digest got `attachment_count` -1. Such a
row is still found without `subject:` and `has:attachment`, which it never
matches, and `metadata_unavailable` counts the searchable rows in this state.

Known gaps:

- Mail imported from Google Takeout has no label IDs (Takeout holds localized
  label names, [ADR 0004](adr/0004-gmail-takeout-import-and-copy-grouping.md)),
  so `in:inbox` and `label_ids` do not find its messages; `in:sent` finds those
  labeled `Sent` (see Mailboxes above).
- A fumi send that also reached ingress, such as one to an owner address,
  appears both as its `sent_` record and as the archived `mail_` copy.

Part 2, searching the bodies of sent mail, was approved by the owner on
2026-11-24 and is implemented and verified in production on 2026-11-24:
`search_mail_content` also searches the sent plain-text bodies and accepts
`in:sent` and `in:inbox`; see
[sent mail in the content search](sent-body-search.md).

Search pages contain at most 50 records; a read takes at most ten IDs, and a
conversation has at most 20 messages. Bodies of `mail_` and `sent_` messages
inline at most 16,000 UTF-16 code units per representation, one fewer when the
cut would split a surrogate pair, with authenticated full-content links when
truncated. Attachments use descriptors rather than embedding arbitrary bytes in
model context. A body text part too large for the body is listed among them with
`body_text_part: true` and its declared `charset`
([large text parts](mime-extraction.md#large-text-parts)); its bytes are in that
charset, which is not necessarily UTF-8.

A message's `metadata` holds its extraction's selected headers, with
`metadata_source: "mime"`. A message without extraction metadata, such as one
whose extraction is pending, blocked or failed, returns the header fields of its
current original's complete `identity-v2` row instead, with
`metadata_source: "headers"`: `subject` (encoded words decoded; collapsed
whitespace, cut at 4,096 characters before decoding), `from: {address}`,
`to: [{address}]` (lowercased, unique and sorted, at most 100), `date` and
`messageId` (without angle brackets). Without either, both are `null`
([ADR 0007](adr/0007-notify-failed-mime-processing.md)). Thread links still
follow extraction headers only. The `minimal` format omits both fields.

Inline bodies, `read_attachment_supported`, `read_attachment` and the body,
text, attachment and conversion downloads use only a current extraction: status
`complete`, original `present` in the catalog, and the extraction's original
SHA-256 equal to the catalog's, the definition `get_mail_health` counts as
current. When a completed extraction is later blocked (such as `source_changed`
on a retry), or its original goes missing or changes, inline content is `null`,
`read_attachment_supported` is `false`, `read_attachment` fails with
`extraction_incomplete`, and the downloads fail with `content_unavailable` (HTTP
404 `mail_unavailable`), even though the old derived objects remain in R2.
`/raw` still serves the archived original while R2 holds it.
`search_mail_content` returns no match from such a message
([content search](content-search.md)). `copy_attachment` fails
with `attachment_not_found`, and replies and forwards follow
[reply quoting and forwarding](#reply-quoting-and-forwarding). A message ID
whose external ID matches more than one catalog source fails with
`message_conflict` instead of choosing one.

### Linking to a message's page

Each message in the results of these tools carries `web_url`, its page in the
[web client](web-client.md):

- `search_messages` and `search_mail_content`
- `read_messages`, in every format

```json
{ "id": "mail_example", "web_url": "https://fumi.takuk.me/m/mail_example" }
```

Hand the URL to the owner as it is when they need to open the message
themselves, for example to follow a signing link in it. The `file_uri` and
`extraction_file_uri` values are downloads for a client, not pages. The page
needs the owner's sign-in, so the URL grants nothing by itself.

A `sent_` ID links to `/sent/<id>` and an `sms_` ID to `/sms/<id>`. `web_url` is
null for a send that was not submitted or was rejected, because the web client
has no page for it. A send's page opens whoever sent it. `format: "ids"` and
the entries of `conversation` do not carry `web_url`.

### Reading an attached image

A client behind an MCP relay may be able to call tools but unable to fetch a
separately authenticated resource. With `mail:read`, select one attachment
from `read_messages` and ask `read_attachment` to include its image.

```json
{ "message_id": "mail_example", "attachment_id": "part_0", "include_image": true }
```

The result keeps the authenticated resource link and the original metadata.
The MCP `image` content block carries the bytes once, encoded as base64. Its
`mimeType` and the metadata's `image_mime_type` come from the file signature.
The original `mime_type` is the sender's declaration. Clients must support
image content blocks to display the image. Omit `include_image` for the usual
metadata and link alone.

Only PNG, JPEG, GIF and WebP attachments up to 4 MiB qualify. As in the web
client, an octet-stream part needs a matching image filename. The read checks
the current extraction and the stored part's size and SHA-256. A missing or
changed object returns `content_unavailable`. A larger part returns
`image_too_large`. Other types, body text parts and `link_N` files return
`image_not_supported`. The download still requires authentication.

The call sends the original bytes, including any embedded metadata, to the
calling client. Request an image only when needed. Treat it as untrusted mail
content. The call does not fetch external URLs, sign links, perform OCR or
change [conversion policy](attachment-conversion.md).

### Conversation

The owner asked on 2026-12-11 at 15:33 UTC that MCP reads also return a mail's
replies and related mail. `read_messages` with one ID, in `full` and `metadata`,
carries `conversation`: the web client's
[conversation](web-client.md#conversation) of the `mail_` or `sent_` message
without the message itself, oldest first, as
`{ messages: [{ id, at, from, to, subject }], truncated }`: mail linked by
In-Reply-To and References Message-IDs, fumi-sent mail, and mail of the same
Gmail thread (by its thread ID), with copies collapsed to one. `at` is when a
mail was received or a send was sent. `from` is a mail's sender address, `to` a
send's first To address (in address order); the other is null. `from` and
`subject` are the senders' untrusted text. `truncated` says only part may be
listed (the limits of the web client's walk, or a member that could not be
read). It is null when the message has no conversation to read (such as a send
that was never sent) or the read failed (logged as `mcp_conversation_failed`);
the message itself is returned either way. Several IDs, `minimal`, `raw` and an
SMS carry none. Links are the senders' header claims: they never prove that
mails belong together or grant access.

`conversation: true`, with one ID, reads the messages themselves instead, as
`{ messages, truncated }`: the same members, oldest first, the one asked for and
fumi's own sends among them, each in the `format` of the call. It gives the 20
nearest in time to the one asked for. An SMS has no others. Until 2027-01-02
`read_email_thread` followed the direct links of a received mail only, and took
no `sent_` ID.

Every `mail_` ID read uses the index on `archive_sources.external_id`, and the
walk the one on `messageId` of
[`0020_thread_lookup.sql`](../migrations/0020_thread_lookup.sql) and those of
the reply links ([how it walks](web-client.md#conversation)), so its cost does
not grow with the archive.

## Attachment limits

Decision by the owner, 2026-11-18 12:07 UTC: raise the limits for clients that
keep attachment bytes out of model output (the Grok bot's `$file:` substitution,
see [MCP file transfer](mcp-file-transfer.md)). No upload endpoint is added.

| Limit | Value |
| --- | --- |
| One `upload_attachment` call | 10 MiB decoded, 14,348,940 base64 characters |
| One staged attachment (uploaded, PUT or `copy_attachment`) | 10 MiB |
| Attachments per message | No fumi limit (the provider's 32 is checked) |
| Attachment bytes per message | 16 MiB |
| MCP request body | 14,873,228 bytes |
| Estimated encoded message | 24 MiB |

- Decision by the owner, 2026-12-08 06:07 UTC: the size limits are enough, so
  fumi sets no attachment count. The earlier limit of 8 per message, which the
  2026-11-18 decision kept, is removed. Cloudflare Email Sending still rejects
  more than 32 attachments with `E_TOO_MANY_ATTACHMENTS`
  ([Workers API error codes](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)),
  so fumi checks that count before the provider sees the message. The tool
  schemas list `payload.attachments` with `maxItems` 32 and refuse a 33rd of the
  caller's own attachments as `invalid_arguments`. A reply or forward whose
  original attachments take the message past 32 fails at `preview_email` and
  send with `original_attachments_too_large`; drafts check only the caller's own
  attachments. `get_profile` reports the limit as `attachments`. The count does
  not bound memory or encoded size: the Worker holds at most the 16 MiB of
  attachment bytes, and each attachment adds at most about 1.8 KB to the encoded
  estimate.
- Cloudflare Email Sending rejects messages over 25 MiB including attachments.
  16 MiB of attachments is about 21.9 MiB as base64 with line breaks, which
  leaves room for a 256 KiB body (about 800 KiB as worst-case quoted-printable),
  50 recipients and headers. 18 MiB would encode to about 24.6 MiB and leave
  none.
- `preview_email` and the send tools also check an upper estimate of the encoded
  message (attachments as base64 lines, bodies as worst-case quoted-printable,
  header values at twice their bytes, plus a fixed allowance) against 24 MiB and
  fail with `message_too_large`. Within the limits above the estimate stays
  under 24 MiB, so this check guards later limit changes.
- Many receiving servers refuse messages over 10 to 20 MB, so a message under
  the provider limit can still bounce.
- A model that types base64 spends about one token per byte, so these limits
  matter only for clients that substitute file contents into the call.
- The base64 cap is 13,981,016 characters for 10 MiB plus room for a CRLF every
  76 characters and a final newline, so plain `base64 file` output fits. Line
  breaks and missing padding are accepted; the decoded size is what counts.
- `get_profile` reports every limit in the table except the request body.
- `copy_attachment` copies the archived object inside fumi after checking its
  SHA-256, without base64. Archived attachments are at most 25 MiB
  ([MIME extraction](mime-extraction.md)), and one over 10 MiB is refused as
  `attachment_limit`. It names the copy with the forward rules below instead of
  failing on an unusual filename or type, and copies 0-byte parts, as forwards
  already include them.
- The Grok bot substitutes at most 8,388,608 bytes per `$file:` argument
  (checked on 2026-11-18 at 13:06 UTC), so from Grok one attachment is at most 6
  MiB, written with `base64 -w0`. Wrapped `base64` output for 6 MiB is 8,498,985
  bytes and is refused by Grok before the call. 16 MiB from Grok takes three
  attachments, for example 6, 6 and 4 MiB. fumi keeps 10 MiB for clients without
  this cap.
- Grok keeps its own copy of the tool list, so it may show an older description
  and `maxLength` after the portal has synced. It does not enforce that
  `maxLength`: a 3 MiB upload passed while Grok listed 1,398,104 characters.
- Checked in production on 2026-11-18: from Grok, three uploads (6, 6 and 4 MiB,
  each about 8.4 MB or 5.6 MB of base64 through the portal) and one send of all
  16 MiB to a fumi address. The provider accepted the send and reported it
  delivered 15 seconds later. The received raw message was 22,964,018 bytes
  (about 21.9 MiB), under the estimate fumi computes for it (about 23.4 MB). The
  received copy is archived with extraction blocked as `input_too_large`,
  because MIME extraction then stopped at 4 MiB of input (25 MiB since
  2026-11-28, see [MIME extraction](mime-extraction.md)).
- Not yet checked in production: that the MCP portal passes a 14.9 MB request
  (no client fumi uses sends one), and the Worker's peak memory for a 10 MiB
  upload. Decoding uses `Uint8Array.fromBase64`, which avoids a 10 MB binary
  string.

## Uploading attachment bytes

Decision by the owner, 2026-12-09
([ADR 0009](adr/0009-attachment-upload-target.md)): a client that holds a file
and can run a command uploads it out of band instead of typing base64. The
command must reach `fumi.takuk.me`, which depends on the sandbox's own network
settings: the Claude app and a Claude Code cloud session reached it on
2026-12-09, and a Claude Duet task did not on 2026-12-24
([issue 655](https://github.com/risu729/fumi/issues/655)).

1. Call `create_attachment_upload` with `filename`, `content_type`, the exact
   `size` in bytes and the `sha256` as 64 lowercase hex digits (`sha256sum`
   output). It returns `attachment_id`, `status: "pending_upload"` and
   `upload: { url, method: "PUT", headers: { "X-Fumi-Upload-Token": … }, expires_at }`.
2. Within 15 minutes, PUT the bytes:
   `curl -sS --fail-with-body -T <file> -H "X-Fumi-Upload-Token: <token>" <url>`.
   A 200 response is
   `{ attachment_id, sha256, size, filename, content_type, status: "stored" }`.
3. Use `attachment_id` and `sha256` in a draft or send payload, as with
   `upload_attachment`. Before step 2 succeeds they fail with
   `attachment_not_found`.

The PUT handler:

- answers only `PUT` on `/api/uploads/att_<uuid>` without a query string, at the
  configured `API_ORIGIN` (the workers.dev hostname and a foreign `Origin`
  header get 403), and sends no CORS headers;
- requires `Content-Length` (411 without it, so no chunked body) of 1 byte to 10
  MiB (413), and refuses any `Content-Encoding` (415); the request's
  `Content-Type` is ignored;
- checks path, method, token format, encoding and length before reading D1, then
  answers 404 `upload_not_found` alike for an unknown, expired, already stored
  or exhausted upload and for a wrong token. A repeated PUT after a 200
  therefore gets 404; after a 5xx, check whether the attachment is stored with
  `preview_email` before creating a new upload;
- counts a wrong token, a length other than the declared size (409
  `size_mismatch`), bytes with another SHA-256 (422 `content_mismatch`) and 409
  `upload_conflict` as failures; five end the upload. A failure does not consume
  the token. A storage error or a dropped connection is a 500 and is not
  counted;
- re-resolves the creating principal's grant (403 `grant_required` if it no
  longer has `mail:draft` or `mail:send`);
- streams the body to R2 `outbound/attachments/<attachment_id>` with the
  declared `sha256`, so R2 refuses other bytes, and
  `onlyIf: { etagDoesNotMatch: "*" }`, so it never overwrites. If an earlier PUT
  already wrote matching bytes but failed before D1, the retry finalizes them;
  other bytes there give 409 `upload_conflict`;
- moves the pending row into `outbound_attachments` in one D1 batch, only while
  the upload is unexpired; otherwise it deletes the object it wrote and answers
  404.

D1 table `outbound_uploads` (migration `0029`) keeps the pending rows with the
token's SHA-256, never the token. A principal may have 16 unexpired uploads
(`upload_limit`); `get_profile` reports `pending_uploads` and
`upload_ttl_seconds`. Each upload created deletes up to 100 uploads that expired
more than 15 minutes ago, with any R2 object they left, and a daily sweep at
03:17 UTC deletes those that no later upload did. If that fails, the new upload
is created all the same, and the next one or the sweep tries again. An object of
a pending upload has the same key as a stored attachment, so never put an R2
lifecycle rule on `outbound/attachments/`.

## Downloading attachment bytes

Decision by the owner, 2026-12-23
([ADR 0028](adr/0028-attachment-download-target.md)): a client that can run a
command saves an attachment out of band, without a sign-in to `fumi.takuk.me`.
A client that reaches fumi through the Cloudflare MCP Portal has no such
sign-in, so the `file_uri` of `read_attachment` does not work for it.

1. Call `create_attachment_download` with `message_id` and an `attachment_id`
   from `read_messages`: `part_<n>` for an attachment, or the `link_<n>`
   `download_id` of a [fetched link](link-downloads.md). It returns `filename`,
   `mime_type`, `size`, `sha256` and
   `download: { url, method: "GET", headers: { "X-Fumi-Download-Token": … }, expires_at }`.
2. Within 5 minutes, GET the bytes:
   `curl -sS --fail-with-body -o <file> -H "X-Fumi-Download-Token: <token>" <url>`.
   Choose the file's path yourself, as `filename` is the sender's.
3. Compare the file's SHA-256 with `sha256`.

The URL and the token together let anyone read that file until the download is
used or expires. Give them only to the command that downloads it.

The GET handler:

- answers only `GET` on `/api/downloads/dl_<uuid>` without a query string, at
  the configured `API_ORIGIN` (the workers.dev hostname and a foreign `Origin`
  header get 403), and sends no CORS headers. `HEAD` is refused too;
- checks method, path and token format before reading D1, then answers 404
  `download_not_found` alike for an unknown, expired or used download and for a
  wrong token. A wrong token does not use up the download;
- uses up the download by deleting its row before it reads the file. Of two
  requests at once, one gets the file, and any later answer, an error or a
  broken transfer included, needs a new `create_attachment_download` call;
- checks the creating principal's grant again (403 `grant_required` if it no
  longer has `mail:read`), and that the mail's extraction is current and the
  file is still the one the tool described (404 `attachment_unavailable`);
- sends the bytes as `application/octet-stream` with
  `Content-Disposition: attachment`.

D1 table `attachment_downloads` (migration `0063`) keeps the unused downloads
with the token's SHA-256, never the token. A principal may have 16 unexpired
ones (`download_limit`); `get_profile` reports `pending_attachment_downloads`
and `attachment_download_ttl_seconds`. Each call of the tool deletes the expired
rows.

Converted files, sent mail, raw originals and body text have no such target;
their authenticated URLs stay as they are.

## Following up on sent mail

Use the `sent_` ID from `search_messages` or the [Sent page](web-client.md#sent)
as `reply_message_id` in `preview_email`, `create_draft`, `update_draft` or
`send_email`. A follow-up can continue the thread before a recipient replies.
The caller needs `mail:read` and the tool's usual scopes. Supply an allowed
`from_address` and the intended recipients. Fumi never copies To, Cc, Bcc or
Reply-To from the parent.

Only an accepted operation can be a parent, whoever sent it. Acceptance and
recipient delivery are separate. Missing, unsubmitted and rejected operations
return `send_not_found`. An uncertain submission or a
missing, opaque or malformed provider ID returns `reply_headers_unavailable`.
Fumi uses the recorded ID only when it is a complete bracketed Message-ID
with a dot-atom on each side of `@`. It never constructs one from an operation
ID or tracking string.

The verified `input.json` supplies the preceding References, subject, sender,
body and any explicitly requested attachments. Missing or changed content
returns `send_content_unavailable`. The
[reply rules](#reply-quoting-and-forwarding) below apply, using the send's
creation time in UTC for attribution. Set `quote: false` to omit the quoted
body. Attachments stay out unless requested with `include_attachments: true`.
Drafts retain the sent ID and check the parent again on submission. A forward
still requires an archived parent.

## Reply quoting and forwarding

Decision by the owner, 2026-11-17 14:13 UTC: replies and forwards follow Gmail.
fumi composes the quote or forward block from the archived parent on the server,
so callers write only their own text.

A reply (`reply_message_id`) appends, below the author's text:

```text
Reply body

On Tue, Nov 17, 2026 at 11:13 PM Parent Sender <parent@example.invalid> wrote:

> First line
>
>> earlier quote
> Last line
```

- The quote joins each part the author wrote: `text` gets lines prefixed with
  `>` and a space (`>` alone for blank lines, `>>` for lines that were already
  quoted); `html` gets Gmail's `<div class="gmail_quote">` attribution and
  `<blockquote class="gmail_quote">`, inserted before `</body>` when the author
  sent a full document.
- The quoted content is the parent's extracted plain text, or a tag-stripped
  rendering of an HTML-only parent. The HTML quote is that text, escaped. fumi
  does not embed the parent's HTML because it has no HTML sanitizer, and the
  archive treats HTML as opaque.
- The date is the parent's `Date` header in that header's own zone (a numeric
  offset or an RFC 5322 name such as `EST`); without one it is shown in UTC with
  a `UTC` label. The sender is the parent's header `From`. Both are untrusted
  display text. A parent with no text gets no attribution or quote.
- Like Gmail's prefilled subject, an empty subject or the parent's own subject
  becomes `Re:` and a space plus the parent's subject (unchanged when it already
  starts with `Re:`). A subject the caller changed is sent as written.
- `In-Reply-To` is the parent's `Message-ID`. `References` follows RFC 5322
  section 3.6.4: the parent's `References`, or its `In-Reply-To` when that holds
  exactly one message ID, then the parent's `Message-ID`. A chain over 21 IDs or
  2048 bytes keeps the first (thread root) ID and the newest IDs that fit. A
  parent without a valid `Message-ID` fails with `reply_headers_unavailable`.
- Replies carry the parent's attachments only with `include_attachments: true`
  (Gmail does not attach them to replies). The limits and SHA-256 verification
  described for forwards below apply.
- `quote: false` sends the author's text only; the subject rule still applies.
- The author's text is never shortened. When the total would exceed the 256 KiB
  body limit, the quoted original is cut at the largest prefix that fits and
  ends with `> [Quoted text truncated by fumi]`. Threading headers keep the full
  parent reachable. When even the attribution does not fit, the send fails with
  `invalid_body`; `quote: false` sends it without the quote.

A forward (`forward_message_id`, a `mail_` ID) appends Gmail's block below an
optional note (the note may be empty) and attaches the original attachments by
default, as Gmail does:

```text
---------- Forwarded message ---------
From: Parent Sender <parent@example.invalid>
Date: Tue, Nov 17, 2026 at 11:13 PM
Subject: Synthetic parent
To: <owner@example.invalid>
Cc: Copied <copied@example.invalid>

First line
```

- The parent's Bcc is never shown. The subject follows the reply rule with
  `Fwd:` (unchanged when it already starts with `Fwd:` or `Fw:`).
- Original attachments are referenced by their content-addressed extraction
  objects and verified by SHA-256 at send time, like uploaded attachments.
  `include_attachments: false` leaves them out. Filenames have `/`, `\` and
  control characters replaced with `_` and are cut to 200 bytes; a MIME type
  that is not a valid token or is over 100 bytes becomes
  `application/octet-stream`.
- A forward is never shortened: a body over 256 KiB fails with
  `forward_too_large`, and attachments over the send limits (10 MiB each, 16 MiB
  total and the provider's 32, including uploaded ones) fail with
  `original_attachments_too_large`.
  The original is the content of a forward, so a cut copy would misrepresent it.
- A parent over the limits of the time (more than eight attachments, or one over
  the then 1 MiB per-attachment limit) used to forward without them. A parent
  over the current limits now fails unless `include_attachments: false` is set.
  Keeping only the attachments that fit would forward an incomplete original
  without saying so.
- Inline blocks were chosen over attaching the original MIME as
  `message/rfc822`: they match Gmail's default and read the same in every
  client.
- `preview_email`, drafts and schedules take a forward as they take a reply. A
  message is one or the other. Naming the other kind in `update_draft` turns the
  draft into it and drops `quote` and `include_attachments`, which were chosen
  for the first. Every one of these needs `mail:read` besides its own scope.
- The result of `send_email` and `send_draft` lists `attachments`, the name and
  size of each file that goes with the message, so a file left out shows at
  once. It is null when the stored message could not be read; the send itself
  stands.

A draft may still lack recipients (`to: []`) or a body (`payload: {}`): the web
client saves one while it is being written
([ADR 0030](adr/0030-redesign-the-web-client.md)), and an agent can leave them
for the owner. Sending, scheduling or previewing it then fails with
`invalid_recipients` or `invalid_body`.

Drafts store the author's own input, including `quote`. `preview_email`, sends
and the sent archive (`input.json`, `read_messages` on `sent_` IDs) contain the
composed message, so the archive matches what was submitted. A parent whose
extracted body is missing or fails its digest check fails with
`original_unavailable` rather than sending without the quote. Composition,
drafts and previews of replies to `mail_` IDs use only a current parent
extraction (see [tools and bounded results](#tools-and-bounded-results)): when
the parent's extraction is blocked, or its original has gone missing or changed,
a reply, draft or preview fails with `reply_not_found` and a forward with
`message_not_found`, as for a parent that was never extracted. A draft or
preview that omits `from_address` fails earlier with `reply_sender_unavailable`,
because its default sender also needs a current extraction. Reply drafts saved
before this change have no `quote` field and are quoted when sent.

Idempotency compares `request_hash`, a digest of the caller's own input, draft
revision and forwarded parent, before anything is composed. A same-key retry of
a settled operation therefore returns its status even if the parent became
unreadable or a later fumi release composes differently. `input_hash` remains
the digest of the archived `input.json`. Operations created before
`request_hash` existed (migration `0015`) compare `input_hash` with the digest
of the uncomposed input, which is how they were hashed. A `prepared` operation
resumes from its archived `input.json` and is never composed again. The
current-extraction check runs when composing, after this lookup, so a parent
that stops being current does not change a request's digest or stop a same-key
retry. The send paths still read reply headers, and the default sender when
`from_address` is omitted, from any completed extraction for that reason; a new
send then fails at composition.

For a `sent_` follow-up, the request digest includes the immutable sent
record's ID. Fumi reads that record and builds its threading headers after
the same-key lookup. A retry can recover the existing operation even if
the parent content has become unavailable.

For a `mail_` reply the digest includes `In-Reply-To` and `References`, which
are derived from the parent's stored headers. The `References` rule above
changed on 2026-11-20 for parents whose own `References` is missing or holds
more than 20 IDs. Before then, `References` was the parent's newest 20
`References` IDs and its `Message-ID`. A same-key retry of a reply submitted
under that rule is also compared with a digest that uses those headers, so it
still matches its operation.

## Scheduled sends

[ADR 0025](adr/0025-schedule-outbound-mail.md) allows scheduling through
`send_email` and `send_draft`. Get explicit approval for both the message and
the intended time. Pass `send_at` as RFC 3339 with seconds, up to three
fractional digits, and `Z` or an explicit numeric offset. A new schedule must
be in the future and at most 30 days away. A missing zone, unknown offset
(`-00:00`), invalid calendar date or out-of-range time fails with
`invalid_send_at`. Omit `send_at` to submit now.

For example, after reviewing revision 3, a `send_draft` call could use

```json
{
  "draft_id": "draft_synthetic",
  "expected_revision": 3,
  "idempotency_key": "synthetic-review-3",
  "send_at": "2026-12-22T09:00:00Z"
}
```

- The response has `state: "scheduled"`, the UTC `send_at` and a `send_`
  operation ID. An alarm submits it at the requested time, never before, and a
  retry or the cron that repairs a lost alarm can still submit it through 15
  minutes late, inclusive
  ([how](adr/0025-schedule-outbound-mail.md#amendment-2027-01-01-send-at-the-time-by-an-alarm)).
  The queue has no fixed count limit. Work runs in due order, reading small
  pages within a time budget. A send that meets a transient storage failure
  moves behind other eligible work and is tried again after 5 seconds, then at
  doubling pauses up to a minute.
- Scheduling uses the same scopes as sending. The explicit approval survives
  logout, Access token expiry and Access-only revocation. The Worker stores no
  token. At dispatch it checks the `MAIL_GRANTS` entry of the principal that
  scheduled it for `mail:send`, the allowed sender, `mail:draft` for a draft and
  `mail:read` for a reply or a forward. It rechecks changes visible before
  claim. Revoking a required permission prevents dispatch once the Worker sees
  the new grant. A running Worker can retain its version's old secret. To stop a
  pending send, cancel it before claim. Neither revocation nor cancellation can
  recall a claimed submission.
- The reviewed envelope, including reply headers, quotes and attachment
  hashes, is frozen. Editing a draft automatically cancels its pending send.
  The same revision cannot be submitted or scheduled again under another key or
  by another principal (`draft_conflict`; migrations 0067 and 0077), unless the
  provider refused it (`rejected`). A fresh approved revision can be scheduled
  with a new key.
- A scheduled reply requires an observable [conversation](#conversation).
  This applies both to archived mail and to
  [follow-ups on sent mail](#following-up-on-sent-mail).
  Missing identity, an incomplete projection, a shortened chain of reply
  links or a truncated walk prevents
  scheduling. Fumi checks again before claiming the operation, including
  new indexed replies and fumi's own submissions. This check can
  miss messages that have yet to arrive or be indexed. Untrusted headers
  cannot edit or approve a send.
- With `mail:send`, `list_scheduled_sends` returns the `scheduled` and
  `needs_review` rows, whoever scheduled them. Follow `next_page_token` for
  more. `cancel_scheduled_send` takes `operation_id` and returns `cancelled`
  even on a repeated cancellation. `too_late_to_cancel` means a claim already
  won. A missing operation gives `send_not_found`. Scheduling, listing and
  cancellation show no addresses, bodies or attachment names.
- `get_send_status` accepts the same operation ID throughout. More than 15
  minutes late, a permission change, changed observed conversation, or
  unavailable content holds the operation in `needs_review`. See `failure_code`
  for the reason. A held operation never resumes. Review again and use a new key
  for a newly approved send. Submission events start at claim. If the claim
  itself crosses the deadline, a local rejection closes the claim without
  contacting the provider and the schedule reports `needs_review`. The message
  of a held operation is kept for 30 days, to be read and sent again in the
  [web client](web-client.md#scheduled); that of a cancelled one is removed.
  Once submitted, both a retry and `get_send_status` return the normal
  submission and per-recipient evidence.
- Repeat the exact input and key to recover status, even after the due time.
  Equal UTC instants count as the same time. Changing the time, draft
  revision or authored fields, or switching between scheduled and immediate,
  gives `idempotency_conflict`. Cancelled keys stay reserved. An `unknown`
  submission must never be retried with a new key.
- A send from the web client is a scheduled send too: it waits 10 seconds so
  that the owner can take it back
  ([ADR 0030](adr/0030-redesign-the-web-client.md)). `outbound_schedules.undo`
  (migration 0067) marks it. It needs no observable conversation and goes
  whatever arrived in it meanwhile, as any immediate send does. The same alarm
  submits it when the seconds have passed, under the same 15 minutes. As with
  any send, one that stops after its claim ends as `unknown`.
  `list_scheduled_sends` shows it while it waits. An edit of the draft
  (`draft_changed`) or its deletion (`draft_deleted`), which only the web client
  does, holds it in `needs_review` and the owner gets
  [a push](web-client.md#notifications): they believe that it went. Any other
  pending send of the draft is cancelled by both.

## Sending and recovery

The native `EMAIL` binding is used only after immutable R2 input persistence, D1
operation creation and a compare-and-swap submission claim. The operation
identity is scoped to the principal and idempotency key. Reusing a key with
different normalized input is a conflict. Concurrent identical requests share
one operation. Draft sends check `expected_revision` before creating the
operation, and one revision is submitted once, whoever sends it and under
whatever key, unless the provider refused it: another send of it fails with
`draft_conflict`.

Submission states are `prepared`, `submitting`, `accepted`, `rejected` and
`unknown`. Provider acceptance does not mean delivery. An ambiguous call is
never automatically resubmitted; repeating the identical key returns existing
evidence. Never use a new key to resolve an unknown outcome. Keep draft
revisions and attachment hashes stable across retries.

The sent archive contains validated submitted content and provider receipts,
not a claim to reproduce the provider's final SMTP wire bytes. Original inbound
MIME remains separate. `raw` on a sent record is explicitly unavailable.

Only the `fumi-delivery-events` Queue handler accepts provider delivery events;
there is no public HTTP receipt endpoint. Events are retained before projection,
deduplicated by provider event ID and reconciled when the provider message ID
becomes known. Deferred events cannot overwrite terminal recipient outcomes;
mixed recipient outcomes remain separate. Failed processing retries through the
Queue after a delay of 30 seconds doubled per attempt, at most 15 minutes, so
the five retries span about 15 minutes before the message moves to
`fumi-delivery-events-dlq`, which has no consumer. Provider-event reconciliation
updates evidence and never sends mail. It runs with each event, 60 seconds after
each send as a [mail task](mail-tasks.md), and in the
[hourly sweep](mail-tasks.md#the-hourly-sweep), separately from
[scheduled sends](#scheduled-sends).
`get_send_status` reads the submission and its recipients in one D1 batch, so a
recipient outcome never appears beside a submission state from before it was
projected.

A mail that could not be delivered, or a scheduled one that was held, also sends
a push to the browsers that may read the mailbox, whoever sent it
([web client: notifications](web-client.md#notifications)). The caller has
nothing to do for it.

## MCP Events (retired)

Status: removed on 2026-12-31
([#790](https://github.com/risu729/fumi/issues/790)). The runtime no longer
exposes `events/*` protocol methods, reads `WEBHOOK_ORIGINS`, runs scheduled
event delivery, or writes `mail_events` rows; `event_subscriptions`,
`event_callback_verifications`, and `mail_events` were dropped in migration
`0074`. The scope `mail:events` is gone too
([#877](https://github.com/risu729/fumi/issues/877)).

Historical decision trail:

- **2026-11-13 05:53 UTC (owner):** no production MCP Events consumer existed;
  Grok Bot uses the ordinary routing webhook.
- **2026-11-16 11:59 UTC (owner):** acceptance was deferred because `events/*`
  followed an unnumbered draft proposal not proxied by `mcp-portal`, leaving
  `WEBHOOK_ORIGINS` empty.
- **2026-11-20 17:13 UTC (owner):** when MCP Events resumes, subscriptions carry
  a post-routing event rather than `email.received`/`email.ready`, with no
  permanent subscribe tools until a subscriber exists
  ([ADR 0003](adr/0003-signed-notification-webhooks.md)).
- **2026-12-31 20:15 UTC (owner):** remove the unused draft implementation,
  `WEBHOOK_ORIGINS`, scheduled delivery pass, and unbounded `mail_events` D1
  writes ([#790](https://github.com/risu729/fumi/issues/790)). The pre-removal
  draft code is preserved in git at commit
  [`f2e94c2`](https://github.com/risu729/fumi/commit/f2e94c278257970e26d41707642b45fef20b8bab).
  Re-introduction is tracked separately and blocked until MCP Events is
  finalized as a standard and supported by `mcp-portal`
  ([#789](https://github.com/risu729/fumi/issues/789)).

## Activation checklist

Follow the [activation runbook](mail-activation.md) for targeted Queue and
subscription commands, the protected hostname and owner login.

Apply D1 migrations before activating new code. Verify sender domains and
current account quotas, configure the `EMAIL` binding and private grants,
provision the delivery Queue/DLQ and Email Sending event subscription, and
configure Access and the public origin. Do not infer this configuration from a
successful build.

Use controlled real-message acceptance after deployment: read an incoming
message over authenticated MCP, send an authorized reply, confirm one received
copy and its provider ID, and inspect sent content and per-recipient delivery
events. Compare Gmail forwarding and raw R2 capture independently. The
read/send/reply/provider-event acceptance above passed on 2026-11-11. Gmail
import and new retrieval features require their own migration and acceptance
evidence.

References:
[Access JWT verification](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/),
[Email Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/),
[delivery events](https://developers.cloudflare.com/email-service/reference/event-subscriptions/).
