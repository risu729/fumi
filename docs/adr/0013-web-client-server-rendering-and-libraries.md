# ADR 0013: Web client rendered on the Worker with TanStack Start, and its libraries

Status: accepted by the owner on 2026-12-11. The owner decided in steps, each on
a proposal an independent subagent had reviewed against the code: "use hono"
(03:14 UTC);
"サーバー側でレンダリングはメールのhtml含めてしたい。検討してまとめて。他は推奨でいい"
(03:15 UTC, "I want server-side rendering, mail HTML included; examine it and
summarize; the recommendations are fine for the rest"); and at 04:19 UTC "server
renderingはtanstack startでいい" ("TanStack Start is fine for server
rendering"), "hono v5", "キャッシュはその通りでいい" ("the cache plan is fine as
proposed") and "画面は英語だけでいい" ("English only for the screens").
Implemented in part: [web client](../web-client.md) says what exists. Builds on
[ADR 0008](0008-owner-web-client-and-gmail-as-backup.md) and does not change it.
Amended on 2026-12-11 by [ADR 0016](0016-remote-mail-images-through-fumi.md):
remote images in mail load through fumi instead of being removed. Changed on
2026-12-11 by the agent that built the inline image route, not decided by the
owner: its path names the part by its index in the extraction,
`/api/web/mail/<id>/inline/<index>`, instead of by its `Content-ID`. A
`Content-ID` is text the sender chooses, often with an address in it, and
Workers Logs keep request URLs; an index is a small number the route can check
without decoding. The cleaner still matches `cid:` addresses by `Content-ID`.
The owner approved the index path on 2026-12-11 at 15:02 UTC (card answer
"番号で指定").

Date: 2026-12-11

## Context

- ADR 0008 decided that the owner's mail client is fumi's own web client, served
  by the fumi Worker on its API origin behind Cloudflare Access. The owner asked
  to start it on 2026-12-11 02:15 UTC: decide the libraries first, use UI
  libraries, make it responsive for an Android phone and a laptop, and "what
  about void?".
- The Worker entry `src/index.ts` carries the email handler, the cron, the queue
  consumer, three Workflows, `/mcp` and `/api/*`. Routing in `src/http.ts` is
  written by hand. Every response is `Cache-Control: no-store`, and the Worker
  verifies the Access JWT on every path except `/api/uploads/*` and
  `/api/sms/ingest` ([agent mail](../agent-mail.md)).
- The app page shares its origin and cookie with `/mcp`, whose tools include
  send. A script that ran in the page could call them. Mail HTML is untrusted.
- A build in a scratch copy of the repository showed that TanStack Start runs
  inside the existing entry: its server entry exports a `fetch` handler that
  fumi's own `fetch` calls after the JWT check. The checks and their results are
  in the PR that added this ADR.

## Decision

1. **Rendering.** The screens are a React app. The Worker renders the HTML of
   the first response with TanStack Start; the browser's React then takes that
   HTML over. Start runs inside `src/index.ts`'s existing `fetch`, after the
   existing routes:

   ```text
   request → /mcp, /api/* (existing routes, unchanged)
           → everything else: verify the Access JWT
                              → a static file if one matches
                              → otherwise TanStack Start renders the page
   ```

   The email, queue, cron and Workflow handlers stay as they are.

2. **HTTP layer.** Hono 5 with `@hono/standard-validator` routes the Worker's
   HTTP requests, as [libraries](../libraries.md) had planned.

3. **Data for the screens.** Start server functions, which run on the Worker and
   call fumi's existing read, search, draft and send code. The browser calls
   them at `/api/web/fn/*`. There are no separate JSON routes for the screens.

4. **Mail HTML.** The Worker cleans a mail's HTML with `HTMLRewriter` against an
   allow-list and serves it as a separate document at `/api/web/mail/<id>/html`
   with its own Content Security Policy. The page shows it in an `<iframe>`
   whose `sandbox` has no `allow-scripts`. Mail HTML is never placed inside the
   app's own HTML.

5. **Libraries.** React 19; TanStack Start and TanStack Router; shadcn/ui
   components on Base UI, copied into the repository; Tailwind CSS 4; Lucide
   icons; Sonner toasts; `@block65/webcrypto-web-push` for sending Web Push;
   Playwright for screenshots at phone and laptop size. The versions are in
   [libraries](../libraries.md). Not Void.

6. **Installable app.** A hand-written `manifest.webmanifest` and a service
   worker that handles only `push` and `notificationclick`. No offline use.

7. **What the browser keeps.** JS, CSS and font files with hashed names are
   cached for a long time. List rows and mails already loaded stay in memory for
   the visit. Pages, server function responses, mail HTML and inline images are
   `no-store`. The service worker stores nothing. Keeping a mail's cleaned HTML
   in the browser's HTTP cache is left out of the first version.

8. **Look.** English only. Light and dark follow the system setting
   (`prefers-color-scheme`); the app has no switch. Of the two looks on the
   design canvas the owner chose the second (rows separated by hairlines, one
   accent colour) and asked for a readable, plain look (03:16 UTC).

9. **Composer.** Plain text first; a rich-text editor only if the owner asks.

Not confirmed by the owner in detail (the reviewed proposal's design, which the
owner accepted as "the recommendations"):

- The page's Content Security Policy allows scripts only by a nonce the Worker
  creates per response (`script-src 'nonce-…' 'strict-dynamic'`), and pages keep
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.

- The mail document's headers:

  ```text
  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline';
    img-src data: https://<api origin>/api/web/mail/<id>/inline/;
    form-action 'none'; base-uri 'none'; frame-ancestors 'self';
    sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  Cache-Control: no-store
  ```

  The route answers only when `Sec-Fetch-Dest` is `iframe` and `Sec-Fetch-Site`
  is `same-origin`, and validates `<id>` before using it in a header.

- The cleaner removes an element that is not on the allow-list together with its
  content, keeps `a[href]` only for `mailto:` and for absolute `http(s)` URLs on
  another host, adds `target="_blank" rel="noopener noreferrer"` to every link,
  rewrites `cid:` images to `/api/web/mail/<id>/inline/<content-id>` and removes
  other remote image sources. When `HTMLRewriter` fails on a document, the page
  shows the text body.

- The inline image route serves only PNG, JPEG, GIF and WebP parts, only when
  `Sec-Fetch-Dest` is `image`, with `Content-Disposition: attachment`, `nosniff`
  and `Content-Security-Policy: default-src 'none'; sandbox`.

- `/api/web/fn/*` answers, for every method, only when `Sec-Fetch-Site` is
  `same-origin`, `Sec-Fetch-Dest` is `empty` and
  `X-Requested-With: XMLHttpRequest` is present. State-changing calls also
  require a matching `Origin` (ADR 0008). Start's CSRF middleware is listed
  explicitly in `web/start.ts`. No `GET` function changes state.

- Each server function checks the principal's scope (`mail:read`, `mail:draft`,
  `mail:send`) and takes the principal from the request context the Worker sets,
  never from the request.

