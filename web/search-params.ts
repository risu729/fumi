import { defaultParseSearch, defaultStringifySearch } from "@tanstack/react-router";

// The router reads each value of the address as JSON where it can, so `?q=4821` would
// arrive as a number and `?q=12345678901234567890` as another number. The search box's
// `q` is text as typed, whoever wrote the address (a form sent before the page's script
// ran, a pasted link): it is read and written as it is, and every other value as the
// router does.

export function parseSearch(searchStr: string): Record<string, unknown> {
  const search = defaultParseSearch(searchStr);
  const q = new URLSearchParams(searchStr).get("q");
  return q === null ? search : { ...search, q };
}

export function stringifySearch(search: Record<string, unknown>): string {
  const { q, ...rest } = search;
  const others = defaultStringifySearch(rest);
  if (typeof q !== "string") return others;
  return `${others}${others === "" ? "?" : "&"}q=${encodeURIComponent(q)}`;
}
