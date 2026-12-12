/** A web address found in a mail's text, as written and as the link opens it. */
export interface TextLink {
  text: string;
  href: string;
}

// The characters a URL may hold (RFC 3986), so an address ends at a space, a quote, `<`,
// or the Japanese word written right after it.
const ADDRESS = /\bhttps?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/gi;
// Punctuation that ends a sentence rather than the address.
const TRAILING = /[.,;:!?'*]+$/;

/**
 * The text of a mail as plain text and the web addresses in it, in order: `http` and
 * `https` addresses only, as links of the frame keep them (src/mail-html.ts), and none to
 * `ownHost`, fumi's own host, whose pages take a link followed from fumi as its own.
 */
export function textLinks(text: string, ownHost: string): (string | TextLink)[] {
  const parts: (string | TextLink)[] = [];
  let shown = 0;
  for (const match of text.matchAll(ADDRESS)) {
    const written = trimmed(match[0]);
    const href = webHref(written, ownHost);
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
 * or `]` that no `(` or `[` in the address opened (`(see https://example.com/a)`).
 */
function trimmed(address: string): string {
  let rest = address;
  for (;;) {
    const before = rest;
    rest = rest.replace(TRAILING, "");
    for (const [open, close] of [
      ["(", ")"],
      ["[", "]"],
    ] as const)
      if (rest.endsWith(close) && count(rest, close) > count(rest, open)) rest = rest.slice(0, -1);
    if (rest === before) return rest;
  }
}
const count = (text: string, character: string) => text.split(character).length - 1;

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
