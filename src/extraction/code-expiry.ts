/**
 * When a verification code stops working, as its mail or SMS says it in words: "Your
 * code will expire in 10 minutes", "It expires in 15 minutes.", `有効期限は10分です`,
 * `このワンタイム パスワードは 10 分後に使えなくなります`, or as a time of day:
 * `有効期限：2026/11/12 18:49:37`, `有効期間： 11月12日17時19分まで`. The web client shows
 * the code until then, then 12 hours as expired, then not at all
 * ([verification codes](../../docs/verification-codes.md#expiry); owner, 2026-12-12 05:34
 * UTC). Fixed patterns, no model.
 *
 * Unlike a sign-in link's, the sentence need not name the code: code mail often says
 * "It expires in 15 minutes." or `有効期限は発行から2分間です。` alone. A sentence that
 * names something else (a link, a coupon, a delivery, support hours) says nothing about
 * the code, and a time of day more than 25 hours after receipt (a gift card's, a
 * password's) is skipped rather than read as 24 hours.
 */
import { EXPIRY_LIMITS, expiryPhase } from "./expiry.ts";
import {
  CLAUSE_BREAK,
  clauseLifetimeMinutes,
  NAMES_LINK,
  OTHER_PERIOD,
  SENTENCE,
} from "./link-expiry.ts";

const CODE_EXPIRY_LIMITS = {
  /** Characters read from the start of the subject and the text.
   * Choice: the lifetime stands near the code, which is in the first 3,500. */
  textCharacters: 8_000,
  /** A stated time this long before receipt is a misreading, not a code that had expired
   * on arrival. Choice: mail is seldom ten minutes on its way. */
  earlyMs: 10 * 60_000,
  /** A time of day later than this after receipt is about something else (a gift card, a
   * password), not the code: skipped rather than read as 24 hours.
   * From: the longest lifetime read, and an hour for a clock or a slow delivery. */
  lateMs: (EXPIRY_LIMITS.longestMinutes + 60) * 60_000,
} as const;
/** A sentence about something other than the code. */
const NAMES_OTHER =
  /\b(?:coupons?|offers?|deals?|sales?|points?|campaigns?|trials?|subscriptions?|deliver(?:y|ed)|shipp(?:ing|ed)|support|available|a day)\b|クーポン|キャンペーン|ポイント|特典|セール|配送|発送|お届け|営業|受付|窓口|サポート|問い?合わ?せ|ギフト/iu;
/** "This code expires after 10 minutes or if you request a new code": the clause ends
 * at "or". */
const CODE_CLAUSE_BREAK = new RegExp(String.raw`${CLAUSE_BREAK.source}|\bor\b`, "iu");
/**
 * A time of day after an expiry label, in Japan time: `有効期限：2026/11/12 18:49`,
 * `有効期間： 11月12日17時19分まで`, `[有効期限] 12/07 04:56`. Only after a Japanese label,
 * so the time zone is Japan's.
 */
const AT_TIME =
  /(?:有効期限|有効期間|有効時間)[^\d\n]{0,6}?(?:(\d{4})[/年-])?(\d{1,2})[/月-](\d{1,2})日?(?:\([^)\n]{1,3}\))?\s*(\d{1,2})[:時](\d{2})/gu;
/** An expiry label alone on its line, its time on the next: `■有効期限\n2026年11月29日 03:26`. */
const LABEL_LINE = /(有効期限|有効期間|有効時間)[^\S\n]*:?[^\S\n]*\n\s*(?=\d)/gu;
const JST_OFFSET_MS = 9 * 60 * 60_000;

