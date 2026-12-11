import type { MailPrincipal } from "./principal.ts";

/**
 * What the Worker hands to the web client's server code for one request. The principal
 * comes from the verified Access JWT, never from the request's own content.
 */
export interface WebContext {
  principal: MailPrincipal;
  nonce: string;
}

declare module "@tanstack/react-router" {
  interface Register {
    server: { requestContext: WebContext };
  }
}
