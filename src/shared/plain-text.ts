const encoder = new TextEncoder();

/** Cut to at most `limit` UTF-8 bytes on a code point boundary. */
export function truncateBytes(value: string, limit: number): string {
  let result = "";
  let size = 0;
  for (const character of value) {
    size += encoder.encode(character).byteLength;
    if (size > limit) break;
    result += character;
  }
  return result;
}

/** Replace C0 controls and DEL; header text in a composed body stays on one line. */
export function controlFree(value: string, replacement: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? replacement : character;
  }).join("");
}
