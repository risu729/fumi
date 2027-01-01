import { createRouter } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { placesKey, putsBack } from "./places.ts";
import { requestContext } from "./request-context.ts";
import { routeTree } from "./routeTree.gen";
import { parseSearch, stringifySearch } from "./search-params.ts";

// The nonce of this response's Content Security Policy (src/web/web-app.ts). React puts it
// on every script tag it writes; the browser has no use for it.
const responseNonce = createIsomorphicFn()
  .server((): string | undefined => requestContext().nonce)
  .client(() => undefined);

export function getRouter() {
  const nonce = responseNonce();
  return createRouter({
    routeTree,
    scrollRestoration: ({ location }) => typeof window === "undefined" || putsBack(location),
    getScrollRestorationKey: placesKey,
    parseSearch,
    stringifySearch,
    ...(nonce ? { ssr: { nonce } } : {}),
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
