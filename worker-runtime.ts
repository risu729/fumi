export const compatibilityDate = "2026-11-07";
/** The daily cron, 03:17 UTC, apart from the two others. */
export const DAILY_CRON = "17 3 * * *";
/** The cron that asks again for a lost alarm of a scheduled send, every five minutes. */
export const REPAIR_CRON = "*/5 * * * *";
/** The hourly cron, at minute 41, which no run of the two others starts in. */
export const HOURLY_CRON = "41 * * * *";
/** The Queue of Cloudflare's delivery events. */
export const DELIVERY_EVENTS_QUEUE = "fumi-delivery-events";
/** The Queue of the receipts that R2 stores (docs/archive-catalog.md#archive-events). */
export const ARCHIVE_EVENTS_QUEUE = "fumi-archive-events";
/** The Queue of fumi's own tasks (docs/mail-tasks.md). */
export const MAIL_TASKS_QUEUE = "fumi-mail-tasks";