/** The time an `AT_TIME` match names, near `receivedAt`, or `null`. */
function atTime(match: RegExpMatchArray, receivedAt: number): number | null {
  const [, year, month, day, hour, minute] = match.map((part) =>
    part === undefined ? undefined : Number.parseInt(part, 10),
  );
  if (month! < 1 || month! > 12 || day! < 1 || day! > 31 || hour! > 23 || minute! > 59) return null;
  const at = (inYear: number) => {
    const time = Date.UTC(inYear, month! - 1, day!, hour!, minute!) - JST_OFFSET_MS;
    // `2月31日` would roll over into March.
    return new Date(time + JST_OFFSET_MS).getUTCDate() === day ? time : null;
  };
  if (year !== undefined) return at(year);
  // No year: the year nearest receipt, so that a mail of 31 December saying
  // `1月1日 00時10分` means the next year and one of 1 January saying `12月31日 23時58分`
  // the year before; a past time is then skipped like any other.
  const receivedYear = new Date(receivedAt + JST_OFFSET_MS).getUTCFullYear();
  let nearest: number | null = null;
  for (const inYear of [receivedYear - 1, receivedYear, receivedYear + 1]) {
    const time = at(inYear);
    if (
      time !== null &&
      (nearest === null || Math.abs(time - receivedAt) < Math.abs(nearest - receivedAt))
    )
      nearest = time;
  }
  return nearest;
}

/**
 * When the code of a mail (its subject and the start of its text; for an HTML part,
 * the HTML's text) or an SMS (an empty subject) received at `receivedAt` stops working,
 * as epoch milliseconds, or `null` when the text states nothing. The earliest, when it
 * states several: showing a code as expired too early is the safe side. At most 24 hours
 * after receipt.
 */
export function codeExpiresAt(subject: string, text: string, receivedAt: number): number | null {
  const plain = `${subject}\n${text}`
    .slice(0, CODE_EXPIRY_LIMITS.textCharacters)
    .normalize("NFKC")
    .replace(LABEL_LINE, "$1 ");
  let earliest: number | null = null;
  const consider = (time: number | null) => {
    if (time === null || time < receivedAt - CODE_EXPIRY_LIMITS.earlyMs) return;
    const capped = Math.min(time, receivedAt + EXPIRY_LIMITS.longestMinutes * 60_000);
    if (earliest === null || capped < earliest) earliest = capped;
  };
  for (const [sentence] of plain.matchAll(SENTENCE)) {
    if (NAMES_LINK.test(sentence) || NAMES_OTHER.test(sentence)) continue;
    for (const match of sentence.matchAll(AT_TIME)) {
      const time = atTime(match, receivedAt);
      if (time !== null && time <= receivedAt + CODE_EXPIRY_LIMITS.lateMs) consider(time);
    }
    for (const clause of sentence.split(CODE_CLAUSE_BREAK)) {
      if (OTHER_PERIOD.test(clause)) continue;
      const minutes = clauseLifetimeMinutes(clause);
      if (minutes !== null) consider(receivedAt + minutes * 60_000);
    }
  }
  return earliest;
}

/** A code as the web client shows it at a given time. */
export interface CodeView {
  /** What Copy copies. Still sent once expired: the mail's text holds it anyway. */
  value: string;
  display: string;
  /** When it stops working (ISO 8601). */
  expires_at: string;
  /** The mail or SMS states the lifetime; otherwise `expires_at` is receipt plus 30
   * minutes and the page says it has likely expired. */
  stated: boolean;
  expired: boolean;
}

/**
 * What the web client shows of a code at `now`, or `null` when it shows nothing any more
 * (12 hours after `expiresAt`). A row stored before expiry was read (`expiresAt` null)
 * is taken as receipt plus 30 minutes, not stated.
 */
export function codeView(
  code: { value: string; display: string } | null,
  expiresAt: number | null,
  stated: boolean,
  receivedAt: string | null,
  now = Date.now(),
): CodeView | null {
  if (code === null) return null;
  const received = Date.parse(receivedAt ?? "");
  const until =
    expiresAt ??
    (Number.isFinite(received) ? received + EXPIRY_LIMITS.defaultMinutes * 60_000 : null);
  if (until === null) return null;
  const phase = expiryPhase(until, now);
  if (phase === "gone") return null;
  return {
    value: code.value,
    display: code.display,
    expires_at: new Date(until).toISOString(),
    stated: expiresAt !== null && stated,
    expired: phase === "expired",
  };
}
