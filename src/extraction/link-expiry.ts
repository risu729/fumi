/**
 * How long a sign-in link stays valid, as its mail says it in words: "This link
 * expires in 10 minutes", "The link is valid for 1 hour", `このリンクの有効期限は30分`,
 * `URLは60分以内に開いてください`. The web client shows a sign-in link until then, then
 * 12 hours as expired ([sign-in links](../../docs/sign-in-links.md#in-the-web-client);
 * owner, 2026-12-11 16:20 UTC). Fixed patterns, no model. A verification code's lifetime
 * (src/extraction/code-expiry.ts) is read with the same clause patterns.
 *
 * Only a sentence that names the link (`link`, `URL`, `button`, `リンク`, `URL`) is read,
 * so "Offer valid for 24 hours" or `クーポンは24時間有効です` say nothing about it.
 */

import { LIFETIME_MAX_MINUTES } from "./expiry.ts";

/** The longest lifetime read, in minutes: a mail that says more is read as this. */
export const LINK_LIFETIME_MAX_MINUTES = LIFETIME_MAX_MINUTES;
/** Characters of the text read: the expiry sits near the link, near the top. */
const TEXT_CHARACTERS = 8_000;

const NUMBER_WORDS = new Map([
  ["a", 1],
  ["an", 1],
  ["one", 1],
  ["two", 2],
  ["three", 3],
  ["five", 5],
  ["ten", 10],
  ["fifteen", 15],
  ["twenty", 20],
  ["thirty", 30],
  ["sixty", 60],
]);
/** A number not after a digit, a clock separator or `時` (spaces between allowed):
 * `18時30分` and `18時 30分` are a time of day, not 30 minutes. */
const DIGITS = String.raw`(?<![\d時:]\s*)(\d{1,4})`;
const AMOUNT = String.raw`(?:${DIGITS}|(a|an|one|two|three|five|ten|fifteen|twenty|thirty|sixty))`;
const UNIT = String.raw`(minutes?|mins?|hours?|hrs?)`;

/** A sentence that names the link. */
export const NAMES_LINK = /\b(?:link|url|button)s?\b|リンク|URL/iu;
/** Sentence ends: `.`, `!`, `?`, `。` and line breaks. */
export const SENTENCE = /[^.!?。\n]+/gu;

/**
 * English: an expiry or validity word, then within 40 characters "in", "for", "after"
 * or "within" and an amount of minutes or hours. Japanese: `有効` then within 20
 * characters an amount of `分` or `時間`, or an amount of `分` or `時間` followed by
 * `以内`, `有効`, `で無効`, `後に使えなく`, `の有効期限` and the like.
 */
const PATTERNS: RegExp[] = [
  new RegExp(
    String.raw`\b(?:expires?|expiring|expiration|valid|active|good|usable|works?)\b.{0,40}?\b(?:in|for|after|within)\s+(?:the\s+next\s+)?${AMOUNT}\s*${UNIT}\b`,
    "giu",
  ),
  new RegExp(String.raw`有効.{0,20}?${DIGITS}\s*()(分|時間)`, "gu"),
  new RegExp(
    String.raw`${DIGITS}\s*()(分|時間)(?:間)?(?:以内|有効|で無効|で失効|後に無効|後に失効|後に使えなく|後に使用できなく|を過ぎると|の有効期限)`,
    "gu",
  ),
];

/** The expiry word and the amount must be in one clause: "If the link expires, request
 * a new one within 24 hours" states no lifetime. */
export const CLAUSE_BREAK = /[,;、]/u;
/** A clause about another period: the session after sign-in, a new link, a delivery. */
export const OTHER_PERIOD =
  /\b(?:if|signed in|logged in|session|request a new|resend)\b|場合|再発行|再送|ログイン状態|ログインしたまま|発送/iu;

function minutes(amount: string, unit: string): number | null {
  const count = NUMBER_WORDS.get(amount.toLowerCase()) ?? Number.parseInt(amount, 10);
  if (!Number.isFinite(count) || count <= 0) return null;
  const hours = /^(?:hours?|hrs?|時間)$/iu.test(unit);
  return Math.min(count * (hours ? 60 : 1), LINK_LIFETIME_MAX_MINUTES);
}

/** The shortest lifetime one clause states, in minutes, or `null`. */
export function clauseLifetimeMinutes(clause: string): number | null {
  let shortest: number | null = null;
  for (const pattern of PATTERNS)
    for (const match of clause.matchAll(pattern)) {
      const found = minutes(match[1] ?? match[2]!, match[3]!);
      if (found !== null && (shortest === null || found < shortest)) shortest = found;
    }
  return shortest;
}

/**
 * The shortest lifetime that the start of `text` (plain text: for an HTML part, its
 * text) states for the link, in minutes, or `null` when it states none. The shortest,
 * when it states several: showing a link as expired too early is the safe side.
 */
export function linkLifetimeMinutes(text: string): number | null {
  const plain = text.slice(0, TEXT_CHARACTERS).normalize("NFKC");
  let shortest: number | null = null;
  for (const [sentence] of plain.matchAll(SENTENCE)) {
    if (!NAMES_LINK.test(sentence)) continue;
    for (const clause of sentence.split(CLAUSE_BREAK)) {
      if (OTHER_PERIOD.test(clause)) continue;
      const found = clauseLifetimeMinutes(clause);
      if (found !== null && (shortest === null || found < shortest)) shortest = found;
    }
  }
  return shortest;
}
