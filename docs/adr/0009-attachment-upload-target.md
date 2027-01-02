# ADR 0009: Upload attachment bytes to a single-use PUT target

Status: accepted by the owner on 2026-12-09. The owner asked for option B of the
attachment proposal if the Claude app still offered no file references for fumi
(06:03 UTC: "check whether format: byte is still unsupported, and if so
implement option B"), and chose an Access Bypass for `/api/uploads/` only, with
a WAF rate limit, at 06:09 UTC. Implemented. Two more paths without Access came
later; [paths without Access](../agent-mail.md#paths-without-access) lists all
of them.
[Amended on 2027-01-02](#amendment-2027-01-02-clean-up-at-the-next-upload):
expired uploads are deleted when the next one is created. Amends the 2026-11-18
decision in [MCP file transfer](../mcp-file-transfer.md#implications-for-fumi)
not to build an upload endpoint.

Date: 2026-12-09

## Context

- New outgoing attachment bytes reached fumi only as base64 in
  `upload_attachment.content_base64`. A model that writes that argument spends
  about one output token per byte, so the Claude app and Claude Code could not
  attach any real file. The workaround was to mail the file from the Gmail
  connector to fumi and then use `copy_attachment`.
- On 2026-12-09 at 06:05 UTC the Claude app (claude.ai) still showed no "FILE
  REFERENCES" note for fumi's `upload_attachment`, although it saw
  `format: "byte"`; the Gmail connector's `create_draft` had the note
  ([check](../mcp-file-transfer.md#client-checks-for-fumi-2026-11-17)).
- The same day, the code sandboxes of claude.ai chat and of a Claude Code cloud
  session both reached `https://fumi.takuk.me` (Cloudflare Access answered 401),
  and a Claude Code cloud sandbox sent a 10 MiB PUT through its egress proxy in
  full. Neither sandbox holds an Access credential.
- Cloudflare Access fronted every path of `fumi.takuk.me` with one application
  and an owner-only policy.

## Decision

- A new MCP tool
  `create_attachment_upload({ filename, content_type, size, sha256 })` records a
  pending upload and returns:

  ```json
  {
    "attachment_id": "att_5f0c…",
    "sha256": "89f71b11…",
    "size": 17,
    "filename": "test.txt",
    "content_type": "text/plain",
    "status": "pending_upload",
    "upload": {
      "url": "https://fumi.takuk.me/api/uploads/att_5f0c…",
      "method": "PUT",
      "headers": { "X-Fumi-Upload-Token": "<43 base64url characters>" },
      "expires_at": "2026-12-09T07:00:00.000Z"
    }
  }
  ```

  The client runs
  `curl -sS --fail-with-body -T <file> -H "X-Fumi-Upload-Token: <token>" <url>`.
  After a 200 response the attachment ID and SHA-256 work in drafts and sends
  exactly like an `upload_attachment` result.

- Access does not front `/api/uploads/` (an Access application with a Bypass
  policy for that path only, in risu729/infra). The upload token is the
  credential:
  - 256 random bits, returned once; D1 stores only its SHA-256.
  - It expires after 15 minutes and writes one file with the declared size and
    SHA-256. A body with other bytes is refused and does not consume it; five
    refused PUTs end the upload.
  - The handler re-resolves the creating principal's grant at PUT time, and the
    staged attachment belongs to that principal only (since 2026-12-31 to the
    [shared mailbox](0008-owner-web-client-and-gmail-as-backup.md#amendment-2026-12-31-one-shared-mailbox)).
    Nothing is sent without a separate send call over MCP.

- A WAF rate limiting rule covers `/api/uploads/`.

- The upload path follows the shapes of the MCP File Uploads draft
  (`io.modelcontextprotocol/files`: declared size and digest, an upload target
  with `url`, `method`, `headers` and `expiresAt`, a storage check before use),
  so a later switch to that extension changes only how the target reaches the
  client.

- Limits stay as decided on 2026-11-18 and 2026-12-08: 10 MiB per file, 16 MiB
  of attachments per message, 32 attachments. At most 16 uploads per principal
  may be pending.

## Consequences

- The Worker now answers one path without an Access JWT. Every other route still
  verifies the Access JWT itself, so a request that slips past the Access path
  rule to another path still gets 401. The upload handler checks method, path,
  length, encoding and token format before any D1 read, and the existing origin
  check refuses the workers.dev hostname and cross-origin browsers.
- The token enters model context and transcripts. Whoever reads it within 15
  minutes can only upload the bytes already declared. Prompt-injected mail could
  make the model create an upload of its choosing, which `upload_attachment`
  already allows.
- Whoever learns only the upload URL, without the token, can end that upload
  with five wrong-token PUTs. The ID is a random UUID and the WAF rate limit
  applies; the client then creates a new upload.
- Workers Logs record request headers with heuristic redaction, which hides
  `x-fumi-upload-token` (checked in production). The token is useless once its
  PUT succeeds, and the PUT that carries it is the only request that does.
- A scheduled stage deletes uploads 15 minutes after they expire, with any R2
  object they left. Staged attachments themselves still have no expiry, as
  before.
- Not covered: a client that can neither reach fumi.takuk.me nor substitute
  files (the Grok bot keeps its `$file:` route through `upload_attachment`).
  Whether a sandbox reaches the host depends on its own network settings. fumi
  does nothing for a client that cannot: another of the owner's agents sends the
  mail (owner, 2026-12-24 14:14 UTC).

## Verification

Production, 2026-12-09, after infra
[#225](https://github.com/risu729/infra/pull/225) (token Zone WAF Write) and
[#226](https://github.com/risu729/infra/pull/226) (Access Bypass app and rate
limit ruleset) were applied:

- A claude.ai chat created a 3 MiB file in its sandbox, called
  `create_attachment_upload`, and PUT the file with curl: 200 `stored`
  (`att_b59a6ffb-e968-4e8b-bab7-2cd114234d0d`). A second PUT to the same URL got
  404 `upload_not_found`. `preview_email` resolved the attachment with its size,
  filename and content type. No mail was sent.
- A new upload with other bytes of the declared size got 422 `content_mismatch`;
  the correct bytes to the same URL and token then got 200 `stored`
  (`att_2b31abfe-0629-4a50-90a9-b81d6b517342`).
- Without Access credentials: `GET /api/uploads/att_<uuid>` reaches the Worker
  (405), `PUT /api/uploads/foo` gets the Worker's 404, and `/mcp`,
  `/api/admin/...` and `/api/uploadsX` still get Access 401. Protected resource
  metadata is unchanged.
- Workers Logs show `x-fumi-upload-token` as `REDACTED` on every PUT.
- The rate limiting rule reads back as deployed and enabled. Bursts of 15 and 40
  requests from a cloud session did not trigger it: that egress rotates over
  about 16 addresses (160.79.106.144-159), so no single IP passed 10 requests in
  10 seconds. Edge 504 rows on the path are Cloudflare's own
  `nginx-ssl early hints` requests, not client traffic.

## Alternatives

- **Access service token** for the PUT, keeping Access on every path: the client
  must hold a long-lived secret. claude.ai chat has no safe place for it, and in
  a Claude Code environment every session, including ones reading untrusted
  mail, would hold it. Rejected by the owner (2026-12-09 06:09 UTC).
- **R2 presigned PUT**: the S3 key fumi would hold could write the whole mail
  bucket, and the URL exposes the account ID on a foreign origin
  ([proposal reasoning](../mcp-file-transfer.md#implications-for-fumi)).
- **Wait for Claude app file references**: no date, and the 2026-11-17 and
  2026-12-09 checks found none for fumi.
- **fumi fetches the file from a GitHub repository** at a given commit, checked
  against the declared size and SHA-256, for a client that cannot reach
  `fumi.takuk.me` ([issue 655](https://github.com/risu729/fumi/issues/655)): the
  file would stay in Git history, and an MCP caller would name what fumi fetches
  into outgoing mail. A private repository also needs either a GitHub credential
  in fumi, which every principal that may draft or send could read through, or a
  short-lived URL from the client. Rejected by the owner (2026-12-24 14:13 and
  14:14 UTC), also when the host cannot be allowed.
- **Tell clients in the tool descriptions and server instructions** to upload
  before asking for approval to send, and what to do when the PUT cannot
  connect: rejected by the owner (2026-12-24 14:14 UTC) as not the MCP server's
  job.

## Amendment (2027-01-02): clean up at the next upload

The owner chose option B of
[#784](https://github.com/risu729/fumi/issues/784) on 2027-01-01 at 18:00 UTC
("B"), after both options were explained.

- `create_attachment_upload` itself deletes uploads that expired more than 15
  minutes ago, with any R2 object they left, as `create_attachment_download`
  does for its rows ([ADR 0028](0028-attachment-download-target.md)). A daily
  sweep deletes those that no later call did. This replaces the stage of the
  five-minute schedule in [Consequences](#consequences).
- The bytes still go to `outbound/attachments/<attachment_id>` directly, where
  the stored attachment stays. An R2 lifecycle rule there would delete stored
  attachments, so none may cover that prefix.
- Option A, not chosen: write to a prefix of its own with a one-day lifecycle
  rule, and copy the object when the upload completes. It needs no cleanup code
  for R2, but copies every file through the Worker.
- Upload and download share one module for their tokens, the checks before
  storage and the second check of the grant. What differs on purpose stays
  apart: an upload lasts 15 minutes, ends at the fifth counted failure and needs
  `mail:draft` or `mail:send`; a download lasts 5 minutes, is used up by its
  first GET and needs `mail:read` and an unchanged file.
- The paths without Access are described in one place,
  [paths without Access](../agent-mail.md#paths-without-access), instead of each
  ADR amending the others.
