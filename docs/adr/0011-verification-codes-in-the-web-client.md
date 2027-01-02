# ADR 0011: Verification codes and previews for the web client

Status: accepted by the owner on 2026-12-11 at 03:34 UTC. The owner asked that
the web client let them copy verification codes and that server-side extraction
be examined separately if needed (03:16 UTC: "make verification codes copyable;
if extraction needs the server, examine that separately"). The design below was
reviewed by an independent subagent against the code before it went to the
owner, and the owner chose "go ahead with all the recommended options" on its
four choices. The extractor, the `mail_previews` storage, the Workflow step and
the backfill are implemented, the web client's list rows read the preview and
the code, and the mail page reads the code; the SMS rows and the push are not
yet. See [verification codes](../verification-codes.md). Amended on 2026-12-12
by [ADR 0017](0017-track-what-is-still-owed-on-each-mail.md): the push of
decision 4 also covers sign-in links, runs after the rules and owners and before
the classifier, so a classifier answer no longer matters to it, and a rule may
set push for other mail. Amended on 2026-12-11 by
[ADR 0014](0014-offer-sign-in-codes-and-links-to-pateat.md): the extracted code
is also offered, as `signIn.codes`, to an exclusive owner granted that field
(Pateat), and fumi records the sender's DKIM-verified domain for such offers.
Changed on 2026-12-11 at the owner's request (16:37 UTC, "do B"), on a
subagent-reviewed proposal with production timings: the step of decision 2 runs
at the same time as routing instead of after it. Routing (rules, owners, the
classifier and the notification webhook) took a median of 8 s, and the code
waited for all of it: live mail reached its code at a median of 20.9 s after
receipt. Neither step reads what the other writes, and the push of decision 4,
which reads the routing outcome, will run after both. Amended on 2026-12-24 by
[ADR 0029](0029-start-live-mail-near-the-catalog.md): a Durable Object extracts
and pushes the code of a new mail before the Workflow starts. The Workflow's
steps repeat what it did not finish. Amended on 2027-01-02 by
[ADR 0032](0032-give-side-effects-one-plugin-registry.md): the push is the
built-in plugin `web-push`, and its rows are in `plugin_deliveries`.

Date: 2026-12-11

## Context

- The web client list row planned in
  [ADR 0008](0008-owner-web-client-and-gmail-as-backup.md) carries the subject
  and a ~160-character preview of the text part. A code is often in neither: on
  the live mail of 2026-11-11 to 2026-12-11 (2,357 messages), 170 carried a
  code, 54 of them HTML-only (no text part) and only 35 with the code in the
  subject.
- The routing classifier ([routing policy](../routing-policy.md)) already reads
  mail bodies, but only for mail that no owner or rule decided, after
  `notifyReceivedAfter`, while a destination is set and within a daily call
  budget, so rule-matched mail
  ([routing dispatch](../routing-dispatch.md#production-notification-policy))
  never reaches it. Its answer has a fixed shape with no code.
- Since the owner stopped using Gmail day to day (ADR 0008), the phone no longer
  alerts on code mail; the roadmap listed "Web Push or the Grok route for
  verification codes" as open.

## Decision

1. **Fixed patterns, not a model.** `src/verification-code.ts` finds the code:
   the subject or the start of the body must name a code (`認証コード`,
   `verification code`, ...; words that also name booking numbers, such as
   `確認番号`, only with a typing or expiry cue), and a token next to that word
   is the code. Disagreeing candidates give no code. On the sample above it
   found 170 codes from 61 senders with no wrong code found by hand; it missed 7
   mails whose "code" is pictures named in words.
2. **Stored per live mail, computed per SMS.** A Workflow step beside routing
   writes the code and the list preview of each live (`email_routing`) mail into
   a new D1 table; a scheduled pass fills rows that are missing or built from an
   older extraction. SMS compute the code when read, from `sms_messages.body`.
   (Since 2027-01-02, [#788](https://github.com/risu729/fumi/issues/788), an
   SMS's row is stored with the SMS and read like a mail's, so that one
   statement reads the list.)
3. **One field** on the web client's list rows, mail page and push:
   `"code": {"value": "236213", "display": "L-236213"}` or `null`. `value` is
   copied, `display` is shown. MCP tools do not get the field.
4. **Push for code mail.** Every live mail with a code, received at most 10
   minutes before the push step runs, pushes to the owner's devices unless its
   routing ended in an owner lane or an ignore rule. An ignore by the classifier
   does not stop it: the classifier ignores codes the owner asked for, which are
   the ones the owner waits for. When routing has not decided yet (`waiting`,
   `held`), the push goes out anyway. SMS do not push; the phone shows them
   already.
5. **The code is in the notification text**, and the title names the sender
   address.
6. **Backfill** the preview rows for live mail since 2026-11-11 once; it reads
   stored text and HTML and sends nothing.

## Consequences

- D1 holds the code and preview of HTML-only mail, which it did not hold before
  (text mail is already in the search chunks). Retention follows the mail. D1
  Time Travel and anyone with D1 API access can read them, as with the search
  chunks.
- No new reader: `mail:read` already returns the same bodies, HTML included, to
  the browser and the AI clients that share the principal. SMS need `sms:read`
  (`mail:read` since 2026-12-31, [ADR 0010](0010-sms-from-the-owners-phone.md)).
- Nothing new goes to Anthropic, the routing webhooks, owners, logs or Workflow
  step state: the step writes D1 and returns only its status. Push payloads are
  encrypted to the device (RFC 8291). On the lock screen the code is visible
  unless Android redacts it.
- A phishing mail's code is shown like any other; the sender address is the only
  hint, as in Gmail's notification. The code is never acted on.
- A new sender's format can be missed; the preview still shows the text. Pattern
  changes bump `VERIFICATION_CODE_VERSION`, and the scheduled pass rebuilds the
  last 7 days.

## Alternatives

- **The Haiku classifier** returns the code: it never sees rule-matched or owner
  mail, runs only after the cutoff and within a budget, adds seconds per mail,
  and its digits would need checking against the text anyway.
- **Extract in the browser** from list data: HTML-only mail has no preview text
  there, and converting HTML on every list refresh means reading R2 per row.
- **Push only mail the routing rules mark urgent**: codes the owner requested
  would not alert, which is the case the Gmail notification covered.
- **Hide the code in the notification**: one more tap for every code.
