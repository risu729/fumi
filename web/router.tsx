import { createRouter } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { requestContext } from "./request-context.ts";
import { routeTree } from "./routeTree.gen";
import { parseSearch, stringifySearch } from "./search-params.ts";

// The nonce of this response's Content Security Policy (src/web-app.ts). React puts it
// on every script tag it writes; the browser has no use for it.
const responseNonce = createIsomorphicFn()
  .server((): string | undefined => requestContext().nonce)
  .client(() => undefined);

export function getRouter() {
  const nonce = responseNonce();
  // The history entry whose places were put back last.
  let placed: string | null = null;
  return createRouter({
    routeTree,
    // Once for each entry the browser goes to. The router would also put back the places of
    // before a page was read again (Done, Keep), which undoes how the lists hold their rows
    // (web/live-list.tsx). On the Worker each response has a router of its own.
    scrollRestoration: ({ location }) => {
      if (typeof window === "undefined") return true;
      const { __TSR_key: entry = location.href } = location.state;
      if (entry === placed) return false;
      placed = entry;
      return true;
    },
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
