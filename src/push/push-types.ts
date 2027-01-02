// What Web Push and the browser say to each other. No Workers types: the browser's program
// imports this file.

/** What a browser's `PushSubscription.toJSON()` gives; checked again on the Worker. */
export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/**
 * Web Push for the signed-in principal (src/push/web-push.ts). The Worker passes these
 * functions instead of its bindings, so the browser's program never sees Workers types
 * and the UI code cannot name another principal.
 */
export interface WebPush {
  state(): Promise<PushState>;
  /** `name`: the device in words, as its browser gives them. */
  save(subscription: PushSubscriptionInput, name?: string): Promise<PushSaveResult>;
  /** Whether this browser's endpoint is stored: `missing` once the push service answered
   * 404 or 410 for it, so the page subscribes again; `removed` when the owner removed the
   * device, which stays off; `unnamed` when it is stored without its name; `other` when it
   * belongs to another principal, which the page leaves; `stored` otherwise, and when there
   * is nothing to repair (no `mail:read`, no keys, an endpoint fumi would not store). */
  registered(endpoint: string): Promise<"stored" | "unnamed" | "other" | "missing" | "removed">;
  /** Removes a device, which then stays off. */
  remove(device: string): Promise<PushRemoveResult>;
  /** Sends a device one test notification. `gone`: it takes none any more. */
  sendTest(device: string): Promise<"sent" | "refused" | "gone">;
}

/** `gone`: it was not registered any more, and its browser may be back as another device. */
export type PushRemoveResult = "removed" | "gone" | "failed";

/** A browser that gets this principal's notifications. */
export interface PushDevice {
  /** The SHA-256 of its endpoint: the endpoint itself is its push address, and no one's to see. */
  id: string;
  name: string | null;
  /** When it last subscribed (ISO 8601). */
  registeredAt: string;
}

/**
 * `ready` carries the key a browser subscribes with and this principal's devices.
 * `not_configured`: the key pair is not set. `not_allowed`: the principal lacks
 * `mail:read`. `unavailable`: the devices could not be read.
 */
export type PushState =
  | { status: "ready"; publicKey: string; devices: PushDevice[]; now: number; timeZone: string }
  | { status: "not_configured" | "not_allowed" | "unavailable" };

export const PUSH_DEVICE_LIMITS = {
  /** Subscriptions per principal: a few browsers and phones, not a growing list.
   * Measured 2027-01-02: one. Each is one more request for every push. */
  devices: 10,
} as const;

export type PushSaveResult =
  | { saved: true }
  | {
      saved: false;
      reason: "not_configured" | "not_allowed" | "invalid_subscription" | "too_many_devices";
    };
