/** The IDs of fumi's own plugins (src/plugins/registry.ts), which no external one may have:
 * deliveries and logs name a plugin by its ID alone. */
export const WEB_PUSH_PLUGIN = "web-push";
export const TAYORI_WEBHOOK_PLUGIN = "tayori-webhook";

/** Where `tayori-webhook` sends: tayori (docs/routing-dispatch.md, "Notifications").
 * `authRef` names its signing secret in `ROUTING_DISPATCH_AUTH`. */
export const NOTIFICATION_RECEIVER = {
  url: "https://tayori.takuk.me/in/fumi",
  authRef: "tayori-fumi",
  timeoutMs: 5000,
} as const;
/** What a rule set held of it, for the Worker of before. */
export const LEGACY_DESTINATION = {
  id: "tayori",
  adapter: { kind: "webhook", ...NOTIFICATION_RECEIVER },
  offerFields: [],
} as const;

export const BUILTIN_PLUGIN_IDS: ReadonlySet<string> = new Set([
  WEB_PUSH_PLUGIN,
  TAYORI_WEBHOOK_PLUGIN,
]);
