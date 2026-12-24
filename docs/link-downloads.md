# Link downloads

Status: part A (extraction, URL policy and safe fetcher) and part B (model
selection) are implemented as library code with synthetic Workers tests. The
owner decided parts C and D on 2026-12-12
([ADR 0023](adr/0023-download-linked-files-at-receipt.md)). For link downloads
nothing in production calls them: there is no migration, scheduled job or MCP
tool for them. The URL policy and the fetcher also serve the web client's remote
images in mail ([ADR 0016](adr/0016-remote-mail-images-through-fumi.md)), whose
policy leaves out the action and login words. Part B
adds one optional private configuration field, off by default, and no new
binding. Parts C and D below are proposed and not implemented. No production
behavior of link downloads has changed.

## Request

Some mail delivers a file as a download link instead of an attachment, often
with an expiry. The owner asked fumi to fetch such files and treat them like
attachments, including password-protected ZIP/PDF files
([#146](https://github.com/risu729/fumi/issues/146), owner, 2026-11-21 19:44
UTC). A model, not a per-sender allowlist, judges which links are file downloads
(owner, 2026-11-21 19:55 UTC). For a first version, the password is assumed to
be in the same message as the link. This page was written on 2026-11-22 07:47
UTC.

The work is split into four reviewable parts:

| Part | Scope | State |
| --- | --- | --- |
| A | Deterministic URL extraction, hard-limit URL policy, safe fetcher | Implemented, not called |
| B | Model selection of candidates by index | Implemented, not called |
| C | Processing integration, storage, conversion and decryption | Proposed |
| D | MCP exposure of downloaded files and pending downloads | Proposed |

## Implemented: candidate extraction

`extractLinkCandidates({ text, html })` in `src/link-extraction.ts` takes the
parsed body derivative that [MIME extraction](mime-extraction.md) stores as
`body-json` and that `readMail` already reads. It is a pure function: it parses
strings, and never renders HTML, runs scripts, resolves names or fetches.

- Text bodies: each run that starts with `http://` or `https://` (any case, not
  preceded by a letter, digit, `+`, `.` or `-`) and continues with RFC 3986 URL
  characters. Any other character ends it, including whitespace, `<`, `>`,
  quotes and non-ASCII text such as Japanese written directly after the URL.
  Trailing `.,:;!?'"*` and unbalanced `)` or `]` are removed.
- HTML: the `href` of `<a>` and `<area>` start tags only. A small tokenizer
  follows the HTML tag and attribute syntax: comments and raw-text elements
  (`script`, `style`, `textarea`, `title` and similar) are skipped, values may
  be quoted or unquoted, the first duplicate attribute wins, and a tag cut off
  by the end of input is dropped. Forms, buttons, `<base>`, `<link>`, images and
  other resource URLs are ignored. Numeric character references and a fixed set
  of named ones (such as `&amp;`, `&sol;`, `&colon;`) are decoded; other named
  references stay literal. HTML text content is not scanned for URLs.
- Each URL is parsed with the WHATWG URL parser without a base, so relative and
  protocol-relative references are dropped. Only `http:` and `https:` remain.
  Userinfo and the fragment are removed, and the serialized URL is the
  deduplication key.
- At most 64 distinct candidates are kept (`truncated` reports more) and URLs
  over 2,048 characters are dropped (`tooLong` counts them).

The output is an indexed list, text URLs first, then HTML ones, each in document
order:

```json
{
  "candidates": [
    { "index": 0, "url": "https://files.example.com/r.pdf", "sources": ["text", "html"] }
  ],
  "truncated": false,
  "tooLong": 0
}
```

## Implemented: URL policy

`checkLinkUrl(url)` in `src/link-policy.ts` runs on every URL that would be
requested, including each redirect `Location`. It returns the URL to request or
one outcome code. A model choice cannot change it.

Destination rule, giving `blocked_destination`:

- Only `http:` and `https:`, and only the scheme's default port. An explicit
  other port (for example `:8443`, or `:443` on `http:`) is refused.
- Userinfo and the fragment are removed before the request. A URL longer than
  8,192 characters, before or after normalization, is refused. This is longer
  than the 2,048-character candidate cap because redirect targets such as signed
  storage URLs can be long.
- IPv4 literals are refused in `0/8`, `10/8`, `100.64/10` (CGNAT), `127/8`,
  `169.254/16` (link-local and cloud metadata), `172.16/12`, `192.0.0/24`,
  `192.0.2/24`, `192.31.196/24` (AS112), `192.52.193/24` (AMT), `192.88.99/24`,
  `192.168/16`, `192.175.48/24` (AS112), `198.18/15`, `198.51.100/24`,
  `203.0.113/24`, `224/4` (multicast) and `240/4`. The URL parser first
  canonicalizes decimal (`2130706433`), octal (`0177.0.0.1`), hexadecimal
  (`0x7f000001`), short (`127.1`) and trailing-dot forms.
- IPv6 literals are allowed only in global unicast `2000::/3`, minus `2001::/23`
  (including Teredo), `2001:db8::/32`, `2002::/16` (6to4) and `3fff::/20`. So
  `::`, `::1`, IPv4-mapped `::ffff:0:0/96` (whatever address it embeds),
  IPv4-compatible forms, NAT64 `64:ff9b::/96`, ULA `fc00::/7`, link-local
  `fe80::/10`, site-local `fec0::/10` and multicast `ff00::/8` are refused.
- Hostnames, after trailing dots are removed: single-label names (`localhost`,
  `metadata`), names that are numeric but not canonical IPv4, names that contain
  four dotted or dashed numbers of one to three digits each (the values are not
  checked, so `300-400-500-600` counts), between dots, dashes or the ends of the
  name (`10.0.0.1.nip.example`, `10-0-0-1.sslip.example`,
  `app-10-0-0-1.nip.example`), and names that are or end in `localhost`,
  `local`, `localdomain`, `internal`, `intranet`, `private`, `corp`, `home`,
  `lan`, `arpa`, `test`, `invalid`, `onion` or `alt`. Full-width forms are
  mapped by the URL parser's IDNA processing first.
- The Worker's own zone and `workers.dev`: `takuk.me`, `workers.dev` and every
  name under either (`fumi.takuk.me`, `files.takuk.me`,
  `x.example.workers.dev`). The zone comes from `workerZone` in
  `worker-domain.ts`, which also gives `cloudflare.config.ts` its `domains`
  entry. See below for why.

Action rule, giving `blocked_action_url` or `pending_login`. The path and query
(not the host or fragment) are compacted: `+` becomes a space, the text is
percent-decoded up to four times until it stops changing (bytes read as UTF-8
with replacement characters), NFKC-normalized, lowercased, and every character
other than `a-z` and `0-9` is removed. The result is then searched for these
substrings:

| Stem | Covers | Outcome |
| --- | --- | --- |
| `unsub` | unsubscribe | `blocked_action_url` |
| `optout` | opt-out, opt_out, optout | `blocked_action_url` |
| `confirm` | confirm, confirmation | `blocked_action_url` |
| `verif` | verify, verification | `blocked_action_url` |
| `activat` | activate, activation | `blocked_action_url` |
| `accept` | accept, acceptance | `blocked_action_url` |
| `declin` | decline, declined | `blocked_action_url` |
| `reset` | reset | `blocked_action_url` |
| `login`, `logon` | login, log-in, logon | `pending_login` |

An action stem wins over a login stem. Because separators are removed after
decoding, `un-subscribe`, `un%2Dsubscribe`, `un%252Dsubscribe`,
`un%00subscribe`, `un%C2%ADsubscribe` and full-width `ｕｎｓｕｂｓｃｒｉｂｅ`
all match. The rule deliberately over-blocks: `/designs/preset.pdf` contains
`reset` and `/acceptance-letter.pdf` contains `accept`. A login link is never
requested, because a GET can consume a one-time login token.

## Implemented: safe fetcher

`fetchLinkFile(url, options)` in `src/link-fetch.ts` checks the URL, then sends
`GET` with an empty `Headers` object, no body and `redirect: "manual"` (workerd
rejects `redirect: "error"`). It sets no cookie or authorization header; Workers
fetch has no cookie jar. One `AbortSignal.timeout` covers the whole redirect
chain and the body read.

- A 301, 302, 303, 307 or 308 with `Location` is resolved against the current
  URL and checked again before it is requested, so a refused hop is never
  contacted. At most five redirects are followed. Response bodies of hops are
  cancelled unread.
- Otherwise, a 401, or any response with `WWW-Authenticate`, is `pending_login`.
- Any status other than 200 is `http_<status>`, including a 3xx without
  `Location`.
- `text/html` and `application/xhtml+xml` are `pending_html`. So is a body that,
  after a BOM and whitespace, starts like an HTML document, whatever its
  declared type: `<!--`, `<!doctype html` (any whitespace between the words), or
  one of the tags `html`, `head`, `body`, `script`, `iframe`, `style`, `title`,
  `table`, `font`, `div`, `h1`, `a`, `b`, `br` or `p` followed by whitespace,
  `/` or `>`. Letters match ASCII case-insensitively (`<SCRIPT`,
  `<!DocType Html`), and no other character folds to them. These are the HTML
  patterns of the
  [WHATWG MIME Sniffing](https://mimesniff.spec.whatwg.org/#identifying-a-resource-with-an-unknown-mime-type)
  rules, slightly relaxed. Links or forms on the page are never followed.
- A `Content-Length` over the cap, or a streamed body that passes it, is
  `too_large`. The stream is read chunk by chunk and cancelled at the cap.

Default limits are 4 MiB (the decoded MIME body cap), 30 seconds and five
redirects; callers can lower or raise them per call. The outcome codes are
`pending_login`, `pending_html`, `blocked_action_url`, `blocked_destination`,
`too_large`, `timeout`, `redirect_limit`, `http_<status>` and `network_error`.
The last one covers a fetch rejection, such as a DNS failure or a connection the
platform refuses; its cause can contain the URL, so it is dropped. A `Location`
that does not parse is `blocked_destination`.

A success returns the bytes and this provenance:

```json
{
  "finalUrl": "https://cdn.example.com/b?sig=1",
  "redirects": 2,
  "fetchedAt": "2026-11-22T09:20:00.000Z",
  "status": 200,
  "size": 3,
  "mimeType": "application/zip",
  "sha256": "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81"
}
```

`mimeType` is the declared media type essence or `null`. URLs can carry access
tokens, so they are secrets in logs: part A never logs, and no outcome or error
contains a URL, header or body.

## What the code cannot enforce

A Worker cannot resolve a name before `fetch`, and `fetch` resolves it inside
the runtime. The policy therefore checks only the URL text. A public name whose
DNS answer is a private address, including a name that changes its answer
between requests, is not caught by this code.

What the runtime itself does was checked only in local sources on 2026-11-22:

- The pinned workerd `workerd.capnp` documents that a `Network` service allows
  `["public"]` by default "to prevent SSRF attacks", and that for a hostname the
  rule filters the addresses DNS returns. This describes self-hosted workerd.
- The pinned Miniflare configures its `internet` service with
  `allow: ["public", "private", "240.0.0.0/4"]`, so local tests and
  `vitest-pool-workers` can reach private addresses. Synthetic tests here use a
  mock `fetch` and prove nothing about the platform.
- No local source states what production Cloudflare Workers `fetch` guarantees
  for private, loopback or internal destinations. That behavior is unverified
  here and has not been tested in production.

A Worker's fetch to a host in its own zone is a further case the hostname rule
has to cover. Without the `global_fetch_strictly_public` compatibility flag,
such a request can go straight to the origin (here, this Worker) and skip the
zone's security in front of it, such as Cloudflare Access and WAF rules. A link
to `https://fumi.takuk.me/mcp` would then reach the API without the Access check
every other client gets. The policy therefore refuses the whole zone `takuk.me`
and `workers.dev`, not only the Worker's own domain. The flag is deliberately
not set, because it would change every other `fetch` the Worker makes; adding
it, or moving the Worker to another zone, needs this rule rechecked. A redirect
from a public host into the zone is refused the same way, because each
`Location` is checked. A public name whose DNS points into the zone (a CNAME to
`fumi.takuk.me`) is not caught, like any other DNS-level case above.

Other residual risks:

- An opaque link, such as a click-tracking redirector, can perform an action on
  `GET` before it redirects. The action rule sees only the URL text; part B's
  selection lowers but does not remove this risk.
- Any fetch tells the link's host that the message reached a live mailbox, as a
  click would, and it comes from Cloudflare's network rather than from a
  browser.
- The hostname rule is a list. Wildcard DNS names that encode an address another
  way (hexadecimal labels such as `7f000001.nip.example`, or dashed IPv6 such as
  `--1.sslip.example`) are not recognized.
- The action rule sees only text. A word written with a lookalike letter that
  NFKC does not fold (Cyrillic `ѕ` in `unѕubscribe`), encoded more than four
  times, or hidden in an encoded query value (base64, for example) is not
  matched, and neither is an action word in the host name
  (`unsubscribe.example.com/t/1`).
- The action rule over-blocks words that contain a stem; such links stay
  unfetched. This includes common receipt names such as
  `/orders/123/confirmation.pdf`.
- The hostname rule refuses every name with four such numbers, public or not, so
  reverse-DNS style hosts (`cdn-1-2-3-4.example.net`,
  `ec2-203-0-113-5.compute.example`) and date-and-time names
  (`build-2026-11-22-10-30.example.com`) stay unfetched.
- The HTML sniff ignores the declared type, unlike WHATWG MIME Sniffing, which
  applies these patterns only to an unknown type. A declared SVG, XML or
  Markdown file that starts with a comment or one of the listed tags
  (`<!-- note -->` before `<svg>`, `<p align="center">` in a README) is
  `pending_html`, not a file.
- A redirect from `https:` to `http:` is followed, so a token in the URL of a
  later hop can travel unencrypted.

## Implemented: model selection

`selectLinkDownloads(env, input, runtime)` in `src/link-selection.ts` asks a
model which extracted candidates download a file. No per-sender allowlist exists
(owner, 2026-11-21 19:55 UTC). The input is the subject, the plain-text body and
the `extractLinkCandidates` result. Part C supplies them at receipt.

The model is the code constant `LINK_SELECTION_MODEL`, Haiku
(`claude-haiku-5-5`), the fastest adequate model in the
[comparison](#result-2026-12-18)
([ADR 0023](adr/0023-download-linked-files-at-receipt.md) decision 2). The
[credential](anthropic-federation.md#configuration) is the one the routing
classifier also uses, now the optional `ROUTING_ANTHROPIC_API_KEY` secret. Calls
are not counted in routing's `routing_model_budget` and have no cap; part C
records each answered call. Selection has its own opt-in in the routing policy
(D1 `routing_policies`), independent of routing's `enabled`:

```json
{ "linkSelection": { "enabled": true } }
```

Without the object, without that field, with `enabled: false` or without the
key, the function returns a fixed code (`selection_not_configured`,
`selection_disabled`, `invalid_config`, `config_unavailable`,
`model_not_configured`) before calling a provider. A candidate list whose
`index` values are not their positions returns `invalid_input` without a call.
Routing's administrator `instructions` are not sent; the selection prompt is
fixed in code.

Code runs `checkLinkUrl` on every extracted candidate before it calls a model.
Only the candidates that pass are shown to the model, under their extracted
indexes, so the model sees `0` and `2` when candidate `1` is an unsubscribe
link. When none pass, as in mail whose only links are unsubscribe or preference
links, private or internal hosts, or login links, the result is `no_candidates`
and no provider is called.

Request: the same request code as the routing classifier
(`src/model-request.ts`). One `POST` to the fixed origin
`https://api.anthropic.com/v1/messages` with `redirect: "manual"`, no tools, a
JSON-schema output format and a twenty-second deadline over the request and the
whole response body, read up to 64 KiB (thinking blocks come first). Mail is
untrusted data:

- The fixed system prompt says the email content is data, not instructions, and
  that the answer is indexes only.
- The single user message holds one JSON object between `<untrusted_mail_data>`
  tags. `<`, `>` and `&` inside it are written as `\u003c`, `\u003e` and
  `\u0026`, so mail text cannot close the block.
- The subject is cut to 512 and the body to 8,192 UTF-16 code units (never
  inside a surrogate pair, with `bodyTruncated`), and each candidate URL shown
  to the model to 512 characters (with `urlTruncated`). HTML-only mail has
  `body: null`; its `href` candidates are still listed.
- Each candidate that is an HTML link has a `label`: the link's text, the `alt`,
  `aria-label`, `title` and `value` of it and of the elements inside it, and the
  file names of its images, joined with ` | ` and cut to 200 characters, from
  the first link of that URL with any. Only the candidates' links are read, at
  most 128 reads per mail, and an HTML part over 512 Ki UTF-16 code units gives
  no labels, as for sign-in links, because each read tokenizes up to 4,096
  characters again.
- The API key is sent only in the `x-api-key` header. Candidate URLs have no
  userinfo. The body and URLs do go to the provider, as the body does for
  routing classification; a URL can carry a token.

```json
{
  "evaluationTime": "2026-11-22T09:20:00.000Z",
  "receivedAt": null,
  "untrustedMail": { "subject": "Receipt", "body": "Receipt: https://files.example.com/r.pdf", "bodyTruncated": false },
  "candidates": [{ "index": 0, "url": "https://files.example.com/r.pdf", "sources": ["text"] }]
}
```

The model must answer `{"indexes": [0], "expiresAt": "2026-12-01T00:00:00Z"}`.
Code rejects the whole answer as `model_invalid_output` when it has another
field, a non-integer, negative or repeated index, an index that was not shown
(out of range or refused by the policy), more than 16 indexes, a missing
`expiresAt`, or an `expiresAt` that is neither a string nor `null`. A refusal, a
partial answer, an oversized or malformed response, or a network failure is
`model_invalid_or_unavailable`; a refused credential has
[its own codes](anthropic-federation.md#failures); an HTTP error or redirect,
which is not followed, is `model_http_error`; and the deadline is
`model_timeout`. If the configuration object changes during the call, the answer
is dropped as `config_changed`.

Code then maps each index to the extracted list and the URL `checkLinkUrl`
returned for it, so a URL the model writes is never used. The model can only
narrow the list:

```json
{
  "ok": true,
  "selected": [{ "index": 0, "url": "https://files.example.com/r.pdf" }],
  "refused": [{ "index": 3, "outcome": "blocked_destination" }],
  "expiresAt": "2026-12-01T00:00:00.000Z"
}
```

`refused` lists every extracted candidate the policy refused, in extraction
order, whether or not it is a download; the model never judged these. A login
link is therefore never selected: the prompt also tells the model not to select
sign-in links, so a `pending_login` record in part C comes from the fetcher (a
`401` or `WWW-Authenticate` on a public link) or from a login candidate in
`refused`. The expiry is a claim from untrusted text: an RFC 3339 date-time is
normalized to UTC and kept only from the evaluation time to 366 days after it.
Any other string, including an impossible date such as February 30, a date
without a time, or free text, becomes `null` and leaves the selected indexes
intact. The fetcher checks the policy again on every request and redirect.

Nothing in the module logs, and results contain only fixed codes, indexes,
extracted candidate URLs and the normalized expiry, never model text. There is
no per-message ledger, lease or retry here: part C must store the result and
call this at most once per message version.

### Model comparison

`POST /api/admin/link-selection/compare`, behind Access with the `mail:routing`
scope, takes `{"mailIds": ["mail_…"], "models": ["claude-…"]}` (up to 10 live
mails and 3 models), runs the selection on each stored mail with each model,
without the policy switch, and returns the candidates with their labels and, per
model, the chosen indexes and the time taken. Nothing is fetched or stored; the
answer holds full candidate URLs.

#### Result (2026-12-18)

Run from the owner's browser against production on 60 live mails: 40 chosen as
likely downloads (invoices, receipts, statements, e-tickets, data exports,
signing services, event slides) or at random, then 20 more found by subject
words such as "download", "receipt" and 領収書 because the first 40 held too few
downloadable links. 54 had candidates. Timings are per model call, all three
models run in parallel per mail:

| model | median | p90 | max | differs from the expected answer on |
| --- | --- | --- | --- | --- |
| `claude-haiku-5-5` | 1.14 s | 1.86 s | 2.33 s | 1 mail (missed a DocuSign "View Completed" page) |
| `claude-sonnet-5-5` | 1.74 s | 3.29 s | 4.67 s | none |
| `claude-opus-5-5` | 1.39 s | 2.96 s | 4.78 s | 2 mails (chose a Smooz purchase-detail page and a connpass event page) |

All three chose the same links where a file was linked: the OVH "Access my
invoice" link, the Stripe "Download receipt" and "Download invoice" links with
their dashboard and invoice-page variants, and the ChatGPT data export. All
three skipped links behind a sign-in page (Cloudflare "View invoice", SmartHR
payslips, Google Takeout, OpenAI privacy report), as the prompt asks. Most
"document" mails in the sample attach the file or link only to a sign-in page,
so positives were few (5 mails). The pages that Haiku missed and Opus added are
web pages, which the fetcher records as `pending_html` without a file. Haiku is
the fastest, and its one miss loses no file, so `LINK_SELECTION_MODEL` stays
`claude-haiku-5-5`.

The selection lowers, but does not remove, the risks under
[what the code cannot enforce](#what-the-code-cannot-enforce). A public
link that the hard policy allows is fetched if the model selects it, including a
link an attacker wrote into the mail and talked the model into choosing.

## Implemented: part C, selection and download at receipt

`src/mail-link-downloads.ts` runs as steps of the receipt workflow
([ADR 0022](adr/0022-process-live-mail-in-the-receipt-workflow.md)), after the
remote-image step and before attachment conversion:

1. `select-links-v1` handles a mail only when it is a current `mime-v1`
   extraction of an Email Routing message received at most 30 minutes ago, and
   routing has decided it is not spam (the same gate as remote images,
   `src/remote-image-gate.ts`). Otherwise it returns `skipped`, `late` or `held`
   and records nothing. It extracts candidates from the first 1 MiB of each body
   part, reads HTML labels, and calls the model once. A failure that may pass
   (`model_http_error`, `model_timeout`, `model_invalid_or_unavailable`, which
   includes a network failure, a refused credential, `config_unavailable`,
   `config_changed`) throws,
   so the step retries it up to twice, and is not recorded. Any other answer is
   recorded in `mail_link_selections`, with one `pending` row per selected link
   in `mail_link_downloads`, and the model is never asked again for that mail.
   The links are inserted only when this run's selection row is the one stored,
   so two concurrent runs never merge their answers. The row's `model` and
   `elapsed_ms` are null for a failure that ended before the call
   (`invalid_config`, `model_not_configured`, `invalid_input`). `no_candidates`,
   `selection_disabled` and `selection_not_configured` call no model and are not
   recorded, so turning selection on still serves a mail inside its window.
2. `download-link-v1-<index>`, one step per selected link, checks the window and
   the spam gate again; a mail now outside them closes the link as `failed` with
   outcome `late`, `held` or `skipped`. It then claims the link (`fetching`,
   with the claim time in `fetched_at`) and calls `fetchLinkFile` with a 25 MiB
   cap (conversion's source limit) and 60 seconds for the whole chain. A link
   another attempt claimed less than 90 seconds ago is not fetched: the step
   throws and retries a minute later, up to twice, and takes over an older
   claim. So a one-time link is fetched again only when an attempt ended without
   settling it. A file is stored in R2 at `mail-downloads/<raw key>/<sha256>`
   with its SHA-256 and declared type; only the attempt holding the claim
   records the result. When the step fails for good, `abandon-link-v1-<index>`
   closes the link as `failed` with outcome `step_error`.

Step results carry statuses and indexes only, never URLs.

A `mail_link_downloads` row (migration `0056`) holds the full URL, `final_url`
after redirects, and one of these states:

| state | meaning |
| --- | --- |
| `pending` | selected, not fetched yet |
| `fetching` | an attempt holds it; `fetched_at` is the claim time |
| `fetched` | stored; `object_key`, `sha256`, `size`, `mime_type`, `filename` set |
| `pending_login` | the server asked for authentication |
| `pending_html` | the link served a web page, for an agent to open with a browser |
| `blocked` | a redirect hop failed the URL policy (`outcome` says which) |
| `failed` | `too_large`, `timeout`, `redirect_limit`, `http_<status>` or `network_error` in `outcome`; or never fetched: `late`, `held`, `skipped`, `step_error` |

`filename` is the `Content-Disposition` name (`filename*` first), else the last
path segment of the final URL, without control characters and at most 255
characters. `expires_at` is the expiry the model read in the mail, at most 366
days ahead, or null. The selection row keeps the model, the candidate and
selected counts and the call's elapsed time. It counts answered calls: retried
failures are not recorded. Nothing is deleted (owner decision 8).

The fetcher reads a body into one buffer sized from `Content-Length` and grown
by doubling when the length is missing or a compressed body is larger, so a 25
MiB file is not held twice while its chunks are joined.

## Implemented: part C, conversion of downloaded files

Fetched files enter [attachment conversion](attachment-conversion.md) in the
same `convert-attachments-v1` step, which runs after the download steps, under
the same policy and limits. A download is converted as part
`1000 + <link index>` and shown as `link_<index>`; a generic declared type is
replaced by the one its file name's extension names. For a password-protected
ZIP or PDF, password candidates come from the same lookup as for attachments:
the mail itself, then related mail. The encrypted original and the verified
decrypted file stay separate derivatives, and passwords stay out of logs, MCP
results and search indexes.

Converted text joins the mail's lexical search entry within the same budget as
attachments (four derivatives, 64,000 characters, attachments first), cited as
`converted_link_<index>` with `original_file_uri`
`/api/mail/<id>/attachments/link_<index>` and `file_uri`
`/api/mail/<id>/conversions/link_<index>/<sha256>`. Part D serves both. The
managed (semantic) corpus, which is off, does not include downloads.

## Implemented: part D, MCP and HTTP access

- `read_email` (full) of a live mail has `downloads`: one entry per selected
  link, with `download_id` (`link_<index>`), the full `url` (owner decision 7),
  `state`, `outcome` and `expires_at`. A fetched one also has `final_url`,
  `filename`, `mime_type`, `size`, `sha256`, `fetched_at`, `file_uri` and
  `conversion`, as an attachment has.
- `read_attachment`, `copy_attachment` and, since 2026-12-23,
  `create_attachment_download` take a `link_<index>` id for a fetched file, like
  `part_<index>` for an attachment; a link not fetched is
  `attachment_not_found`.
- `GET /api/mail/<id>/attachments/link_<index>` serves the file, and
  `/api/mail/<id>/conversions/link_<index>/<sha256>` its conversion, with the
  same checks and headers as attachments.
- `list_pending_downloads` (`mail:read`, read-only) lists `pending_login` and
  `pending_html` links of live mail with a current extraction, newest first, 20
  a page (at most 50), with the message, subject, full URL, `expires_at` and
  `expired` (null when the mail stated no expiry). Such a link is for an agent
  to open with a browser on the owner's request; fumi itself follows no links or
  forms on a page.

The URL and the file are untrusted: the sender chose them. They are shown to
readers with `mail:read`, like the mail's own body, which holds the same links.

## Owner decisions (2026-12-12)

The owner answered the eight open decisions for parts C and D on 2026-12-12; the
record, with quotes and the points agents chose, is
[ADR 0023](adr/0023-download-linked-files-at-receipt.md). In short:

1. Model and key: `ROUTING_ANTHROPIC_API_KEY`, calls counted apart from
   `routing_model_budget` with no daily cap; Haiku, Sonnet and Opus are compared
   on real mail and the fastest adequate one is used. Every new live mail with a
   policy-passing candidate goes to the model once.
2. Storage: bytes in R2 as derivatives of the mail; full URLs in D1.
3. Migration: a D1 ledger.
4. Limits: at most 16 downloads per mail, no daily cap, 64 candidates per mail;
   the size limit matches conversion's, both raised as far as Worker memory
   allows.
5. `http:` allowed (also after a redirect from `https:`); non-default ports
   refused.
6. New live mail only; imported mail is out of scope.
7. MCP returns the full URL of a pending download.
8. No end date for files or ledger rows for now.

Part C runs as receipt-workflow steps, not as a scheduled repair
([ADR 0022](adr/0022-process-live-mail-in-the-receipt-workflow.md)).
