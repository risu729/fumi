/** One address mail named, with a display name it was given and its count of mails. */
export interface Correspondent {
  address: string;
  name: string | null;
  mails: number;
}

/** Suggestions shown under a field at once. */
const SHOWN = 6;

/**
 * The suggestions for what is typed, best first: an address or a word of a name that
 * starts with it, then one that holds it, each by its count of mails (the order read).
 */
export function suggestionsFor(rows: Correspondent[], typed: string): Correspondent[] {
  const text = typed.trim().toLowerCase();
  // Nothing typed suggests nothing: a list over the next fields would take a tap meant
  // for them.
  if (text === "") return [];
  const starts: Correspondent[] = [];
  const holds: Correspondent[] = [];
  for (const row of rows) {
    const name = row.name?.toLowerCase() ?? "";
    if (row.address === text) continue;
    if (
      row.address.startsWith(text) ||
      row.address.split("@")[1]?.startsWith(text) ||
      name.split(/[\s"'(<]+/).some((word) => word.startsWith(text))
    )
      starts.push(row);
    else if (row.address.includes(text) || name.includes(text)) holds.push(row);
    if (starts.length >= SHOWN) break;
  }
  return [...starts, ...holds].slice(0, SHOWN);
}
