/**
 * How long the web client shows a verification code or a sign-in link
 * ([verification codes](../../docs/verification-codes.md#expiry),
 * [sign-in links](../../docs/sign-in-links.md#in-the-web-client)): until the lifetime its
 * mail states, or 30 minutes after receipt when it states none; then for 12 hours as
 * expired, without Copy or Open; then not at all (owner, 2026-12-11 16:20 UTC and
 * 2026-12-12 05:34 UTC). Plain constants, so the Worker and the page share them.
 */

export const EXPIRY_LIMITS = {
  /** Minutes a code or link is taken to be valid when its mail states no lifetime.
   * Choice: the owner's, 2026-12-12 (docs/verification-codes.md). */
  defaultMinutes: 30,
  /** The longest lifetime read, in minutes: a mail that says more is read as this.
   * Choice: who asked for a code uses it the same day. */
  longestMinutes: 24 * 60,
  /** How long an expired code or link stays as an expired line.
   * Choice: half a day, so that the evening shows what came in the morning. */
  shownMs: 12 * 60 * 60_000,
} as const;

/** Where a code or link is at `now`: usable, shown as expired, or no longer shown. */
export type ExpiryPhase = "live" | "expired" | "gone";
export function expiryPhase(expiresAt: number, now: number): ExpiryPhase {
  if (!Number.isFinite(expiresAt)) return "gone";
  if (now < expiresAt) return "live";
  return now < expiresAt + EXPIRY_LIMITS.shownMs ? "expired" : "gone";
}
