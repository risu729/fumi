# ADR 0021: Flag spam, close it, and give rules and the classifier the signals

Status: accepted by the owner on 2026-12-12 (the request below). Decisions 1 to
7 are implemented: after the batch check (below, "Rollout") the live prompt has
the spam paragraph and `allowSpamIgnore` is on (owner, 2026-12-12 15:48 UTC).
Agents chose, unconfirmed by the owner, that `-is:spam` also lists imported and
sent mail, and that decision 6 loaded images for a job held before outcomes were
stored (the backlog held while no destination was configured); no such job is
left, and [#771](https://github.com/risu729/fumi/issues/771) removed that case
on 2027-01-01.
[Amended on 2027-01-02](#amendment-2027-01-02-mail-that-answers-sent-mail):
whether a mail answers one the owner sent. Amends
[ADR 0017](0017-track-what-is-still-owed-on-each-mail.md) (a new reason code and
a flag on the routing decision) and
[ADR 0019](0019-prefetch-remote-mail-images-at-receipt.md) (decision 5's spam
boolean is this flag).

Date: 2026-12-12

## Context

On 2026-12-12 at 04:11 UTC the owner asked:
"Send the spam score, Authentication-Results and other useful metadata to
owners, rules and Haiku, so that a rule drops spam or the prompt judges it from
them (a To that does not fit the From, such as mail unrelated to povo reaching
the povo address; npm's address really gets some). Ignore spam, and add a new
spam boolean." At 04:51 UTC, on the remote image proposal: mail treated as spam
must not load remote images by itself, neither at receipt nor in the viewer,
until the owner presses a button
([ADR 0019](0019-prefetch-remote-mail-images-at-receipt.md) decision 5).

Measured over 2,638 live mails of 2026-11-11 to 2026-12-11 (2026-12-12):

- Cloudflare's `X-CF-SpamH-Score` is 0 to 4 and does not tell spam from wanted
  mail (sign-in codes scored 3, phishing 1); 45 mails lack it.
- DMARC: pass 2,595, fail 18, none 25. The 43 non-passes are mostly wanted mail
  (human replies through forwarding, small senders).
- The useful signal is the address: the owner gives every service its own
  address, and spam reaches an address from a sender with no link to that
  service (sales mail to a package registry's address, a fake document notice to
  a generic one). Many genuine platforms also send for a service from their own
  domain (payment, support, recruiting platforms), so the mismatch needs
  judgement, not a fixed rule.

[ADR 0017](0017-track-what-is-still-owed-on-each-mail.md) gave routing four
outcomes, the `authDomain` rule input (Cloudflare's verdict, the value owners
get as `authenticatedDomain`, [sender authentication](../dkim.md)), sender
notes, and a classifier `ignore` only where an authenticated sender's note
allows it.

## Decision

1. **Signals, computed once per live mail and the same everywhere** (agent):
   - `recipient`: the address the mail was delivered to, lowercase (the envelope
     recipient). Empty for mail Gmail relayed back, whose envelope recipient is
     fumi's own, and for an SMS.
   - `dmarc`: the result word of Cloudflare's single `dmarc` result (`pass`,
     `fail`, `none`, ...), read by position as `authDomain` is; empty when there
     is none.
   - `spamScore`: `X-CF-SpamH-Score` when exactly one such field is in
     Cloudflare's run and it is digits only; else absent.

   `dmarc` and `spamScore` are read with `authDomain` from the original's header
   and kept beside it (`routing_auth_domains`). `recipient` comes from the
   receipt.

2. **Rules** read `recipient` and `dmarc` as strings, like `authDomain` (the CEL
   subset has no numbers, so `spamScore` stays out of rules). A rule may set
   `spam: true`, only with the outcome `ignore`.

3. **The classifier** gets a `fumiChecks` object beside `untrustedMail`:
   `{ recipient, authDomain, dmarc, spamScore }`, all fumi's own readings, never
   the mail's. Its output gains the built-in reason code `spam` (answered with
   `ignore`). The prompt's spam paragraph (owner's policy, written over MCP)
   explains the address rule.

