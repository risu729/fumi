import type { MailPrincipal } from "./principal.ts";

/** What a browser's `PushSubscription.toJSON()` gives; checked again on the Worker. */
export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/**
 * Web Push for the signed-in principal (src/web-push.ts). The Worker passes these
 * functions instead of its bindings, so the browser's program never sees Workers types
 * and the UI code cannot name another principal.
 */
export interface WebPush {
  state(): Promise<PushState>;
  save(subscription: PushSubscriptionInput): Promise<PushSaveResult>;
  /** Sends one test notification to each device and counts what the push service accepted. */
  sendTest(): Promise<{ devices: number; accepted: number }>;
}

/**
 * `ready` carries the key a browser subscribes with and this principal's device count.
 * `not_configured`: the key pair is not set. `not_allowed`: the principal lacks
 * `mail:read`. `unavailable`: the device count could not be read.
 */
export type PushState =
  | { status: "ready"; publicKey: string; devices: number }
  | { status: "not_configured" | "not_allowed" | "unavailable" };

export type PushSaveResult =
  | { saved: true; devices: number }
  | {
      saved: false;
      reason: "not_configured" | "not_allowed" | "invalid_subscription" | "too_many_devices";
    };

/**
 * What the Worker hands to the web client's server code for one request. The principal
 * comes from the verified Access JWT, never from the request's own content.
 */
export interface WebContext {
  principal: MailPrincipal;
  nonce: string;
  push: WebPush;
}

declare module "@tanstack/react-router" {
  interface Register {
    server: { requestContext: WebContext };
  }
}
