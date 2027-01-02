/** The start of a message's text on one line, as a list row shows it. Cut by code points, so
 * that no surrogate pair is cut in half. */
export const previewText = (text: string, characters: number): string =>
  Array.from(text.replace(/\s+/g, " ").trim()).slice(0, characters).join("");
