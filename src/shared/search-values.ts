/** Shared by the web filters and the Worker. Each list of values is a union within one
 * operator. Distinct operators, including repeated ones, still intersect. */
export const SEARCH_STATES = ["new", "kept", "done", "unmarked"] as const;
export type SearchState = (typeof SEARCH_STATES)[number];
export const TODO = ["new", "kept"] as const;
export const OUTCOME_RESULTS = [
  "notified",
  "left",
  "ignored",
  "owner",
  "unknown",
  "pending",
  "failed",
] as const;
export const SEARCH_OUTCOMES = [...OUTCOME_RESULTS, "none"] as const;
export type SearchOutcome = (typeof SEARCH_OUTCOMES)[number];
export const NOT_NOTIFIED = SEARCH_OUTCOMES.filter((value) => value !== "notified");

/** Return only constants from the allowlist, in display order. An empty, unknown or
 * repeated value invalidates the whole operator. */
function choices<T extends string>(value: string, allowed: readonly T[]): T[] | undefined {
  const parts = value.toLowerCase().split(",");
  if (parts.length > allowed.length) return undefined;
  const found = allowed.filter((part) => parts.includes(part));
  return found.length === parts.length ? found : undefined;
}

export const searchStates = (value: string): readonly SearchState[] | undefined =>
  value.toLowerCase() === "todo" ? TODO : choices(value, SEARCH_STATES);

export const searchOutcomes = (value: string) => choices(value, SEARCH_OUTCOMES);
