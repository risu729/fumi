import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/**
 * The time zone of the device in hand, whose clock a mail's time was chosen on (web/send-times.ts).
 * The Worker's HTML has the one that Cloudflare derives for the request, which a VPN moves.
 */
export const useOwnZone = (derived: string) =>
  useSyncExternalStore(
    subscribe,
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || derived,
    () => derived,
  );
