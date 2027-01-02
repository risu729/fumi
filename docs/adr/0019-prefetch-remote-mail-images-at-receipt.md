# ADR 0019: Fetch mail images at receipt, clean once per opening, hold spam images

Status: accepted by the owner on 2026-12-12. At 04:31 UTC the owner asked
whether images that load when a mail is opened lag ("images are fetched when
risu opens the mail; doesn't that lag?") and at 04:34 UTC asked to measure it
and to consider fetching them at receipt ("consider fetching them ahead, at
receipt"). Shown a reviewed proposal with measurements, the owner chose at 04:52
UTC to build both the per-opening clean (decision 1) and the fetch at receipt
(decisions 2-4) ("go ahead with both A and B"). At 04:51 UTC, on the proposal's
note that spam would learn the address is live, the owner decided: "this is not
good. i'm working on the spam bool rn, so based on it, DO NOT open images for
them. this applies to the viewer as well, i mean even if i open the email, i
need to press a button to show images when the email is treated as "spam""
(decision 5). Storage keys, limits, step placement, the treatment of mail that
routing has not decided yet, and that a pressed button is not remembered were
chosen by agents and are not confirmed by the owner. Implemented on 2026-12-12:
decision 1 in [fumi#428](https://github.com/risu729/fumi/pull/428), decision 5's
hold and button in [fumi#430](https://github.com/risu729/fumi/pull/430),
decisions 2-4 in the change that added `src/mail-image-prefetch.ts`, and the
predicate's spam boolean with [ADR 0021](0021-flag-and-close-spam.md) decision 6
(until then it answered true and nothing was fetched at receipt; amendment of
2026-12-12 below). Amends [ADR 0016](0016-remote-mail-images-through-fumi.md).
The spam boolean is defined by [ADR 0021](0021-flag-and-close-spam.md) decisions
4 and 6.

Date: 2026-12-12

## Context

- ADR 0016 loads a mail's remote images through
  `/api/web/mail/<id>/image/<key>`. Each request reads the mail's row (D1) and
  HTML part (R2, at most 4 MiB), cleans the HTML again to map the key back to
  its address, and fetches the address.
- Measured 2026-12-10 04:35 to 2026-12-12 04:35 UTC in Workers Logs: 756 image
  requests in 122 openings of 114 mails. The slowest image of an opening
  finished after 347 ms (median), 1,032 ms (p90) and 3,867 ms (max) of Worker
  time, without the device's round trip. Openings with 10 or more images waited
  longest: their 22 or 17 requests arrived together and their CPU times added up
  to about their wall time (3.6 s for 3.9 s, 2.0 s for 2.7 s), so the same clean
  ran once per image and the copies queued. Requests in openings of at most 3
  images took 222 ms (median) and 673 ms (p90); the frame's own read and clean
  took 128 ms (median). The sender's host adds about 0.1 s, up to about 1 s for
  slow hosts. Browser 2 (Linux Chrome through WARP, colo KIX) showed the same.
- Apple Mail Privacy Protection fetches remote content in the background when
  mail arrives, opened or not, through two relays, so senders see neither the
  reader's address nor the opening time.
- A spam boolean on the routing decision is being designed (spam signals
  proposal, part B); it does not exist yet.

## Decision

1. **One clean per opening.** The image route keeps its checks
   (`Sec-Fetch-Dest: image`, `Sec-Fetch-Site: same-origin`, `mail:read`, a
   readable mail with a current extraction and an HTML part) and then takes the
   key's address from the mail's cleaned map, kept in the Worker's memory (a
   small LRU) under the mail's `body_html_key` and the request's host; the image
   requests of one opening share one clean in flight. A deploy empties the
   memory, so a change to the cleaner or the tracking rules applies at once. A
   miss cleans as before. (agent) No KV, D1 copy or Cache API for the map.
2. **Fetch at receipt.** After routing in the receipt workflow, a live mail
   (`email_routing`) that may load remote images (decision 5) has its keyed
   images fetched with ADR 0016's fetcher, policy and limits and stored in R2
   under the mail's id and the key, with each image's outcome (key, type, size,
   outcome; never the address) in D1. Only the first processing soon after
   receipt does this: retries of a step skip images already recorded, and
   repairs, re-extractions and imports never fetch, so an old mail is never
   "opened" again. (agent) At most 100 images per mail as in ADR 0016, a few at
   a time, with a total size cap per mail, split over steps that fit the step
   timeout.
3. **Served from R2 first.** The image route, after decision 1's checks and with
   the key still in the current cleaned map, serves the stored image; without
   one (the step has not run, failed or was skipped, older or imported mail) it
   fetches the address as ADR 0016 does. (agent) An image whose fetch at receipt
   failed is not fetched again at opening: that would report the opening after
   all. Since 2026-12-24 the owner's browser asks for one whose sender answered
   403 and that does not look like tracking
   ([ADR 0016 amendment](0016-remote-mail-images-through-fumi.md#amendment-2026-12-24)).
4. **Kept with the mail.** Stored images have no end date for now, like
   downloads from mail links (owner, 2026-12-12); revisit if storage grows.
   Since 2027-01-02 they end after 180 days
   ([amendment](#amendment-2027-01-02)).
5. **Spam shows no remote images until the owner asks.** A mail treated as spam
   is not fetched at receipt, and its frame has every remote image source
   removed and the policy `img-src data:` only, as before ADR 0016, with a "Show
   images" button on the mail page. Pressing it reloads the frame with ADR
   0016's image paths for that viewing; the server, not the page, decides
   whether the frame gets them, and the image route refuses a spam mail's image
   to any frame that did not ask. Images attached to the mail (`cid:`) still
   show, since they reach no sender. One predicate answers "may this mail load
   remote images by itself" for the frame, the route and the receipt step.
   (agent) A live mail that routing has not decided yet counts as spam for this;
   imported mail, which routing never sees, does not. The button's choice is not
   remembered. Until the spam boolean exists the predicate answers yes for every
   decided or imported mail.

## Consequences

- Image-heavy mail no longer queues on repeated cleans; an opening costs one
  read and clean per isolate. With decisions 2 and 3, an image of a live mail is
  one D1 row and one R2 read (both in APAC), with no sender in the path, and an
  image whose address expires later still shows.
- An image that the tracking rules miss reports every live mail that is not spam
  as opened at receipt, also mail the owner never opens. Senders see a
  Cloudflare address and the `CF-Worker: takuk.me` header at receipt time
  instead of at the first opening on each device; the owner's opening time is no
  longer visible to them. Unlike Apple's relays, one relay and one recipient do
  not hide the owner among many readers.
- Any sender whose mail is not spam can make fumi send up to 100 image requests
  per mail without the owner's action; one-time image addresses are used up at
  receipt (all of them since the 2026-12-24 amendment of
  [ADR 0016](0016-remote-mail-images-through-fumi.md), which stopped applying
  the action-word list to images); images that change after sending
  (countdowns, prices) show as they were at receipt; personal images (names,
  codes, tickets) stay in R2 with the mail.
- Storage grew by 55 KB, 93 KB and 1.7 MB in three measured mails; even 1 MB for
  each of 100 mails a day is about 36 GB a year.
- The receipt workflow gains steps and subrequests; a later step that downloads
  files from mail links (fumi#146) shares the fetcher and its place in the
  workflow.
- ADR 0016's consequence that each image request cleans the mail again no longer
  holds.

## Alternatives

- **Only the per-opening clean** (decision 1 without 2-4): no privacy change,
  but the slow sender hosts stay in every first opening.
- **Fetching all images when the frame is served**: saves about one round trip,
  since the browser asks for the images in parallel right after the frame loads.
- **The map in the Cache API, KV or a D1 column**: the zone's cache is shared by
  every Worker in it, KV needs a write per opening and is eventually consistent,
  and a D1 copy of the addresses must be rebuilt whenever the cleaner changes.
- **Gating on DMARC pass instead of the spam boolean**: much wanted mail lacks
  DMARC; left open as a further narrowing.

## Amendment 2026-12-12 (agents, not confirmed by the owner)

- Until routing stores the spam boolean, decision 2 fetches nothing: the receipt
  side asks its own predicate (`mayFetchAtReceipt`), which fails closed while
  the boolean does not exist, because the owner's words for decision 5 forbid
  opening spam's images and an always-true predicate would fetch every live
  mail, spam included, at receipt (found in review). The page and the image
  route keep loading images at opening as ADR 0016 does until then.
- Stored images are kept under the mail's original
  (`mail-images/<raw key>/<image key>`), not its id: the receipt workflow knows
  the original's key, and it is unique per mail. Stored bytes that no longer
  pass as an image are answered with 502, not fetched again.

## Amendment 2027-01-02

The owner decided on 2026-12-31 that stored images end after 90 to 180 days
through an R2 lifecycle rule
([#783](https://github.com/risu729/fumi/issues/783)), which replaces decision 4.
The same issue narrows decision 2: mail that routing ignored is not fetched at
receipt. From 2026-12-12 to 2027-01-02
fumi stored 2,989 images of 675 mails, 122 MB, or about 2 GB a year. Routing
had ignored 56 mails with images, 13 MB of it. The points below were chosen by
agents.

- **180 days**, the longest the owner named, because the storage is small and a
  deleted image may be gone from its sender too. The rule is on `mail-images/`
  alone and lives in `risu729/infra`; `STORED_IMAGE_DAYS` repeats its number.
  The first image reaches that age on 2027-06-10.
- **No sender is asked by itself after that.** The image route used to fetch an
  image when its object was missing, which would have told the sender of the
  opening. Now the mail's page says that the images are no longer stored and
  offers "Load from sender", with the mechanism of decision 5's button. It is
  the age in D1 that decides this, not a look at each object, so the page and
  the frame agree. R2 deletes an object within about a day of its end, and until
  then the button shows the stored one.
- **Ignored mail** asks its senders when it is opened, as imported mail does,
  without a button: only the fetch at receipt is left out, also when an `ignore`
  rule pushes the mail. `mayLoadRemoteImages` is unchanged.
- An image loaded again is not stored again, and the row of a deleted one is
  kept, as it says that the image was fetched once.
- **Rollback.** A version from before this asks the sender by itself for an
  image that R2 has deleted. From 2027-06-10 on, going back to one brings that
  back.
