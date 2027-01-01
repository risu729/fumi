/** A web address found in a mail's text, as written and as the link opens it. */
export interface TextLink {
  text: string;
  href: string;
}

// The characters a URL may hold (RFC 3986), so an address ends at a space, a double
// quote, `<`, or the Japanese word written right after it (a host in Japanese is not
// linked; its `xn--` form is).
const ADDRESS = /\bhttps?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/gi;
// Punctuation that ends a sentence rather than the address.
const TRAILING = new Set([".", ",", ";", ":", "!", "?", "'", "*"]);
// Longer is not taken for an address: a mail cannot make the page link a run of text.
const LONGEST = 2048;

/**
 * The text of a mail as plain text and the web addresses in it, in order: `http` and
 * `https` addresses only, as links of the frame keep them (src/mail/mail-html.ts), and none to
 * `ownHost`, fumi's own host, whose pages take a link followed from fumi as its own.
 */
export function textLinks(text: string, ownHost: string): (string | TextLink)[] {
  const parts: (string | TextLink)[] = [];
  let shown = 0;
  for (const match of text.matchAll(ADDRESS)) {
    const written = trimmed(match[0]);
    const href = written.length > LONGEST ? null : webHref(written, ownHost);
    if (href === null) continue;
    if (match.index > shown) parts.push(text.slice(shown, match.index));
    parts.push({ text: written, href });
    shown = match.index + written.length;
  }
  if (shown < text.length) parts.push(text.slice(shown));
  return parts;
}

/**
 * The address without what closes the sentence around it: final punctuation, and a `)`
 * or `]` that no `(` or `[` in the address opened (`(see https://example.com/a)`). One
 * walk back from the end, so a run of brackets costs no more than its length.
 */
function trimmed(address: string): string {
  let parentheses = 0;
  let brackets = 0;
  for (const character of address) {
    if (character === "(") parentheses++;
    else if (character === ")") parentheses--;
    else if (character === "[") brackets++;
    else if (character === "]") brackets--;
  }
  let end = address.length;
  for (; end > 0; end--) {
    const character = address[end - 1]!;
    if (TRAILING.has(character)) continue;
    // More closed than opened: this one closes the sentence's bracket.
    if (character === ")" && parentheses < 0) parentheses++;
    else if (character === "]" && brackets < 0) brackets++;
    else break;
  }
  return address.slice(0, end);
}

function webHref(address: string, ownHost: string): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname === "") return null;
  // `fumi.example.` is the same host as `fumi.example`.
  if (withoutRootDot(url.host) === withoutRootDot(ownHost)) return null;
  return url.href;
}
const withoutRootDot = (host: string) => host.toLowerCase().replace(/\.(?=:\d+$|$)/, "");
