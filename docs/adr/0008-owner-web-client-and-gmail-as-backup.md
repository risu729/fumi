# ADR 0008: fumi's own web client for the owner, and Gmail as a backup only

Status: accepted by the owner on 2026-11-29 at 15:49 UTC
("クライアント自作にするが、一旦 ロードマップ更新だけで実装は進めなくていい",
"build our own client, but for now only update the roadmap; do not start the
implementation"), choosing the recommended option of a subagent-reviewed
proposal. Not implemented. Amends the target state of
[ADR 0005](0005-capture-mail-delivered-directly-to-gmail.md): Gmail forwarding
is no longer planned for retirement. Amended on 2026-12-12 by
[ADR 0017](0017-track-what-is-still-owed-on-each-mail.md): each live mail and
SMS gets a `new` / `kept` / `done` state, so fumi now has that one piece of
mailbox state (still no read/unread).

Date: 2026-11-29

## Context

- The owner wants to stop using Gmail day to day, and is fine with keeping a
  forwarded copy in Gmail as a backup (owner, 2026-11-29 15:35 UTC). The owner
  still needs to write and send mail by hand, see verification codes at once,
  read mail, and check the inbox for mail the AI missed. Ongoing capture of
  Gmail SENT is not needed (same message).
- The owner sends by hand from Gmail "Send mail as" through Cloudflare Email
  Sending SMTP. Turning off fumi's forwarding to Gmail does not break that by
  itself: the identity was verified once, and Gmail then only needs the SMTP
  login. Google ends Gmailify and POP fetching (no new users after Q1 2026,
  existing users until January 2027,
  [Google Help](https://support.google.com/mail/answer/16604719)). "Send mail
  as" through a third-party SMTP server ending in January 2027 is reported by
  [SMTP2GO](https://www.smtp2go.com/blog/gmail-send-mail-as-ending/) and
  [ImprovMX](https://improvmx.com/guides/gmail-smtp-faq), not by that Google
  page (checked 2026-11-29).
- Mail sent to the Gmail address reaches fumi only through Gmail's own
  forwarding ([ADR 0005](0005-capture-mail-delivered-directly-to-gmail.md)).
  fumi cannot send as `@gmail.com`; Cloudflare Email Sending sends only from
  verified domains.
- fumi already has Access-protected reads, downloads, search, drafts, sends,
  replies, forwards and send status ([agent mail](../agent-mail.md),
  [outbound MCP](../outbound-mcp.md)), and per-message routing outcomes
  ([routing dispatch](../routing-dispatch.md)). It has no human screen, no HTML
  rendering and no mailbox state such as read/unread.

## Decision

- The owner's mail client is fumi's own small web client, served by the fumi
  Worker on its API origin behind the same Cloudflare Access protection, usable
  on a phone as an installable web app. It reads, searches, shows each mail's
  routing outcome so the owner can check what was not notified, and sends
  through fumi's existing outbound path, so hand-written mail stays in fumi's
  sent archive. Phase 4 of the [roadmap](../roadmap.md) carries it.
- Implementation does not start until the owner asks (owner, 2026-11-29 15:49
  UTC).
- Gmail stays as a passive backup and is not used day to day. fumi keeps
  forwarding to Gmail, and Gmail keeps forwarding mail sent to the Gmail address
  to fumi. The archive-only cutover of phase 2D becomes optional.
- Ongoing capture of Gmail SENT is dropped. Until the web client can send, mail
  the owner sends from Gmail stays outside fumi.

Not confirmed by the owner (agent proposals, in the roadmap as open choices):
the split of phase 4 into read, review, send and phone steps; a single "reviewed
up to" mark instead of per-message read state; Web Push or the Grok route for
verification codes, with Gmail's phone notifications in the meantime; how spam
is handled; removing the Gmail "Send mail as" identities once the web client can
send.

## Consequences

- The roadmap target state changes from "independent of Gmail, forwarding
  retired" to "fumi is the owner's mailbox, Gmail is a backup". Phase 2D keeps
  its verification item; the standalone ingress items stay, as an option.
- The web client is no longer low priority, but it is not started yet.
- The routing outcome on each row is meaningful only after the private policy is
  active and the [tayori](https://github.com/risu729/tayori) relay is live;
  until then every live mail is held without a notification.
- The web client brings new security work: script-free sandboxed display of mail
  HTML with remote content blocked, and state-changing routes that require a
  matching `Origin` and a non-cookie header (today a request without an `Origin`
  header passes the check in `src/http.ts`).
- The browser principal will need `mail:read`, `mail:draft` and `mail:send`
  grants. Sent records are owned per principal, so mail an agent sends under a
  `service:` principal does not appear in the browser's sent list.
- Known gaps stay: Gmail does not forward its spam or mail over 25 MiB, and
  routes that bypass fumi are not archived. The Gmail account stays reachable
  for them.

## Alternatives

- **Keep Gmail as the viewer.** It cannot show fumi's routing outcomes, its
  sends are not in fumi, and its external-SMTP sending is reported to end in
  January 2027.
- **Mail apps over IMAP through a mirror server** (for example Stalwart, with
  any IMAP app or Roundcube/SnappyMail). Best app experience and phone push, but
  a second mailbox with its own copy and state, outgoing mail that must be
  relayed and copied back into fumi, a separate host (inbound TCP to Workers is
  not generally available), and logins that Cloudflare Access cannot protect.
- **A JMAP API in fumi with an existing JMAP client.** Few clients (Thunderbird
  has none), native apps cannot log in through Access, and JMAP needs mailbox,
  keyword and change-state data fumi does not keep. The routing view would still
  be fumi-only.
- **A Cloudflare-native webmail app** (Cloud Mail, Agentic Inbox, Mailflare; see
  [web client options](../web-client-options.md)). Each keeps its own storage,
  so it means either a second copy of all mail or replacing its API, auth and
  stores. Its components and ideas remain usable in fumi's client.
