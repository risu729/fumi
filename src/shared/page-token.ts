// Page tokens: where the next page of a list starts, as base64url JSON. A token comes back
// from the caller, who can write anything in it, so it is read with the list's schema.
import * as v from "valibot";

/** Pages of every list and search that a caller pages through. */
export const PAGE_LIMITS = {
  /** Rows of one page at most.
   * Choice: each row is some hundred characters, and a model reads them all. */
  rows: 50,
  /** And when the caller names no number. Choice: what one looks for is mostly among them. */
  defaultRows: 20,
  /** Characters of a search's position, which repeats the words of the search.
   * Choice: 1,000 Japanese characters and a phrase of 200 take some 4,900. Only a search full of
   * control characters takes more than this. */
  tokenCharacters: 8192,
  /** Characters of a position that has row numbers only. Choice: these are far shorter. */
  rowTokenCharacters: 512,
} as const;

export function encodePageToken(position: unknown): string {
  return new TextEncoder()
    .encode(JSON.stringify(position))
    .toBase64({ alphabet: "base64url", omitPadding: true });
}

/**
 * The position in a token, or null when it does not have the schema's shape. Also reads the
 * plain base64 that some lists wrote before 2027-01-02.
 */
export function decodePageToken<Position>(
  token: string,
  schema: v.GenericSchema<unknown, Position>,
): Position | null {
  let json: string;
  try {
    json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.fromBase64(token.replaceAll("+", "-").replaceAll("/", "_"), {
        alphabet: "base64url",
      }),
    );
  } catch {
    return null;
  }
  const position = v.safeParse(v.pipe(v.string(), v.parseJson(), schema), json);
  return position.success ? position.output : null;
}
