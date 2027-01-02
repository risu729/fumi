// The mail state (ADR 0017) as SQL, for the lists and the search.
import type { SearchState } from "../shared/search-values.ts";

const START_SQL = "(SELECT start_at FROM mail_state_start WHERE id=1)";

/**
 * The mail state from a stored decision and a receive time, both given as SQL: the
 * decision, `new` when there is none and the item arrived at or after the start time (none
 * while that is unset), else null.
 */
const stateSql = (stored: string, receivedAt: string) =>
  `COALESCE(${stored},CASE WHEN COALESCE(${receivedAt},'')>=${START_SQL} THEN 'new' END)`;

/** The mail state of an item `alias` of `mail_list_items` as the list marks it. */
export const listedStateSql = (alias: string) =>
  stateSql(`${alias}.stored_state`, `${alias}.received_at`);

/**
 * The condition that an item `alias` of `mail_list_items` holds `value`, ignoring copies,
 * written so that the index of the stored state and the time applies, unless `indexed` is
 * false. Bound values: none.
 */
export function itemStateSql(alias: string, value: SearchState | "todo", indexed = true): string {
  const stored = `${indexed ? "" : "+"}${alias}.stored_state`;
  if (value === "unmarked") return `${listedStateSql(alias)} IS NULL`;
  if (value === "new")
    return `(${stored} IS NULL AND COALESCE(${alias}.received_at,'')>=${START_SQL})`;
  if (value === "todo")
    return `(${itemStateSql(alias, "kept", indexed)} OR ${itemStateSql(alias, "new", indexed)})`;
  return `${stored}='${value}'`;
}

/**
 * The same state for a source `alias` read without its item, from `mail_states`. `live`
 * says whether the source can have a state (imported mail cannot).
 */
export const listStateSql = (alias: string, live: string) =>
  `CASE WHEN ${live} THEN ${stateSql(
    `(SELECT state FROM mail_states ms WHERE ms.raw_key=${alias}.raw_key)`,
    `${alias}.received_at`,
  )} END`;

/**
 * The note of source `alias`. The list shows a kept one's, what is still owed on it; an
 * Undo writes back the one its item had.
 */
export const listNoteSql = (alias: string) =>
  `(SELECT note FROM mail_states ms WHERE ms.raw_key=${alias}.raw_key)`;
