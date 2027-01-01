import { mailAddress } from "../src/shared/mail-address.ts";

/** Where one address ends and the next begins; also the marks a Japanese keyboard gives. */
const BETWEEN = new Set([",", ";", "\n", "\u3001", "\uff0c", "\uff1b"]);

/** The entries typed or pasted in a field: `a@b.example, "Doe, Jane" <j@b.example>`. */
function entries(typed: string): string[] {
  const found = [""];
  let quoted = false;
  for (const character of typed) {
    if (character === '"') quoted = !quoted;
    if (!quoted && BETWEEN.has(character)) found.push("");
    else found[found.length - 1] += character;
  }
  return found;
}

export interface TypedAddresses {
  /** Each once, in the order typed. */
  found: string[];
  /** What is no address that mail can go to. */
  wrong: string[];
}

export function typedAddresses(typed: string): TypedAddresses {
  const found = new Map<string, string>();
  const wrong: string[] = [];
  for (const entry of entries(typed)) {
    const text = entry.trim();
    if (text === "") continue;
    // `Jane Doe <j@b.example>`, as copied from another mail app.
    const one = mailAddress((/<([^<>]*)>$/.exec(text)?.[1] ?? text).trim());
    if (one === null) wrong.push(text);
    else if (!found.has(one.toLowerCase())) found.set(one.toLowerCase(), one);
  }
  return { found: [...found.values()], wrong };
}

/** The entry still being typed at the end, for the suggestions. */
export const lastTyped = (typed: string) => entries(typed).at(-1)!.trim();

/** The field with that last entry made this address, ready for another one. */
export function withLast(typed: string, address: string): string {
  const last = entries(typed).at(-1)!;
  const before = typed.slice(0, typed.length - last.length).trimEnd();
  return `${before}${before ? " " : ""}${address}, `;
}

/** The addresses of a field as they stand in it. */
export const joined = (addresses: string[]) => addresses.join(", ");
