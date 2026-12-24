/** `12 kB`: a size as a person reads it, in decimal units as file managers show them. */
export function size(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const units = ["kB", "MB", "GB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

const BYTES: Record<string, number> = { B: 1, kB: 1000, MB: 1e6, GB: 1e9 };

/** `12 of 48 kB`: how much of a file has been read, in the unit of the whole. */
export function sizeSoFar(read: number, whole: number): string {
  const text = size(whole);
  const [number = "", unit = ""] = text.split(" ");
  const value = Math.min(read, whole) / (BYTES[unit] ?? 1);
  return `${number.includes(".") ? value.toFixed(1) : Math.round(value)} of ${text}`;
}
