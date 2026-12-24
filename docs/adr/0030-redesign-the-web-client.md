# ADR 0030: Redesign the web client around what is still to do

Status: accepted by the owner on 2026-12-24. At 11:08 UTC, on the filter sheet,
the owner asked for a redesign of every screen with Claude Design, a fundamental
improvement of its use, and features added or removed where needed ("this is
awful. Use Claude Design and redesign every screen"). At 11:37 UTC the owner
approved the first round ("nice") with changes, at 11:49 UTC chose the features,
and at 12:00 UTC asked for the laptop screens to be done together with the
phone's ("bring the PC screens into line together with these"). The details the
owner did not name are an agent's, shown on the design canvas before the
answers. Built in parts ([roadmap](../roadmap.md#phase-4-owner-web-client)).
Changes the layout and colours that [web client](../web-client.md) recorded for
designs D and E of 2026-12-11, not
[ADR 0013](0013-web-client-server-rendering-and-libraries.md).

Date: 2026-12-24

## Context

- fumi is used through MCP first. The web client is an aid for the times the
  owner has to look by hand (owner, 11:49 UTC: "this mail client is MCP first;
  it is an aid for when I need to look by hand").
- The screens had grown one request at a time. The filter sheet showed 20
  choices at once, 17 of them ticked for a list narrowed by one. The home screen
  was every mail, while the reason to open fumi is a code, a link or what is
  still owed ([ADR 0017](0017-track-what-is-still-owed-on-each-mail.md)).
- A row took 84 px, so a phone showed about eight mails. The owner found too few
  ("seeing less mail in the list is not great either", 11:37 UTC).
- On a laptop the screens were a phone's column in the middle of the window.

## Decision

- **To do is the home screen** (`/`): the codes and sign-in links that still
  work, each with one button, then the kept mail with its note, then the new
  mail. **All mail** (`/mail`) is the list and the search. **Sent** (`/sent`) is
  the third place. Settings is an icon on To do on a phone, and a place on a
  wider window. Old addresses of the list redirect.
- **A row is two lines** (55 px): the sender and the time, then the subject
  running into the preview. A third line only for the note of a kept mail, or
  for where a search found its words. A row is one link to the mail: codes are
  copied at the top of To do and on the mail's page, and what fumi did with the
  mail is one icon at the row's end that answers "was I told?". Left and ignored
  mail look alike there; the page says which it was and why.
- **A wide window shows a list and what it opens side by side** (from 1,024 px):
  the places, the list and the mail, each scrolling by itself. The list stays as
  it is while one mail after another is opened. A phone shows one at a time.
- **Look.** Neutral ink on a plain ground in three levels, solid ink buttons, a
  calm blue for what is still owed on kept mail, and amber for problems alone.
  What is kept was vermilion until the owner saw To do with a red note on every
  row ("stop making it bright red", 2026-12-24 13:04 UTC), then in ink, which
  made the sender, the subject and the note alike ("the design is hard to read,
  all in the same colour and the same weight. Improve the UI/UX here properly",
  13:49 UTC). So each line of a row has a level of its own; the blue is an
  agent's choice. A level never rests on a medium weight alone, which many
  Japanese fonts draw as the normal one. IBM Plex Sans and
  Mono, served by fumi; Japanese uses the device's own font. Light and dark
  follow the system.
- **Sender logos** stay as [ADR 0018](0018-show-bimi-logos-verified-by-fumi.md)
  has them: with or without a certificate, and nothing for a sender that
  publishes none, no initials either. The owner asked at 11:37 UTC for no
  stand-in and at 11:49 UTC for the logos without a certificate too ("true, it
  does not tell whether it is official, but it makes mail easier to find").
- **An opened mail** has Done and Keep under the thumb on a phone and over the
  mail on a laptop, and Done opens the next mail that still asks for something;
  arrows lead to the mails around it. What fumi did with it is one line; why,
  the sender's verification, the plain text and the mail's ID are one tap
  further. A reply has what it answers above its text.
- **Conditions** are chosen from the search box. At rest the box stands alone,
  with only the conditions in force under it. It opens every choice at once, as
  plain words on five lines over the rows, and each tap applies one while the
  lines stay; what is typed is turned into suggestions of words, a subject, a
  sender or a condition. This took the place of one chip for each field with a
  list behind it, the first form of this ADR in place of the filter sheet: seven
  equal pills over every list, most of them past the edge of a phone's screen,
  named after fields and not after what they give, and two taps for each choice.
  The owner on it at 14:58 UTC: "the search screen is awful, where the
  conditions are chosen. Fix it fundamentally", and on this form as described at
  15:07 UTC: "go with that for now".
- **Files** open from the list's paperclip in a viewer that moves between a
  mail's files by a swipe or the arrow keys. **Loading** has screens of its own:
  the shape of the rows, and the mail's subject and sender from its row while
  the body is read (owner, 11:37 UTC: "design the screens shown while something
  loads as well, as some of it takes long").
- **Keys and several at once.** Single letters go through the list and the mail,
  set Done and Keep, open files, copy a code and go to the search; the empty
  pane of a wide window lists them. A finger that rests on a row, X or a button
  at the top of To do starts choosing rows, for Done or Keep of all of them with
  one Undo.
- **Writing** from the web client: compose, reply, forward, drafts and scheduled
  sends. A send can be taken back for a few seconds, and mail that could not be
  delivered sends a push, also when it was sent over MCP.

## Not built

The owner declined three offered features at 11:49 UTC: a reminder on Keep, a
rule made from a mail, and unsubscribing. Agents do those over MCP.

## Consequences

- The list has no button to update it: it updates itself, a pull at its top
  reads it again, and a reload does too. The time of the last read shows only
  once a read has failed.
- Why a mail was handled as it was, and the sender's signatures, take opening
  the mail. The two sheets over the list are gone.
- A code is copied from To do, not from any row of All mail. Mail that a rule
  has already closed shows its code on its page only.

## Alternatives

- **Keep the three-line row** with the reason in words: fewer mails on a screen,
  for a reason the owner rarely needs.
- **All mail as the home screen, To do as a filter:** what was there before; the
  codes and what is owed were one filter away.
- **A separate address for the mail beside the list** (`/mail?open=…`): a mail
  would have two addresses, and a notification's link would open another screen
  than a click.
