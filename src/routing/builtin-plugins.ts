/** The IDs of fumi's own plugins (src/plugins/registry.ts), which no external one may have:
 * deliveries and logs name a plugin by its ID alone. */
export const WEB_PUSH_PLUGIN = "web-push";
export const TAYORI_WEBHOOK_PLUGIN = "tayori-webhook";

/** What a rule set held of the receiver of notifications, for an older Worker. */
export const LEGACY_DESTINATION = {
  id: "tayori",
  adapter: {
    kind: "webhook",
    url: "https://tayori.takuk.me/in/fumi",
    authRef: "tayori-fumi",
    timeoutMs: 5000,
  },
  offerFields: [],
} as const;

export const BUILTIN_PLUGIN_IDS: ReadonlySet<string> = new Set([
  WEB_PUSH_PLUGIN,
  TAYORI_WEBHOOK_PLUGIN,
]);
