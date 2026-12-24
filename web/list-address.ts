import type { Kind } from "./filters.tsx";

/**
 * What the address of All mail holds (docs/web-client.md, "One screen"): `?q=`, the
 * query as typed, `?type=`, one kind alone, and where a page starts. The router hands on
 * the raw value beside the validated one, so each is taken with the same check everywhere
 * it is read.
 */
export type ListSearch = Record<string, unknown>;

/** The position an "Older mail" link carries; anything else in the address is none. */
export const position = (search: ListSearch) =>
  typeof search["before"] === "string" && search["before"] !== "" ? search["before"] : null;
/** The search's position a "More results" read carries; anything else is none. */
export const pageOf = (search: ListSearch) =>
  typeof search["page"] === "string" && search["page"] !== "" ? search["page"] : null;
/** What the address holds of the query, as typed (web/search-params.ts). */
export const queryOf = (search: ListSearch) =>
  typeof search["q"] === "string" ? search["q"].trim() : "";
/** `?type=mail` or `?type=sms` keeps that kind alone; any other value shows both. */
export const kindOf = (search: ListSearch): Kind | null =>
  search["type"] === "mail" || search["type"] === "sms" ? search["type"] : null;
/** The address of All mail for a query and a kind, as its links carry them. */
export const here = (q: string, kind: Kind | null): { q?: string; type?: Kind } => ({
  ...(q === "" ? {} : { q }),
  ...(kind === null ? {} : { type: kind }),
});
/** The position an "Older sent mail" link carries; anything else in the address is none. */
export const sentPosition = pageOf;
