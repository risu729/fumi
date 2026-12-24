# ADR 0016: Remote images in mail load through fumi, tracking images do not load

Status: accepted by the owner on 2026-12-11. At 11:30 UTC the owner asked to
loosen the first mail HTML cleaner within what is safe, since many mails would
break ("it is too strict, so loosen it within what is safe; as it is now, many
mails would probably break"). Asked how remote images in mail (logos, pictures
in the body) should show, the owner chose "show them automatically, through
fumi" at 11:44 UTC, and added: "block the ones plainly for tracking, such as 1
px ones; the rest as proposed". The route's limits, the tracking rules and the
cache time below were chosen by agents and are not confirmed by the owner.
Implemented. Amends
[ADR 0013](0013-web-client-server-rendering-and-libraries.md), which removed
remote image sources. Amended by
[ADR 0018](0018-show-bimi-logos-verified-by-fumi.md) on 2026-12-12: the link
fetcher gains a BIMI fetch policy and sends a `User-Agent` for it. Amended by
[ADR 0019](0019-prefetch-remote-mail-images-at-receipt.md) on 2026-12-12: the
route cleans once per opening, live mail's images are fetched at receipt and
served from R2, and spam shows remote images only after the owner presses a
button. Amended on 2026-12-24 ([below](#amendment-2026-12-24)): images no longer
follow the link policy's word rule, their fetches send a `User-Agent`, and the
owner's browser loads an image itself when its sender refuses fumi and it does
not look like tracking.

Date: 2026-12-11

## Context

- ADR 0013 shows a mail's HTML in a sandboxed frame whose document has its own
  policy, `img-src data:`, and the cleaner removed every remote image source.
  Logos, product pictures and buttons drawn as images are missing in most
  newsletters and receipts.
- A remote image the browser loads itself tells the sender the owner's IP
  address, the time of opening and the browser, and an image only one
  recipient's mail names (1 px "open pixels") tells the sender that this mail
  was opened.
- fumi already has a fetcher for links in mail (`src/link-fetch.ts`) under a
  policy (`src/link-policy.ts`) that refuses private and reserved addresses,
  fumi's own zone, `workers.dev`, ports, userinfo, and paths with action words
  such as `unsubscribe` or `confirm`, also for each redirect.

## Decision

1. **Remote images load through fumi, named by a key.** The cleaner points an
   image's `src`, the `background` attribute of `body`, `table`, `tr`, `td` and
   `th`, and each `url(…)` in an inline `style` at
   `/api/web/mail/<id>/image/<key>`, where `<key>` is the first 128 bits of the
   SHA-256 of the address, in hex. Only an absolute `http(s)` address (or
   `//host/…`, read as https) without a user name that passes the link policy
   and is not fumi's own host gets one; anything else loses its address (`none`
   in CSS). Images in the mail's `<style>` sheet are not rewritten. A remote
   image gets `loading="lazy"`. Of two attributes with one name, the cleaner
   reads and keeps the first, as a browser does. The route serves the first 100
   remote addresses the cleaned document names; later ones are not served.
2. **The frame's policy allows that mail's image path only:**
   `img-src data: https://<fumi's origin>/api/web/mail/<id>/image/`. Whatever
   the cleaner misses (a CSS escape, `image-set`, a style sheet) is refused,
   unless it names that path itself; see Consequences.
3. **The route** answers `GET` and `HEAD` only for `Sec-Fetch-Dest: image` and
   `Sec-Fetch-Site: same-origin`, under `mail:read`. It reads the mail as the
   frame does, cleans it again, and fetches the address whose key matches (404
   when the cleaned document names none; an image inside a removed element, such
   as `object` or `svg`, has no key). The address therefore never appears in a
   request path or a log, and only addresses a readable mail's cleaned document
   names can be fetched. The Worker fetches with the link fetcher: `Accept` for
   the served image types and no cookie, referrer or other request header, at
   most 5 redirects each checked by the policy, 10 s, 4 MiB. The answer is
   served only when its first bytes are PNG, JPEG, GIF, WebP or AVIF, typed by
   those bytes (never SVG), with `Content-Disposition: attachment`, `nosniff`,
   `Content-Security-Policy: default-src 'none'; sandbox`,
   `Cross-Origin-Resource-Policy: same-origin` and
   `Cache-Control: private, max-age=86400`. Anything else is 502; the log names
   the outcome only.
4. **Images plainly there for tracking are removed** by the cleaner before
   anything asks for them: every size its `width` and `height` attributes state
   is at most 2 px; it has `hidden`; or, when it has no `class` or `id` that a
   style sheet could use to show or size it (as mails do with images for phones
   only), its sizes with its inline style winning are all at most 2 px or one is
   0, or its inline style hides it (`display:none`, `visibility:hidden` or
   `collapse`, `opacity` of 0 or less, `max-width` or `max-height` at most 2
   px); or its path is an open-tracking one (`/wf/open`, `/track/open`,
   `/tracking/open`, `/trk/open`, `open.gif`, or a file named `pixel` or
   `beacon` `.gif` or `.png`). Images written into the mail (`data:`) stay
   whatever their size.

## Consequences

- Image hosts see a Cloudflare address, no cookie or referrer, and nothing of
  the owner's browser. They do see the `CF-Worker` header Cloudflare adds to
  every Worker request, which names fumi's zone (`takuk.me`). An image that is
  not caught still tells its sender that the mail was opened, at the first
  opening on each device; the day-long cache keeps later openings from asking
  again.
- Divider lines (`width="600" height="1"`), spacers with one large side and
  images meant for phones only (hidden by inline style, shown by a class) still
  load; an image that hides only through the style sheet, or whose path says
  "track" in another form, is not caught.
- The mail's style sheet (or anything else the cleaner does not rewrite) can
  name one of the mail's own image paths, relative to the frame
  (`url(image/<key>)`), since a sender can compute the key of an address. That
  loads only an image the cleaned mail already shows, but can load it on a
  condition (`:hover`, `@media print`, the window's width), which tells the
  sender a little more than the opening. Keys a sender cannot compute need a
  secret or a stored random value per mail; not done (found in review,
  2026-12-11).
- Each image request reads the mail's HTML part (at most 4 MiB) and cleans it
  again. For one owner that is cheap; lazy loading and the cap of 100 keep a
  long mail from asking for every image at once.
- `src/link-fetch.ts` now runs in production, for images only. Image paths with
  action or login words (`confirm.png`, `login-banner.png`) do not load: the
  same rule keeps a mail from making fumi open a confirmation link (until the
  amendment of 2026-12-24).
- Images attached to the mail (`cid:`) are not part of this decision; they have
  their own route
  ([ADR 0013](0013-web-client-server-rendering-and-libraries.md), built on
  2026-12-11).

## Alternatives

- **Blocked until a tap per mail** (as many clients do): the owner chose
  automatic display.
- **Load directly from the sender**: exposes the owner's address and browser,
  and needs the frame's policy to allow every host.
- **The address in the route's query** (`/api/web/image?url=…`, the first
  version of this change): simpler and needs no second cleaning, but Workers
  Logs record request URLs, so every image address, tracking tokens included,
  would be stored; and a mail's style sheet could name any address through it,
  past the tracking rules (found in review, 2026-12-11).
- **Signed image addresses** (an HMAC in the URL): opaque too, but needs a new
  secret and still allows any address the key signed.
- **Checking the image's pixel size after fetching**: too late, since the sender
  has already seen the request.

## Amendment 2026-12-24

The owner asked at 09:09 UTC to fix mail whose images do not load, since the
rules may be too strict
("too many images do not load; isn't it too strict? Fix it"). Changes
1 and 2 were chosen by agents and are not confirmed by the owner.

What was measured: of the images fetched at receipt since 2026-12-12
([ADR 0019](0019-prefetch-remote-mail-images-at-receipt.md)), 1,693 were stored
and 240 were not, 235 of them because the sender's host answered 403 (25 mails,
five hosts). In the 330 live mails looked at, the word rule took images from 10.

