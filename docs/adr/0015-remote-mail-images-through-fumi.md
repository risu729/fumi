# ADR 0015: Remote images in mail load through fumi, tracking images do not load

Status: accepted by the owner on 2026-12-11. At 11:30 UTC the owner asked to loosen the
first mail HTML cleaner within what is safe, since many mails would break
("厳しすぎるから安全な範囲で緩めて。今のままだと壊れるメールが多そう"). Asked how remote
images in mail (logos, pictures in the body) should show, the owner chose "fumi
経由で自動表示" ("show them automatically, through fumi") at 11:44 UTC, and added:
"1pxとかそういう明らかに追跡目的のはブロックしましょう。他はこれで" ("block the ones
plainly for tracking, such as 1 px ones; the rest as proposed"). The route's limits, the
tracking rules and the cache time below were chosen by agents and are not confirmed by
the owner. Implemented. Amends
[ADR 0013](0013-web-client-server-rendering-and-libraries.md), which removed remote
image sources.

Date: 2026-12-11

## Context

- ADR 0013 shows a mail's HTML in a sandboxed frame whose document has its own policy,
  `img-src data:`, and the cleaner removed every remote image source. Logos, product
  pictures and buttons drawn as images are missing in most newsletters and receipts.
- A remote image the browser loads itself tells the sender the owner's IP address, the
  time of opening and the browser, and an image only one recipient's mail names (1 px
  "open pixels") tells the sender that this mail was opened.
- fumi already has a fetcher for links in mail (`src/link-fetch.ts`) under a policy
  (`src/link-policy.ts`) that refuses private and reserved addresses, fumi's own zone,
  `workers.dev`, ports, userinfo, and paths with action words such as `unsubscribe` or
  `confirm`, also for each redirect.

## Decision

1. **Remote images load through fumi.** The cleaner points an image's `src`, the
   `background` attribute of `body`, `table`, `tr`, `td` and `th`, and each `url(…)` in
   an inline `style` at `/api/web/image?url=<encoded URL>`. Only an absolute `http(s)`
   address (or `//host/…`, read as https) that passes the link policy and is not
   fumi's own host is written; anything else loses its address (`none` in CSS).
   Images in the mail's `<style>` sheet are not rewritten.
2. **The frame's policy allows that path only:** `img-src data:
   https://<fumi's origin>/api/web/image`. Whatever the cleaner misses (a CSS escape,
   `image-set`, a style sheet) stays refused, as before.
3. **The route** answers `GET` and `HEAD` only for `Sec-Fetch-Dest: image` and
   `Sec-Fetch-Site: same-origin`, under `mail:read`, for an address written exactly as
   the cleaner writes it (400 otherwise). The Worker fetches it with the link fetcher:
   no cookies, referrer or other request headers, at most 5 redirects each checked by
   the policy, 10 s, 4 MiB. The answer is served only when its first bytes are PNG,
   JPEG, GIF, WebP or AVIF, typed by those bytes (never SVG), with
   `Content-Disposition: attachment`, `nosniff`, `Content-Security-Policy:
   default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin` and
   `Cache-Control: private, max-age=86400`. Anything else is 502; the log names the
   outcome, never the address.
4. **Images plainly there for tracking are removed** by the cleaner before anything
   asks for them: every size the image states (`width`, `height`, or the same in its
   inline style, which wins) is at most 2 px; it is hidden (`hidden`, `display:none`,
   `visibility:hidden` or `collapse`, `opacity:0`, `max-width` or `max-height` at most
   2 px); or its path is an open-tracking one (`/wf/open`, `/track/open`,
   `/tracking/open`, `/trk/open`, or a file named `open`, `pixel` or `beacon` `.gif`
   or `.png`). Images written into the mail (`data:`) stay whatever their size.

## Consequences

- Senders see a Cloudflare address and no cookie, referrer or browser details. An
  image that is not caught still tells its sender that the mail was opened, at the
  first opening on each device; the day-long cache keeps later openings from asking
  again.
- Divider lines (`width="600" height="1"`) and spacers with one large side still
  load; an image whose path or host only says "track" in another form is not caught.
- A mail's style sheet could name `/api/web/image?url=…` itself and so load a remote
  image through fumi without the tracking rules. That needs a sender who targets fumi,
  and still gets no cookie or address.
- `src/link-fetch.ts` now runs in production, for images only. Image paths with action
  or login words (`confirm.png`, `login-banner.png`) do not load: the same rule keeps a
  mail from making fumi open a confirmation link.
- Images attached to the mail (`cid:`) are still not shown; that is a separate route.

## Alternatives

- **Blocked until a tap per mail** (as many clients do): the owner chose automatic
  display.
- **Load directly from the sender**: exposes the owner's address and browser, and
  needs the frame's policy to allow every host.
- **Signed image addresses** (an HMAC in the URL so that only cleaner-written addresses
  load): closes the style-sheet case above but needs a new secret; the route already
  refuses addresses the cleaner would not write, and the frame is the only caller.
- **Checking the image's pixel size after fetching**: too late, since the sender has
  already seen the request.
