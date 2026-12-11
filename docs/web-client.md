# Web client

fumi's own web client for the owner
([ADR 0008](adr/0008-owner-web-client-and-gmail-as-backup.md),
[ADR 0013](adr/0013-web-client-server-rendering-and-libraries.md)). This page says what
is implemented. The order of the remaining work is in the
[roadmap](roadmap.md#phase-4-owner-web-client).

## Status

Implemented: the build, one server-rendered page at `/` that shows the signed-in
identity and its scopes, the web app manifest, the icons and the service worker.

Not implemented: the mail list, the mail page, mail HTML, search, sending, Web Push
subscriptions and sending. The service worker's `push` handler has nothing to receive
until fumi stores a subscription and sends a push.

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
| anything else | The page, rendered by TanStack Start on the Worker. `Cache-Control: no-store, no-transform` and the Content Security Policy below. A path with no route is Start's 404 page. A request whose `Accept` header excludes HTML gets Start's `406`. |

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
`Cache-Control: no-cache`, not the long lifetime; Start's redirects get the page's
header.

`no-transform` on the page is for Cloudflare's edge, which adds scripts of its own to
HTML it proxies. On 2026-12-11 at 06:23 UTC the deployed page carried the Web Analytics
script (`static.cloudflareinsights.com/beacon.min.js`), and the edge had given it the
response's nonce, so the policy below did not stop it. Cloudflare documents that it
does not transform a body sent with `no-transform`
([Origin cache control](https://developers.cloudflare.com/cache/concepts/cache-control/),
[Web Analytics FAQ](https://developers.cloudflare.com/web-analytics/faq/)).

- The cost: the same page says the edge does not compress such a response either. The
  page is under 3 KB today. When a server-rendered mail list makes it large, compress
  in the Worker, or turn off Web Analytics' automatic setup for the hostname and drop
  the directive.
- Only HTML from Start gets the directive. Script and style files do not, so the edge
  still compresses them.
- The mail HTML document of roadmap step A is a separate response and must send
  `no-transform` itself: Cloudflare's email address obfuscation rewrites addresses in
  HTML and skips a response with this directive.

A page's policy, with a new nonce for each response:

```text
default-src 'none'; script-src 'nonce-<nonce>' 'strict-dynamic'; style-src 'self';
img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self';
manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self';
frame-ancestors 'none'
```

## Server code and the principal

The Worker passes `{ principal, nonce }` (`src/web-context.ts`) to Start for each
request. Server functions read it with `requestContext()` (`web/request-context.ts`);
the principal never comes from the request's own content. `web/start.ts` lists Start's
own same-origin check for server functions, the header check above, and adds
`X-Requested-With` to the browser's calls.

## Files

| Path | What |
| --- | --- |
| `web/` | Browser and server-rendered UI code: `router.tsx`, `routes/`, `start.ts`, `app.css`. `routeTree.gen.ts` is written by the build and committed. |
| `public/` | Files served as they are: `manifest.webmanifest`, `sw.js`, the icons. |
| `src/web-app.ts`, `src/web-context.ts` | The Worker's side. |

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
- `test/artifact.mjs` (in `mise run test:artifact`) runs the production build: the
  page and files need the JWT, every file the page names is in the build, the built
  server function answers only a script's call under each spelling of its path, and
  redirects stay on the origin.
- `mise run test:screens` opens the production build in Chromium at 412 × 915 and
  1440 × 900, light and dark, and writes screenshots to `.cloudflare/screens/`. Chromium
  reaches the build over local HTTPS through a stand-in for Access, so it sends its real
  `Sec-Fetch-*` headers and registers the service worker. The task fails on a script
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
