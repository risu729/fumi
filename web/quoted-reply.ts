// Recognize a reply at the end of a message, without reading another message.
// Both replies and forwards from src/outbound/outbound-compose.ts use gmail_quote.

export function attribution(line: string) {
  if (line.length > 512 || /[\r\n]/.test(line.trim())) return false;
  const text = line.trim().replace(/\s+/g, " ");
  // "On balance, this is what I wrote:" can introduce the author's own words.
  // Look for a sender address, fumi's fallback or a weekday and a short name.
  const weekday = /^On (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), /.exec(text);
  return (
    text === "<unknown sender> wrote:" ||
    /^On .+ (?:<?[^\s<>@]+@[^\s<>@]+>?|<unknown sender>) wrote:$/i.test(text) ||
    (weekday !== null &&
      /^(?:[\p{Lu}\p{Lo}][\p{L}\p{M}'-]{1,40} ){1,2}wrote:$/u.test(
        text.slice(weekday[0].length),
      )) ||
    /^(?:[\p{L}\p{M}\p{N}' -]{1,80} )?<?[^\s<>@]+@[^\s<>@]+>? wrote:$/iu.test(text) ||
    /^\d{4}年\d{1,2}月\d{1,2}日.+@.+[:：]$/.test(text)
  );
}

type Line = { index: number; end: number; value: string };

/**
 * The index of the attribution in the original string. Keep all lines visible for an
 * inline answer, a quote without its attribution, or a mail with no reply of its own.
 */
export function quotedTextAt(text: string): number | null {
  let prior: Line | undefined;
  let last: Line | undefined;
  let lines = 0;
  let at: number | null = null;
  let content = false;
  // Visit nonempty lines once, preserving CRLF, indentation and blank lines as written.
  for (const line of text.matchAll(/[^\r\n]+/g)) {
    const value = line[0].trim();
    if (!value) continue;
    if (!value.startsWith(">")) {
      if (at !== null) return null;
      prior = last;
      last = { index: line.index, end: line.index + line[0].length, value };
      lines++;
      continue;
    }
    if (at === null) {
      if (!last || !prior) return null;
      // A long Gmail attribution may wrap before the address or the last word.
      // A sentence starting with "On" before an address can be the reply itself.
      if (
        prior.value.length + last.value.length < 512 &&
        /^On .+\b\d{4}\b.*\b\d{1,2}:\d{2}\b/i.test(prior.value) &&
        !/[.!?]$/.test(prior.value) &&
        /^(?:<?[^\s<>@]+@[^\s<>@]+> )?wrote:$/i.test(last.value) &&
        /^(?:\r\n?|\n)$/.test(text.slice(prior.end, last.index))
      ) {
        if (lines < 3 || !attribution(`${prior.value} ${last.value}`)) return null;
        at = prior.index;
      } else {
        if (!attribution(last.value)) return null;
        at = last.index;
      }
    }
    if (/[^>\s]/.test(value)) content = true;
  }
  return content ? at : null;
}
