// Pages over the mailbox's outgoing rows, in the order they were written.
import * as v from "valibot";
import { decodePageToken, encodePageToken, PAGE_LIMITS } from "../shared/page-token.ts";
import { db, fail, type OutboundContext } from "./outbound-input.ts";

const rowid = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const positionSchema = v.strictObject({ snapshot: rowid, after: rowid, table: v.string() });

export function pageLimit(limit: number = PAGE_LIMITS.defaultRows): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_LIMITS.rows) fail("invalid_limit");
  return limit;
}

export async function pageState(
  ctx: OutboundContext,
  table: "outbound_drafts" | "outbound_operations" | "outbound_schedules",
  cursor: string | undefined,
) {
  if (cursor === undefined) {
    const snapshot = await db(ctx)
      .prepare(`SELECT coalesce(max(rowid),0) FROM ${table}`)
      .first<number>("coalesce(max(rowid),0)");
    return { snapshot: snapshot ?? 0, after: 0 };
  }
  const position =
    cursor.length > PAGE_LIMITS.rowTokenCharacters ? null : decodePageToken(cursor, positionSchema);
  if (!position || position.table !== table || position.snapshot < position.after)
    fail("invalid_cursor");
  return { snapshot: position.snapshot, after: position.after };
}

export function pageCursor(snapshot: number, after: number, table: string) {
  return encodePageToken({ snapshot, after, table });
}
