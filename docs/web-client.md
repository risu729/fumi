# Web client

fumi's own web client for the owner
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md),
[ADR 0013](adr/0013-web-client-server-rendering-and-libraries.md)). This page says what
is implemented. The order of the remaining work is in the
[roadmap](roadmap.md#phase-4-owner-web-client).

## Status

Implemented: the build, one server-rendered page at `/` that shows the signed-in
identity and its scopes, the web app manifest, the icons, the service worker, and
[notifications](#notifications) up to a test notification.

Not implemented: the mail list, the mail page, mail HTML, search, sending, and any
notification about mail.

## Requests

`src/http.ts` decides by path. `/mcp`, `/mcp/…`, `/api`, `/api/…` except `/api/web/…`,
and `/.well-known/…` are the API's paths and behave as before. Every other path belongs
to the web client:

1. The request must target the API origin, and an `Origin` header, when present, must
   name it (`403 origin_not_allowed`).
2. The Access JWT must verify and name a principal with a grant
   (`401 authentication_required`, `403 grant_required`). These answers are JSON, as for
   the API: Access signs the owner in before a request reaches the Worker.
3. `src/http.ts` then imports `src/web-app.ts`. The import is dynamic, so the email,
   queue, cron and Workflow handlers never evaluate React or TanStack Start;
   `test/artifact.mjs` checks that the built entry has only a dynamic import of that
   chunk.

`src/web-app.ts` answers in this order:

| Request | Answer |
| --- | --- |
| `/api/web/fn/…` | A TanStack Start server function. `GET` or `POST` only (`405 method_not_allowed`). `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Dest: empty` and `X-Requested-With: XMLHttpRequest` are all required, and a `POST` also needs an `Origin` header that names the API origin (`403 cross_site_request`). `Cache-Control: no-store`. |
| another `/api/web/…` path | `404 not_found` |
| not `GET` or `HEAD` | `405 method_not_allowed` |
| a file of the build | The file from the `ASSETS` binding. `/assets/…` (named by content): `Cache-Control: private, max-age=31536000, immutable`. Other files (`/sw.js`, `/manifest.webmanifest`, the icons): `Cache-Control: no-cache`. |
| anything else | The page, rendered by TanStack Start on the Worker. `Cache-Control: no-store` and the Content Security Policy below. A path with no route is Start's 404 page. A request whose `Accept` header excludes HTML gets Start's `406`. |

Start decodes a path before it looks for a server function, so `/%61pi/web/fn/…` is a
page path in this table and a server function to Start. `web/start.ts` therefore applies
the same method and header check (`web/script-call.ts`) to everything Start runs as a
server function: under such a spelling too, only a script's call is answered, and any
other request gets `403` or `405` from Start. A spelling that still begins with `/api/`,
such as `/api/%77eb/fn/…`, is an API path: `404 not_found`.

Some spellings are redirected, always to a path on this origin (`test/artifact.mjs`
checks the origin): the `ASSETS` binding answers `//sw.js` with `307` to `/sw.js`, and
Start answers a trailing slash with `307` and a doubled leading slash with `308` to the
plain path. A redirect from the `ASSETS` binding under `/assets/` gets
`Cache-Control: no-cache`, not the long lifetime; Start's redirects get `no-store`.

Every answer has `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
The Worker runs before the files (`assets.runWorkerFirst` in `cloudflare.config.ts`), so
no file is served without the JWT check.

A page's policy, with a new nonce for each response:

```text
default-src 'none'; script-src 'nonce-<nonce>' 'strict-dynamic'; style-src 'self';
img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self';
manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self';
frame-ancestors 'none'
```

Cloudflare's edge can add scripts of its own to HTML it proxies, and it gives them the
response's nonce, so this policy does not stop them. On 2026-12-11 at 06:23 UTC the
deployed page carried the Web Analytics script
(`static.cloudflareinsights.com/beacon.min.js`). The owner decided at 06:35 UTC that
such features are turned off for personal-use sites in the Cloudflare configuration
(risu729/infra), not with `Cache-Control: no-transform` from the Worker
([roadmap](roadmap.md#phase-4-owner-web-client)).

## Server code and the principal

The Worker passes `{ principal, nonce, push }` (`src/web-context.ts`) to Start for each
request. Server functions read it with `requestContext()` (`web/request-context.ts`);
the principal never comes from the request's own content. `push` is a set of functions
already bound to that principal, not the Worker's bindings: the UI code cannot name
another principal, and the browser's program needs no Workers types. `web/start.ts`
lists Start's own same-origin check for server functions, the header check above, and
adds `X-Requested-With` to the browser's calls.

## Notifications

Web Push to the owner's browsers (ADR 0013). Implemented: subscribing a browser and
sending one test notification. Nothing about mail is pushed yet.

- **Scope.** The three server functions (state, store a subscription, send the test)
  need `mail:read`, because notifications will carry mail content. A principal without
  it sees "This sign-in may not use notifications." and gets neither the public key nor
  a device count; storing and sending do nothing for it.
- **Keys.** The optional secret `WEB_PUSH_VAPID` holds one VAPID key pair as JSON:
  `{"publicKey":"B…","privateKey":"…"}`, the public key as an uncompressed P-256 point
  (87 base64url characters) and the private scalar (43). The page gives the public key
  to the browser; the Worker signs each push request with the private key, with the API
  origin as the VAPID subject. Without the secret, or with one that is not such a pair,
  the page says "Notifications are not set up on the server." and reads no table.
  To make a pair, generate an ECDSA P-256 key with Web Crypto, export the public key as
  `raw` and take `d` from the private key's JWK, both base64url without padding; set
  the JSON as a Worker secret and keep the private key nowhere else. A browser's
  subscription is bound to the public key it was made with, so replacing the pair
  invalidates every stored subscription: the push service refuses them (403 by
  RFC 8292, which keeps the row), and each browser has to allow notifications again
  (the page replaces its old subscription, under a new endpoint). Delete the rows of
  `web_push_subscriptions` when replacing the pair, or the old ones count toward the
  limit.
- **Subscriptions.** "Allow notifications on this device" asks the browser for
  permission, subscribes through the service worker and stores what the browser
  returns in D1 `web_push_subscriptions` (migration 0034): the push service's endpoint
  URL and the browser's two keys, under the signed-in principal. Only an endpoint on
  `https://fcm.googleapis.com/` is stored (Chrome on Android and on desktop; any path
  on that host), and the host is checked again before each request, so a row cannot
  make the Worker call another host. The keys are checked for their shape only. A
  principal has at most 10 subscriptions; the same browser subscribing again replaces
  its row. An endpoint belongs to one principal: if the same browser subscribes while
  signed in as another principal, the row moves to that principal. The endpoint URL is
  the secret that allows this, and fumi shows it to no one.
- **Test notification.** "Send a test notification" pushes
  `{"title":"fumi","body":"Test notification","path":"/"}` to each of the principal's
  subscriptions, encrypted to that browser's keys (`aes128gcm`, RFC 8291), with a
  lifetime of 300 seconds at the push service, and shows how many the push service
  accepted. The service worker shows it; a tap opens `/`.
- **Gone devices.** When the push service answers 404 or 410 for a subscription (the
  browser unsubscribed or the subscription expired), its row is deleted, so stale rows
  do not fill the limit. Any other refusal or failure keeps the row: it may be fumi's
  own fault or an outage.
- **Failures.** If the device count cannot be read, the page still renders and this
  section says "Notifications could not be loaded. Refresh to try again."
  (`web_push_state_failed` in the logs). The count comes from the page's loader, so
  "Refresh" and every action on the page update it. If the loader itself fails in the
  browser, the page shows "The page could not be loaded." with "Try again".
- **Logs** (`web_push_refused` with the status, `web_push_failed` with the error's
  name) name no endpoint: its path is the device's push address.

Not implemented: a control to remove a device, and pushes for mail (roadmap step D and
[verification codes](verification-codes.md)). Not checked from the cloud: a real
subscription and delivery through Chrome's push service (the roadmap has the owner's
phone check).