1. **Fetches name fumi.** A Worker's `fetch` sends no `User-Agent` by itself,
   and three of the five hosts (four of the 25 mails) refuse any request without
   one. Each answered 200 to `fumi-image/1 (+https://github.com/risu729/fumi)`,
   tried from a Worker and from another network.
2. **The word rule no longer applies to images.** Decision 1's link policy
   refused paths with action or login words, which took a login notice's banner
   (`login_01.jpg`) and logos (`logo-new.png` compacts to `logonew…`, which
   holds `logon`). The rule keeps a link a model chose from acting for the
   owner. An image's address is written by the sender, who can request it
   without fumi, and fumi sends no cookie, so fetching it does nothing the
   sender could not do. The destination rules (private and reserved addresses,
   fumi's zone, `workers.dev`, ports, user names) stay, also for each redirect,
   and so do the tracking rules for the address the mail names.

**What follows.** An older mail's image that the word rule took was never
fetched at receipt, so opening that mail now asks its sender. An image whose
fetch at receipt failed is still not asked for again.

**Hosts that refuse every Worker.** The other two hosts (21 of the 25 mails),
both behind the same content delivery network, answer 403 to a Worker whatever
`User-Agent` it sends, while the owner's browser loads the same images. fumi
does not pretend to be a browser to get past that. The owner decided at 09:28
UTC, with no list of senders treated specially ("basically no special treatment;
on a 403, isn't it fine to show the image if it does not look like tracking?"):

3. **The owner's browser asks for an image whose sender answered 403 to fumi,
   when the image does not look like tracking.** The frame then names the
   sender's address itself, and its policy allows that exact address. What looks
   like tracking was chosen by agents (`directImage`, `src/mail-image.ts`): any
   query, a host or path with anything but plain words (letters, numbers of at
   most 8 digits, mixes of at most 10 characters), and the open-tracking paths
   of decision 4. The address must also be `https`, end in a file's name, have
   at most 200 characters, pass the destination rules, and hold no action or
   login word (read word by word), since the browser may send the site's
   cookies. A frame names at most 40. Everything else that was refused stays
   unshown, and spam never loads from its sender, also after "Show images". All
   59 addresses refused so far pass these rules.

For such an image the sender's host sees the owner's IP address (Cloudflare's
while WARP is on), the browser and the time, with no referrer, and may get its
own cookies. Its bytes are not checked or limited by fumi. Any sender whose mail
is not spam can bring this about by answering 403, and a token written as plain
words passes. A policy source ignores the query, and the path after a redirect:
the mail's style sheet can ask for an allowed address with a query added, and an
allowed address can redirect to any path on an allowed host. fumi records such a
403 met at opening too (mail not fetched at receipt), so that mail shows the
image from its second opening on.