4. **The spam flag.** fumi stores a boolean `spam` on the routing decision
   (`routing_dispatch_jobs.spam`): 1 when a rule with `spam: true` decided, or
   the classifier answered reason code `spam`; 0 for any other decision; NULL
   while undecided and for decisions made before the flag. MCP
   `routing_outcome.spam`, the web client's outcome line ("Spam") and search
   (`is:spam`, `-is:spam`) show it.

5. **What spam closes.** A spam answer is `ignore` (state `done`) only while the
   policy's new switch `allowSpamIgnore` is on; off, it is `leave` with the
   flag. The switch starts off and is turned on after the batch check (decision
   7). What spam never closes, whatever the switch: an answer that is also a
   security alert or urgent (those notify: a phishing "security alert" then
   notifies, the safe error), an answer under the policy's minimum confidence
   (`leave`, flagged), and an SMS (`leave`, flagged; ADR 0017 item 12). Owners,
   rules that decide first, and the code and sign-in-link push are not affected.
   *Amended on 2026-12-24 (owner, 09:07 UTC):* a
   [second model](../routing-policy.md#second-model-before-closing) must also
   decide to close the mail; otherwise it is `leave`, flagged.

6. **Remote images** ([ADR 0019](0019-prefetch-remote-mail-images-at-receipt.md)
   decision 5): `mayLoadRemoteImages` answers no for a live mail whose decision
   has `spam` 1 or that routing has not decided yet, and yes for imported mail
   and a decided live mail with `spam` 0 or NULL. Receipt-time fetching turns on
   with it.

7. **Batch check before the switch.** The prompt with the spam paragraph runs
   over the period's live mail with Message Batches; every `spam` answer is
   listed for the owner. The live policy gets the paragraph after that list
   shows no wanted mail, and `allowSpamIgnore` is turned on when the owner
   agrees.

## Rollout (2026-12-12)

The batch check ran Haiku 5.5 with Message Batches over the 1,050 live mails
received in the 14 days before 2026-12-12 14:40 UTC (6 more held: text over 24
KiB), with the live instructions and sender notes, each mail's `fumiChecks` and
the spam paragraph. The paragraph says that most recipient addresses are made
for one service and named after it, that some are general-purpose or receive
mail forwarded from the owner's Google or Outlook mailboxes (the model judges
which; the owner asked for no list of shared addresses), and that `dmarc` and
`spamScore` are hints. Its text is private configuration.

- First paragraph: 25 `spam` answers, 9 right (phishing that imitates an AWS
  bill to a service address, one of which the live classifier had notified; cold
  sales to an organization address; cold mail to service and forwarding
  addresses) and 16 wrong: the owner's own Google Drive ownership invitations
  and acceptances between their accounts (12), working notes the owner mailed to
  service addresses (2), a company's applicant system writing to the address
  named after the company, and a group company writing to the address named
  after its parent.
- Second paragraph (adds the recruiting platform as a link, "never spam" for
  mail from the owner's own accounts and notifications about the owner's own
  accounts, files, orders or applications, and `uncertain` when unsure): 9
  `spam` answers, exactly the 9 right ones, none urgent, confidence 0.7 to 0.9.
  The 16 mistakes became `policy_exclusion` (13) or `uncertain` (3).

The owner chose to add the second paragraph and close spam at once: policy 5
(paragraph, 15:49 UTC) and policy 6 (`allowSpamIgnore` on, 15:52 UTC). The same
batch checked the sender notes for ADR 0017 step 4 (in docs/mail-state.md).