## Files

| Path | What |
| --- | --- |
| `web/` | Browser and server-rendered UI code: `router.tsx`, `routes/`, `start.ts`, `app.css`. `routeTree.gen.ts` is written by the build and committed. |
| `public/` | Files served as they are: `manifest.webmanifest`, `sw.js`, the icons. |
| `src/web-app.ts`, `src/web-context.ts`, `src/web-push.ts` | The Worker's side. |

`public/sw.js` handles `push` (shows a notification from a JSON body with `title`,
`body` and `path`) and `notificationclick` (opens that path if the URL parser places it
on fumi's own origin, otherwise `/`; in a window the worker controls when there is one,
otherwise in a new one). It has no `fetch` handler and stores nothing.

The text is English. Colours follow the system's light or dark setting
(`prefers-color-scheme`); there is no switch.

## Checks

- `mise run typecheck` checks two programs: the Worker's (`tsconfig.json`) and the
  browser's (`web/tsconfig.json`, with the DOM library). The DOM library changes the
  types of Workers APIs that `src/` uses, so one program cannot hold both.
- `test/web-app.test.ts` (in `mise run test`) renders the page inside the Workers
  runtime with synthetic Access tokens: the JWT and origin checks, the nonce policy,
  escaping of the identity text, cache headers, the server function's header checks,
  also under encoded spellings of its path, and no redirect to another host.
- `test/web-push.test.ts` checks which subscriptions are stored, that principals do not
  see each other's, that `mail:read` is needed, and a sent test notification: the VAPID
  signature verifies with the public key, the body opens with the subscribing browser's
  keys and no other, the logs name no endpoint, and rows the push service reports as
  gone are deleted.
- `test/artifact.mjs` (in `mise run test:artifact`) runs the production build: the
  page and files need the JWT, every file the page names is in the build, the built
  server function answers only a script's call under each spelling of its path, a POST
  to any server function is refused unless it names this origin, and redirects stay on
  the origin.
- `mise run test:screens` opens the production build in Chromium at 412 × 915 and
  1440 × 900, light and dark, and writes screenshots to `.cloudflare/screens/`. Chromium
  reaches the build over local HTTPS through a stand-in for Access, so it sends its real
  `Sec-Fetch-*` headers and registers the service worker. It also checks that a device
  stored meanwhile shows after "Refresh", that the test button then reaches the push
  service's stand-in, that an action updates the count, and the message for a failed
  reload; nothing in `mise run ci` covers those four. The task fails on a script
  error, a policy violation, a failed request or sideways scrolling. It is not part of
  `mise run ci`: it needs a Chromium (`playwright install chromium`, or
  `PLAYWRIGHT_CHROMIUM_EXECUTABLE`).

Not checked by any of these: a real Access sign-in, installing the app on the phone, and
browsers other than Chromium.

## Known limits of the build

- `cf build --mode production` is refused once TanStack Start is installed, so the
  build task runs `cf build`; the build output still records the production mode.
- Vitest needs the Start plugin, `fsModuleCache: false` and the `TSS_SERVER_FN_BASE`
  value in `vitest.config.ts`.
- `vite dev` does not start on this repository, with or without the web client.