- The UI code is loaded with a dynamic `import()` only when a page or a server
  function is requested, so the email, queue, cron and Workflow handlers do not
  evaluate it.

- Static files are served through the Worker after the JWT check
  (`assets.runWorkerFirst: true`), so the Worker still verifies every path.

- Client code lives in `web/`; the Worker's code stays in `src/`. One package.

- The order of work: a PR that moves `src/http.ts` to Hono with the same paths,
  checks, status codes and error bodies; a first client PR with the build, one
  server-rendered page, the manifest, the service worker and one test push to
  the phone; then one PR per roadmap step. A risu729/infra PR sets
  `SameSite=Lax` on the Access cookie, which has no `SameSite` attribute today.

## Consequences

- The Worker that captures mail also carries the UI code: the upload grows by
  about 1 MB (3,448 KiB to 4,429 KiB in the scratch build with two pages and no
  component library). The dynamic import keeps it out of Worker start-up for
  mail capture.
- Server functions are new HTTP endpoints on the API origin. They add no
  principal and no scope: the browser is the owner's Access identity, and ADR
  0008's note stands that it needs `mail:read`, `mail:draft` and `mail:send`.
- Mail text (subjects, sender names, previews) becomes part of server-rendered
  HTML and of the data script React reads. React and Start's serializer escape
  it, and the nonce policy refuses a script without the nonce.
