/**
 * How long a sign-in link stays valid, as its mail says it in words: "This link
 * expires in 10 minutes", "valid for 1 hour", `有効期限は30分`, `24時間以内`. The web
 * client shows a sign-in link until then, then 15 minutes as expired
 * ([sign-in links](../docs/sign-in-links.md#in-the-web-client); owner, 2026-12-11
 * 16:20 UTC). Fixed patterns, no model.
 */

/** The longest lifetime read, in minutes: a mail that says more is read as this. */
export const LINK_LIFETIME_MAX_MINUTES = 24 * 60;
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
const AMOUNT = String.raw`(\d{1,4}|a|an|one|two|three|five|ten|fifteen|twenty|thirty|sixty)`;
const UNIT = String.raw`(minutes?|mins?|hours?|hrs?)`;

/**
 * English: an expiry or validity word, then within 40 characters of the same sentence
 * "in", "for", "after" or "within" and an amount of minutes or hours. Japanese: `有効期限`
 * or `有効` then within 20 characters an amount of `分` or `時間`, or an amount of `分` or
 * `時間` followed by `以内`, `有効` or `で無効`/`で失効`/`後に無効`.
 */
const PATTERNS: { pattern: RegExp; amount: number; unit: number }[] = [
  {
    pattern: new RegExp(
      String.raw`\b(?:expires?|expiring|expiration|valid|active|good|usable|works)\b[^.!?\n]{0,40}?\b(?:in|for|after|within)\s+(?:the\s+next\s+)?${AMOUNT}\s*${UNIT}\b`,
      "giu",
    ),
    amount: 1,
    unit: 2,
  },
  {
    pattern: /有効(?:期限|期間|時間)?[^。\n]{0,20}?(\d{1,4})\s*(分|時間)/gu,
    amount: 1,
    unit: 2,
  },
  {
    pattern:
      /(\d{1,4})\s*(分|時間)(?:間)?(?:以内|有効|で無効|で失効|後に無効|後に失効|を過ぎると)/gu,
    amount: 1,
    unit: 2,
  },
];

function minutes(amount: string, unit: string): number | null {
  const count = NUMBER_WORDS.get(amount.toLowerCase()) ?? Number.parseInt(amount, 10);
  if (!Number.isFinite(count) || count <= 0) return null;
  const hours = /^(?:hours?|hrs?|時間)$/iu.test(unit);
  return Math.min(count * (hours ? 60 : 1), LINK_LIFETIME_MAX_MINUTES);
}

/**
 * The shortest lifetime the start of `text` states, in minutes, or `null` when it
 * states none. The shortest, when it states several: showing a link as expired too
 * early is the safe side.
 */
export function linkLifetimeMinutes(text: string): number | null {
  const plain = text.slice(0, TEXT_CHARACTERS).normalize("NFKC");
  let shortest: number | null = null;
  for (const { pattern, amount, unit } of PATTERNS)
    for (const match of plain.matchAll(pattern)) {
      const found = minutes(match[amount]!, match[unit]!);
      if (found !== null && (shortest === null || found < shortest)) shortest = found;
    }
  return shortest;
}