The paragraph changed on 2026-12-28 (policy 10): it now names impersonation of a
person or the recipient's organization, and says when an SMS is spam
([check](../routing-policy.md#spam)).

## Consequences

- The first classification of a mail no rule read costs one R2 header read and
  one D1 write for its signals (rows written before them are read once more);
  later reads are one D1 row. Rules read the original only when they name
  `authDomain`, `dmarc` or `answersSentMail`.
- A sender can make `dmarc` empty (`pass` only with an `authDomain`), and can
  write `spamScore` when Cloudflare wrote none; both are hints, documented as
  such.
- Genuine mail carrying third-party text (GitHub comments, support replies) can
  push the classifier to `spam`. The batch check, the switch, and the flag shown
  in search (`is:spam`) keep that visible and reversible: a wrongly closed mail
  is reopened with `set_mail_state`.
- A live mail shows no remote images until routing decides it, usually within a
  minute, and none while routing is turned off or has no configuration. Receipt
  fetching runs once, right after routing: a mail routing has not decided by
  then (an owner still answering, a classifier error) is not fetched at receipt,
  and loads from its senders at opening once decided, as before ADR 0019.
  Fetching at receipt also skips live captures that do not notify, which opening
  still loads (agents, 2026-12-12).

## Alternatives

- **A fixed rule per address**
  (`recipient == "service@example.com" && authDomain != "service.example"`).
  Kept possible (decision 2), but too many genuine platforms send for a service.
- **Use `X-CF-SpamH-Score` as the gate.** It does not discriminate (Context).
- **Send the signals to owners too** (`spamSignals` offer field), as the owner's
  words list. Deferred (agent): the two owners act only on codes and login
  notices and would not read it; it is one offer field to add when an owner
  needs it.
- **Close spam from the first day.** The switch costs one policy write and lets
  the owner see the answers first.

## Amendment 2027-01-02: mail that answers sent mail

[#815](https://github.com/risu729/fumi/issues/815) asked which further signals
rules and the classifier should get. The owner chose on 2027-01-02 at 10:11 UTC,
on a decision card, to add only whether a mail answers one the owner sent, and
to take it to production.

Measured over the 1,723 live mails of 2026-12-13 to 2027-01-02:

- 145 answer a mail sent from fumi, and each comes from the exact domain of a
  recipient of that mail. None is spam. The classifier called 6 of them urgent
  security alerts, all of them wrongly: they answered the owner's own inquiries
  to support desks. It was `uncertain` about 9 more.
- In 44 mails `authDomain` was set and `dmarc` empty, because Cloudflare's field
  ended its run. All are genuine.

Decisions:

1. **`answersSentMail`** is a field of the one catalog, so rules, plugins and
   the classifier's `fumiChecks` all get it. What it means, and why it asks for
   the domain as well as the Message-ID:
   [fields](../plugins.md#mail-that-answers-sent-mail).
2. **A failed read is never `false`**: a rule waits, and the classifier gets
   `null`.
3. **`dmarc` is read when `authDomain` is set**, also from a field that ends
   Cloudflare's run. This amends decision 1. `authDomain` already rests on that
   same `pass`, so a rule that trusts `dmarc == "pass"` now trusts exactly what
   one on `authDomain` does. Rows stored before keep their
   empty value.

Left out, with what was measured:

- **S/MIME signatures**: 81 mails, all good, from senders `authDomain` already
  tells. Checking one takes 0.7 to 1.2 seconds, which the classifier would wait
  for. [ADR 0024](0024-verify-smime-signatures.md) stays display
  only.
- **BIMI certificates**: on 620 of 1,689 mails that are not spam and on none of
  the 34 spam mails, so a missing one says nothing. They take up to 2 seconds.
  [ADR 0018](0018-show-bimi-logos-verified-by-fumi.md) stays display only.
- **Hosts of the links**: 28 of 106 genuine mails link only to other domains,
  and a fake AWS bill linked to the real one.
- **The separate DKIM, SPF and ARC results**: `authDomain` already sums them up.
- **Attachment names**: none of the wrong answers found needed them.
- **`spamScore` in rules**: it does not discriminate (Context), and a sender can
  write it.
