# ADR 0017: Track what is still owed on each mail, and four routing outcomes

Status: accepted by the owner on 2026-12-12 03:38 UTC ("aren't outcome and state
settled together with the rule proposal?"), together with the owner-only rules
page that lists every rule and the classifier prompt (private, like the rules
themselves). The owner's earlier choices are quoted where they apply; choices
marked "(agent)" were made by agents and are not confirmed by the owner. The
draft was reviewed by an independent subagent against the code. Being
implemented: [mail state](../mail-state.md#status) lists what is done. Amends
[ADR 0008](0008-owner-web-client-and-gmail-as-backup.md), which says fumi has no
mailbox state; [ADR 0011](0011-verification-codes-in-the-web-client.md) decision
4 (push); and [ADR 0014](0014-offer-sign-in-codes-and-links-to-pateat.md), whose
alternatives rejected Cloudflare's `Authentication-Results` as a gate (item 9
says why routing reads it; since the ADR 0014 amendment of 2026-12-12, owners
read it too). [ADR 0021](0021-flag-and-close-spam.md) adds the reason code
`spam`, the `spam` flag on the routing decision and the `recipient` and `dmarc`
rule inputs.

Date: 2026-12-12

## Context

- The owner, 2026-12-11 16:44 UTC:
  "should fumi have a tag for whether a mail has been dealt with? Without it, it
  gets hard for agents to find the mail nobody has dealt with... until now I
  used the Gmail inbox for this". The Grok inbox bot (risu729/techo) uses
  Gmail's INBOX label as that mark: its 1.5-hour sweep hands each new thread on
  and removes INBOX when nothing is left for the owner, and keeps mail the owner
  must answer (ack `mail:keep`). Fumi has no such mark, so once the sweep moves
  to fumi nothing tells an agent "nobody dealt with this one".
- This is not the reading position the owner dropped on 2026-12-09 16:39 UTC
  ("isn't a 'seen up to here' mark unnecessary?"). That asked whether the owner
  had looked; this asks whether anything is still owed, by anyone, and is
  changed only by an explicit act.
- SMS never reach Gmail, so today an SMS that is not notified is read by nobody.
- The routing outcome `ignore` means two things today: the classifier's
  `ignore`, which must carry the reason `policy_exclusion`
  (`src/routing-policy.ts`), means "can wait for the sweep", while a rule
  `ignore` such as Kogane's scheduled login notices means "nothing to do". The
  dispatch job state `ignored` also covers the notification cutoff
  (`received_before_cutoff`), and `held` covers every case where no decision was
  reached, low confidence included (the confidence check runs before the
  security check).
- `notify` (today `review`) wakes only the Grok bot through tayori. The owner
  asked for a separate way to reach the phone (2026-12-11 17:15 UTC
  "also, where is it decided whether to notify me?", 17:16 UTC "the web push
  feature is needed"). Web Push subscriptions exist in the web client
  (`src/web-push.ts`); only its test button sends today.

## Decision

### State of each mail

1. Every live mail original (`email_routing`) and every SMS received after the
   start time (item 18) has one of three states (owner, 2026-12-11, choosing the
   recommended option of the proposal over a plain to-do/done):

   | State | Meaning | Set by |
   | --- | --- | --- |
   | `new` | Nobody has decided anything yet | default: no stored decision |
   | `kept` | Someone looked and something is still owed (Gmail's `mail:keep`) | an agent or the owner, with a note |
   | `done` | Nothing is owed | an agent or the owner; or routing (item 7) |

   "To do" is `new` or `kept`. A mail still `new` a day later is the oversight
   signal. Imported mail and sent mail have no state. Threads are per message,
   as in Gmail: a new reply in a done thread arrives `new`. A reply sent through
   fumi changes nothing.

2. **Changing it over MCP** (agent): `set_mail_state` with up to 50
   `mail_`/`sms_` IDs; `state` `kept` or `done` (`new` cannot be set; a mistake
   is corrected by setting the other); optional `expected_state`, refused per ID
   when the state differs, so an agent acting on an old read cannot overwrite a
   newer decision; a self-reported `actor` (`^[a-z][a-z0-9_-]{0,63}$`, not `web`
   or `model`, which only fumi writes; `rule:<id>` and `owner:<pluginId>` cannot
   be given because of the colon); and a plain-text `note` of at most 500
   characters, required for `kept`. Every Portal client shares one principal, so
   each stored change also records the verified principal ID beside the actor.
   The web route sets `web` itself. Each ID changes only that original: the same
   message delivered to two fumi addresses is two originals, and grouping relies
   on untrusted headers. Setting the state a mail already has changes nothing.

3. **Scopes** (agent): a new scope `mail:state` that adds to `mail:read` (as
   `mail:routing:write`, retired on 2027-01-02, added to `mail:routing`); `sms_`
   IDs also need `sms:read`, since mail scopes grant no SMS (`mail:read` reads
   them since 2026-12-31, [ADR 0010](0010-sms-from-the-owners-phone.md)). The
   Worker that knows the scope deploys before the scope is added to
   `MAIL_GRANTS`.

4. **Reading** (agent): search operators `is:new`, `is:kept`, `is:todo` and
   `is:done` (live mail only; with copies collapsed a message is to do while any
   live copy is, and the copy returned is a to-do one) and
   `rfc822msgid:<Message-ID>`; `read_email` and `read_sms` return the state with
   its time, actor and note, the last 10 changes, and for mail the states of the
   message's other copies; `search_sms` takes a `state` filter;
   `get_mail_health` adds counts of mail `new` for over a day and `kept` for
   over seven days. `in:inbox` keeps its meaning and its description says it is
   not the to-do list. `is:` is refused as `unsupported_query` today, so no
   existing query changes.

5. **Web client** (agent): a "To do" choice in the list's filter sheet beside
   "Not notified", a small mark for "Kept" and "Done" on rows, and "Done",
   "Keep" and "Reopen" on the mail page with the last change.

6. **Who closes `kept`** (owner, 2026-12-11 17:15 UTC
   "so the bot properly sets this to done, right? Once it has dealt with it"):
   the bot that finished the work, the owner's Done button, or the inbox sweep
   for leftovers its records show as finished. Fumi never moves `kept` to
   `done`.

### Routing outcomes

7. Routing has four outcomes (owner, 2026-12-11 16:54 UTC
   "should it be split into notify, leave as is, or ignore? And there is also an
   unknown state"; the stored names change too, 17:11 UTC "isn't it fine to
   change the stored names?"):

   | Outcome | Wakes the bot | State | From |
   | --- | --- | --- | --- |
   | `notify` (was `review`) | now | stays `new` | a rule, the classifier, or fumi's own failure notifications (ADR 0007, owner failures) |
   | `leave` (new) | no; the sweep reads it | stays `new` | a rule, the classifier, a low-confidence answer, the cutoff |
   | `ignore` | no | `done`, actor `rule:<id>` or `model` | an `ignore` rule; the classifier only as item 12 allows |
   | `unknown` (was `hold`/`held`) | no | stays `new` | no decision yet (model error, budget, size, configuration); retried as today |

   The rule outcome `unresolved` stays: it sends the mail on to the classifier.
   An owner answering `handled` sets `done` with actor `owner:<pluginId>`.
   `done` is written only at the moment a rule or the classifier decides
   `ignore`, or an owner answers `handled`, and only while the mail is `new`: it
   never overrides an agent or the owner, and the cutoff never closes mail. Dead
   jobs, owner failures and pending jobs stay `new`. A stored classifier
   `ignore` with `policy_exclusion` from before this change means `leave`
   (agent).

8. Low confidence (under the policy's minimum, or `uncertain`) becomes `leave`
   instead of being held, since the sweep reads it anyway (agent). This changes
   the order: a security alert, or `urgent: true`, now wins over low confidence
   and notifies; today low confidence is checked first and holds it.

9. Rules get an `authDomain` input: the From domain when the
   `Authentication-Results` that Cloudflare's MX wrote reports `dmarc=pass` for
   that `header.from`, else empty (owner, 2026-12-12 02:27 UTC, on the rules
   page). It is read by position exactly as the mail page reads it
   ([web client: authentication](../web-client.md#authentication)), which fails
   closed when Cloudflare's block is missing, doubled or out of place. It is
   empty for mail relayed through Gmail, whose DMARC result can rest on Google's
   ARC (agent). Fumi's own DKIM check (`authenticatedDomain`, ADR 0014) stays
   for owners: it refuses a signature whose `d=` is a subdomain of the From
   domain (for example `d=mg.example.com` for `example.com`) and mail that
   passes DMARC by SPF alone, so many senders the rules name would get no domain
   from it. ADR 0014's remaining reason, that the result does not say whether
   `To` was signed, matters for owners that act on a code for that address, not
   for a rule that decides by sender (agent).
   *Amended on 2026-12-12 (owner, ADR 0014 amendment):* fumi's own DKIM check is
   gone; owners' `authenticatedDomain` and sign-in links read the same
   Cloudflare field ([sender authentication](../dkim.md)), and Gmail-relayed
   mail gets a domain when its ARC set was sealed by Google (the owner trusts
   Google's ARC, 04:19 UTC). `authDomain` should use the same function when it
   is implemented, so rules and owners agree. Every rule that decides by sender
   names `authDomain`, because From can be forged. `channel` (`"mail"` or
   `"sms"`, already a rule input) must be named by any rule meant for SMS, so a
   mail rule cannot close an SMS by accident.

10. With item 9, the statements that no fumi decision reads Cloudflare's result
    (`src/mail-auth.ts`, the web client's and DKIM docs) change with the
    implementation.

### The classifier

11. **Prompt** (owner, 2026-12-11 17:26 UTC
    "you mean the ones that match, filtered by recipient and sender, right?";
    2026-12-12 03:18 UTC "it is leave when nothing applies, so is there any need
    to write it in the prompt?", "remove the needless parts from the prompt"):
    common rules sent with every call and cached, listing only the `notify`
    cases; then only the sender notes that match this mail. A note is a closed
    list of what that sender's mail may be `ignore`d for, with the reason code
    to use; anything it does not list follows the common rules. Everything else
    is `leave` without listing it. The output shape is fixed by the
    structured-output schema, not by prompt text.
12. **What the classifier may close** (owner, 2026-12-11 16:55 UTC
    "ads that cannot be turned off may be ignored if they are worthless... Haiku
    alone can do that, right?"): its `ignore` closes mail only when a matched
    note allows it with that reason code; otherwise it becomes `leave`. A note
    that allows `ignore` must match by `authDomain` (agent); notes matched only
    by From, To or an SMS number may never allow it, since those are not
    authenticated. So a crafted mail cannot close itself, SMS are never closed
    by the classifier, and mail matching no note is never closed by the model.
    This replaces the policy's single `allowModelIgnore` switch and needs new
    reason codes in the output schema (today `ignore` allows only
    `policy_exclusion`). *Amended on 2026-12-24 (owner, 09:07 UTC):* a
    [second model](../routing-policy.md#second-model-before-closing) must also
    decide to close the mail; otherwise it is `leave`.
13. Kogane's login notices: the owner `kogane-login-notice` (thread "Let Kogane
    claim its own login notices") answers `handled` for logins Kogane made,
    which closes them. A login it does not claim is never closed by a rule: the
    owner chose (2026-12-12 02:27–02:29 UTC) to delete the per-sender login
    rules once Kogane claims its own, so other logins reach the security rule
    and notify, and SBI Securities notices go to the classifier with a sender
    note (app logins `ignore`, main site and others `notify`; the channel is
    only in the body).

### Push

14. Separately from the outcome, a mail can push to the owner's subscribed
    devices (owner, 2026-12-11 17:18 UTC "I mean I want the push but the Grok
    bot need not start"). Push does not change the state.
15. Codes and sign-in links: a live mail with a verification code, or with the
    sign-in link the mail list shows (ADR 0014's strict reading, with a verified
    domain), pushes when it is at most 10 minutes old, whichever rule matched,
    unless an owner answered `handled` or an `ignore` rule decided it. As ADR
    0011 decided, a mail whose routing has not decided yet pushes anyway; the
    classifier's answer never matters to it, and the step does not wait for or
    pay for a classifier call (owner, 2026-12-12 02:30–02:33 UTC). The
    notification names the sender and carries the code as ADR 0011 says; for a
    link it says "Sign-in link" and the link's domain, not the URL (agent). SMS
    still do not push. ADR 0011's "routing ended in an owner lane" means the
    same as `handled`, because a lane that answers `not_applicable` passes the
    mail on. *Amended on 2026-12-12 (owner, 11:10–11:20 UTC):* codes and links
    push through a rule, not through code fumi hard-codes. A rule may leave out
    its outcome and set `push: true` (a push-only rule): it decides nothing, so
    the next rule decides the outcome, and it pushes the mail it matches unless
    `ignore` without `push` decided the mail, from a rule or the fallback (item
    17). Only a push-only rule may read `hasCode` (an unexpired code the mail
    list shows) and `hasSignInLink` (the link the mail list shows); the push
    step supplies them after the code and sign-in link steps, so routing and its
    notification do not wait. A rule may still have both an outcome and `push`.
    The 10-minute window, expired codes and links, a copy already pushed and SMS
    stay conditions of the push itself. The live rule `hasCode || hasSignInLink`
    replaces the hard-coded push (agent's rollout: the inputs first, then the
    rule, then the removal). *Amended on 2027-01-02 (owner,
    [#809](https://github.com/risu729/fumi/issues/809)):* every rule may read
    `hasCode`, `hasSignInLink` and `signInLinkHost`; a rule with an outcome
    reads them without regard to expiry
    ([fields](../plugins.md#fields)).
16. Other mail: a rule may set `push: true` with any outcome, for example one
    personal sender's mail as `leave` with push (owner, 2026-12-11 17:18 UTC).
    The classifier sets push only for a security notice the owner may not have
    caused (agent). *Amended on 2026-12-12 (owner, 11:10 UTC):* the classifier
    sets no push. Its `security_alert` is always `notify` and urgent, so the
    Grok bot already warns the owner; a push would repeat it.

### Order of the rules

17. Owners first; then rules decided by sender (`authDomain`), including
    `ignore` rules, before the urgent subject rules, so a sender known to be
    noise is not woken by a word in its subject; then the urgent subject rules;
    then `leave` rules by sender or recipient, kept to skip the classifier's
    cost (owner, 2026-12-12 02:19–02:24 UTC "not going through Haiku is
    important"); then the cutoff and the code and link push, both before the
    classifier; then the classifier. This changes the order: today the cutoff is
    checked before any rule.

### Start, storage and rollout

18. **Start** (agent): one setting, the state start time. Earlier mail and SMS
    have no state, so the to-do list does not begin with every live mail. It is
    set when step (c) of item 20 goes live, so routing already closes what it
    should. Right after that, an agent marks `kept` the newest live message of
    each thread then in Gmail INBOX, found with `rfc822msgid:`.
19. **Storage** (agent):
    `mail_states(raw_key, kind, state, received_at, changed_at, actor, principal, note)`
    holds only decisions (`new` = no row after the start time), indexed for the
    to-do list; history in `mail_state_changes`. The state is never part of an
    owner offer or a notification payload.
20. **Rollout** (agent): (a) the state tables, MCP tools and web buttons, with
    no start time yet, so no mail counts as `new` and only explicit marks exist;
    (b) after the routing configuration moves to D1 tables (thread "Edit live
    routing rules and prompt over MCP"; owner 2026-12-12 03:40 UTC), the outcome
    names, `leave`, `authDomain`, the new reason codes and sender notes, and
    push, as migrations on those tables, reading old and new names until stored
    rows are rewritten; (c) the new rules and prompt go live and the start time
    is set; (d) the INBOX threads are marked `kept`. Notification payloads
    already built keep their bytes on retry; tayori passes the body through and
    the Grok bot reads only `category` and `urgent`.

## Consequences

- Agents and the owner can find mail nobody handled (`is:todo`, "To do"),
  including SMS.
- A wrongly closed mail is the hardest mistake to notice, so only rules and
  `authDomain`-matched sender notes close mail, the actor and reason are kept,
  and a scheduled review can list yesterday's `is:done` mail closed by the
  model.
- The Grok inbox bot must set states and later read `is:todo` instead of Gmail
  INBOX (techo work, not fumi). Until it does, Gmail INBOX and fumi's state can
  disagree.
- Every MCP tool output that names an outcome changes its enum (`review` →
  `notify`, `held` → `unknown`, plus `leave`).
- Implementation of item 7 (agent): rules, settings and tool inputs take the new
  names. `routing_dispatch_jobs.state` keeps its values (`held` and `ignored`
  drive retries and the due index); a nullable `outcome` column (migration 0048)
  holds the outcome. Until 2027-01-01 the readers also translated what was
  stored under the old names; migration 0084
  ([#771](https://github.com/risu729/fumi/issues/771)) rewrote those rules,
  classifier answers and jobs, and the readers know only the new names since.
  The notification payload keeps
  `classification.outcome: "review"` on the wire, so payloads already built keep
  their bytes and tayori and the Grok bot, which read only `category` and
  `urgent`, need no change. The policy's `allowModelIgnore` is still accepted
  but has no effect: until sender notes (item 12) exist, a classifier `ignore`
  is `leave`.
- Implementation of routing's `done` (agent): written in the same D1 batch as
  the job update that holds the lease, with principal `fumi:routing`, as an
  insert that does nothing when a row exists or the item was received before the
  start time (or no start time is set). An `ignore` fallback has no rule and
  closes nothing. An owner's `handled` closes the mail at ingress or in the
  routing pass; one that arrives later (a receipt or a lookup) closes it on the
  next pass only while the job is still due.
- Implementation of item 9 (agent): `channel` was not a rule input before, only
  an owner input, so rules gained both `authDomain` and `channel`. A rule is
  evaluated for an SMS only when it names `channel`, as an owner manifest is (no
  rule in production named an SMS sender then). Routing reads `authDomain` only
  when some rule names it, keeps it per original bytes in `routing_auth_domains`
  (migration 0049), and holds the mail (`auth_domain_unavailable`) when the
  original cannot be read, rather than evaluate with an empty value. Rule usage
  counts mail whose domain routing has not read as `auth_domain_unread`.
- Implementation of items 11 and 12 (agent): sender notes are rows of
  `routing_sender_notes` and `routing_sender_note_ignores` (migration 0052)
  written with each policy, edited with `update_routing_policy`'s `sender_notes`
  (the whole list). A note matches by `authDomain`, `from` or `to`, exact and
  lowercase; only an `authDomain` note may list reason codes, and a call's
  output schema offers only the built-in codes and those of its matched
  `authDomain` notes. The matched notes follow the instructions in the system
  prompt. `allowModelIgnore` is kept as the switch for the classifier's `ignore`
  rather than removed: off, a note-allowed `ignore` is `leave` too, which is the
  evaluation step the rules page put before the classifier closes mail. A
  closing `ignore` is the job's outcome `ignore` with code
  `model_note_<reason>`; routing writes `done` with actor `model` and note
  `sender note <id>`. A policy without notes keeps its hash, so cached
  classifications stay valid.
- Implementation of item 17 (agent): the cutoff now follows the owners, the
  destination checks and the rules, and comes before the classifier. An `ignore`
  rule decides mail before the cutoff (routing closes it only if it was received
  after the start time, which in production is later than the cutoff); any other
  decision before the cutoff, and a hold for an unreadable `authDomain`, is
  `leave` with `received_before_cutoff` and no classifier call. Without a
  destination, mail before the cutoff is held like other mail until one is set.
  The code and link push is a push-only rule (item 15), so it already runs with
  the rules.
- **Amendment of 2026-12-18** (owner, 2026-12-12 17:30 UTC, started on
  2026-12-18: "do not require a reason to keep", and a list swipe that sets done
  or "put back to new"): items 1, 2 and 5 change. `kept` needs no note; a note
  stays optional for agents and the owner. `new` can be set: it takes a decision
  back. The item's row in `mail_states` is deleted, and the change is recorded
  in `mail_state_changes` with `to_state` `new` (migration 0055 rebuilds both
  tables to drop the note check and allow `new`). A mail received before the
  start time cannot be taken back (error `before_start`): it would have no
  state, so no page could decide it again. Routing closes a mail only when
  nobody ever decided it, so a mail the owner took back stays `new`. The page's
  buttons are Done, Keep and "Back to To do", one tap each; Reopen and its note
  form are gone.

## Alternatives

- **To do / done only, like INBOX**: offered to the owner on 2026-12-11; it
  loses "nobody has looked", and `kept` is what the sweep already uses
  (`mail:keep`).
- **The classifier never closes mail**: offered on 2026-12-11; the owner wanted
  mail whose handling the mail alone decides closed without a bot (item 12).
- **One prompt with every sender's rules for every mail**: costs tokens and lets
  one sender's note apply to another; replaced by matched notes (item 11).
- **Use fumi's own DKIM check for rules** (agent): fails closed for senders
  whose signing domain is a subdomain of From or who pass DMARC by SPF alone
  (item 9).
- **Derive `done` from the dispatch job state**: would close mail ignored only
  by the cutoff.
- **Read/unread**: still dropped (2026-12-09).
