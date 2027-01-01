// The mail state (ADR 0017) as SQL, for the lists and the search.
import type { SearchState } from "../shared/search-values.ts";

/**
 * The mail state of a live original `s` (ADR 0017): `kept` and `done` are stored rows,
 * `new` is no row on mail received at or after the start time (none while it is unset).
 * Bound values: none.
 */
export const stateRow = (alias: string, state: "kept" | "done") =>
  `${alias}.raw_key IN (SELECT raw_key FROM mail_states WHERE state='${state}')`;

const newSql = (alias: string) =>
  `(NOT EXISTS(SELECT 1 FROM mail_states m WHERE m.raw_key=${alias}.raw_key)
    AND ${alias}.received_at>=(SELECT start_at FROM mail_state_start WHERE id=1))`;

export const todoSql = (alias: string) => `(${stateRow(alias, "kept")} OR ${newSql(alias)})`;

/** The condition that an item of table or alias `alias` holds `value`, ignoring copies. */
export function itemStateSql(alias: string, value: SearchState | "todo") {
  if (value === "unmarked") return `${listStateSql(alias, "1")} IS NULL`;
  if (value === "new") return newSql(alias);
  if (value === "todo") return todoSql(alias);
  return stateRow(alias, value);
}

/**
 * The mail state of an item `alias` as the list marks it (ADR 0017): its stored decision,
 * `new` when it has none and arrived since the start time, else null. `live` says
 * whether the item can have a state (imported mail cannot).
 */
export const listStateSql = (alias: string, live: string) =>
  `CASE WHEN ${live} THEN COALESCE(
    (SELECT state FROM mail_states ms WHERE ms.raw_key=${alias}.raw_key),
    CASE WHEN COALESCE(${alias}.received_at,'')>=(SELECT start_at FROM mail_state_start WHERE id=1)
      THEN 'new' END) END`;

/**
 * The note of item `alias`. The list shows a kept one's, what is still owed on it; an Undo
 * writes back the one its item had.
 */
export const listNoteSql = (alias: string) =>
  `(SELECT note FROM mail_states ms WHERE ms.raw_key=${alias}.raw_key)`;