- The mail frame has `allow-same-origin` so the page can fit the frame's height
  to the mail. The frame document therefore has fumi's origin: it cannot run
  scripts, but a navigation from it counts as same-origin. That is why links to
  fumi's own host are removed and why server functions require headers a
  navigation cannot send. The frame height has a maximum, because mail CSS is
  kept.
- Scripts, remote loads and form submission in mail HTML are stopped by the mail
  document's policy and the frame even if the cleaner misses something (checked
  in Chromium with the cleaner switched off). The cleaner alone is responsible
  for how links open and for removing links to fumi's own URLs; a test parses
  cleaned output of a hostile corpus in a browser and fails on anything outside
  the allow-list.
- [Agent mail](../agent-mail.md) says "HTML is downloaded as opaque content and
  never rendered" and "Requests and downloads are uncacheable". Both stay true
  for `/mcp` and `/api/mail/`. The PRs that add the web client's routes add its
  rendering and the cached app files to that page.
- Known costs for the build and tests, found in the scratch copy with `cf`
  1.0.0, Vitest 5.1.2 and `@tanstack/react-start` 1.170.1:
  `cf build --mode production` stops once Start is a dependency, while
  `cf build` works and records the production mode; `vitest.config.ts` needs the
  Start plugin and `fsModuleCache: false`; `test/artifact.mjs` must load a
  multi-module bundle with assets; `vite dev` does not start on the repository
  today, with or without Start.
- TanStack Start releases very often (681 non-prerelease versions on npm by
  2026-12-11). Hono 5.0.0 is from 2026-12-08. Versions are pinned and Renovate
  updates them; the Hono PR changes no handler, so the existing HTTP tests check
  it.
- Not exercised before the decision: a real Access JWT through the page path, a
  real deploy with assets, install and push on the phone, and browsers other
  than Chromium.

## Alternatives

- **React rendered only in the browser**, static files plus JSON routes: built
  and checked first. Fewer parts on the Worker, but the first screen needs HTML,
  then JavaScript, then data. The owner asked for server rendering.
- **React Router 8 framework mode**: also keeps an own Worker entry
  (Cloudflare's guide calls `createRequestHandler` from it) and is more widely
  used. Not built in fumi; its search parameters are plain strings, where
  TanStack Router validates them with the Valibot schemas fumi already writes.
- **Hono JSX or HonoX**: not React, so shadcn/ui and Base UI cannot be used.
- **Void** (VoidZero's framework): it generates the Worker entry and deploys
  with `void deploy`; no documented way to keep `src/index.ts` and
  `cloudflare.config.ts`. Making fumi a Void app would rewrite the entry and the
  deploy of [ADR 0002](0002-continuous-deployment.md).
- **Mail HTML cleaned in the browser with DOMPurify**: uses the browser's own
  parser, but a `srcdoc` frame inherits the app page's policy, so the app page
  would have to allow inline styles and images for the sake of mail, and
  DOMPurify does not run on Workers.
- **Mail HTML placed inside the app's HTML**: mail CSS would restyle the app and
  mail markup would share the document that can reach `/mcp`.
- **Hono 4.13**: security fixes until April 2027, then a move to 5 anyway.
- **A service worker or IndexedDB store of pages and mail**: a stored page hides
  the Access login redirect after the session expires, and offline reading is
  not needed.
