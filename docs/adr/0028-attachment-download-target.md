# ADR 0028: Hand out attachment bytes through a single-use GET target

Status: accepted by the owner at 2026-12-23 20:29 UTC, who chose
"第2段階だけ作る" ("build only stage 2") over also returning the bytes inside
the MCP result and over not building it. The choice said that `/api/downloads/`
answers without a login and that a leaked token can expose that one file.
Implemented and [checked in production](#verification). Amends
[ADR 0009](0009-attachment-upload-target.md) and
[ADR 0010](0010-sms-from-the-owners-phone.md), which name the only paths without
Access, by adding a third. The details below that the owner's choice does not
name are an agent's.

Date: 2026-12-23

## Context

- `read_attachment` returns `https://fumi.takuk.me/api/mail/…`, which needs a
  Cloudflare Access login. A client of the Cloudflare MCP Portal holds a
  credential for `mcp.takuk.me` only, so it can read the mail but not save its
  attachment ([issue 625](https://github.com/risu729/fumi/issues/625): a
  23,377-byte receipt PDF).
- `include_image` returns the bytes of an image, not of other files.
- The clients the owner uses run commands, and some already reach
  `fumi.takuk.me`: a claude.ai chat uploaded a file from its sandbox on
  2026-12-09 ([ADR 0009](0009-attachment-upload-target.md#verification)).

## Decision

- A new MCP tool `create_attachment_download({ message_id, attachment_id })`,
  for principals with `mail:read`, returns:

  ```json
  {
    "message_id": "mail_…",
    "attachment_id": "part_1",
    "filename": "receipt.pdf",
    "mime_type": "application/pdf",
    "size": 23377,
    "sha256": "89f71b11…",
    "download": {
      "url": "https://fumi.takuk.me/api/downloads/dl_5f0c…",
      "method": "GET",
      "headers": { "X-Fumi-Download-Token": "<43 base64url characters>" },
      "expires_at": "2026-12-24T00:05:00.000Z"
    }
  }
  ```

  The client runs
  `curl -sS --fail-with-body -o <file> -H "X-Fumi-Download-Token: <token>" <url>`
  and compares the file's SHA-256 with `sha256`.

- It covers a mail's attachments (`part_<n>`) and the files fumi downloaded from
  its links (`link_<n>`, [ADR 0023](0023-download-linked-files-at-receipt.md)).
  Converted files, sent mail and the original MIME are out of scope.

- Access does not front `/api/downloads/`. The token is the credential:
  - 256 random bits, returned once; D1 stores only its SHA-256.
  - It lasts 5 minutes and answers one GET. The first GET with the right token
    uses it up before any byte is sent, so of two at once only one gets the
    file, and a broken transfer needs a new call of the tool. A request with a
    wrong token gets 404 and does not use it up.
  - The GET checks the creating principal's grant and `mail:read` again, and
    serves the file only while the mail's extraction is still current and the
    file still has the SHA-256 the tool returned.

- A principal may have 16 unused, unexpired downloads.

- The zone's rate limiting rule for the paths without Access also covers
  `/api/downloads/`.

## Consequences

- The Worker answers a third path without an Access JWT, and the first that
  returns mail content. Whoever has both the URL and the token within the 5
  minutes, before the client uses them, can read that one file.
- The token enters model context and transcripts. An agent that follows
  instructions in a hostile mail could write the URL and token somewhere public,
  and a stranger could then fetch the file. An agent with `mail:send` can
  already forward the mail; for one with only `mail:read` this is a new way out.
  Mail stays untrusted data, and the tool's description says to pass the token
  to nobody.
- The token goes in a header, not in the URL, so that it stays out of URL logs,
  and a program that opens the bare URL, such as a link preview, neither gets
  the file nor uses up the download.
- Workers Logs record request headers with heuristic redaction, which hides
  `x-fumi-download-token` (checked in production). A request
  refused before the token is used, such as a `HEAD`, leaves a live token in its
  headers for at most 5 minutes.
- A client that cannot run a command or reach `fumi.takuk.me` gains nothing.

## Alternatives

- **Return the bytes in the MCP result** as an embedded resource, for clients
  that cannot reach fumi: limited to about 4 MiB, and Claude's hosted connector
  was reported to refuse such results for binary files
  ([94746](https://github.com/anthropics/claude-code/issues/94746), closed as
  completed, and
  [93946](https://github.com/anthropics/claude-code/issues/93946), closed as
  stale). It can be added later without changing this decision.
- **Return base64 as text:** about 31,000 characters for the 23 KB PDF, which
  the model reads and then has to type again to save the file.
- **Support MCP `resources/read`:** the issue reports that it fails through the
  Portal.
- **An R2 presigned GET:** rejected for the reasons ADR 0009 gives for the
  presigned PUT.

## Verification

Production, 2026-12-23, after infra
[#637](https://github.com/risu729/infra/pull/637) (Access Bypass app and rate
limit) was applied and
[#644](https://github.com/risu729/fumi/pull/644) was deployed with migration
`0063`. The file was a synthetic PDF of 1,352,711 bytes, sent by fumi to one of
the owner's own addresses:

- A Claude Code cloud session called `create_attachment_download` through the
  Portal and used curl in its container, without an Access login. A wrong token
  got 404 `download_not_found`. The right one then got 200 with the size and
  SHA-256 the tool had returned, and the same request again got 404. The table
  was empty afterwards.
- Without Access credentials: `/api/downloads/x` and an unknown
  `dl_<uuid>` get the Worker's 404 and a `POST` its 405, while
  `/api/downloads`, `/api/downloadsx` and `/mcp` still get Access 401.
- Workers Logs show `x-fumi-download-token` as `REDACTED` on all three GETs.
- The rate limiting rule reads back with `/api/downloads/` in its expression.
  It was not tripped on purpose.
- Clients saw the new tool only after the Portal's own sync, 36 minutes after
  the deploy. A session that was already open kept its old tool list.

The same file from other clients on 2026-12-24, each with 200, the right size
and SHA-256, then 404 for the second GET. Workers Logs show both pairs of
requests:

- Muse at 03:20 UTC, with curl in its own VM. Its client has a list of allowed
  tools, and it had to add the new one first.
- ChatGPT (the owner's Dot agent) at 04:12 UTC, with curl on the owner's
  ThinkPad. ChatGPT's own sandbox was not tried.

Not checked: a claude.ai chat and Codex. Each needs a way to run a command that
can reach `fumi.takuk.me`.
