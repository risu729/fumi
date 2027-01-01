// Pages over a principal's own rows, in the order they were written.
import { db, fail, type OutboundContext } from "./outbound-input.ts";

export function pageLimit(limit = 20): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail("invalid_limit");
  return limit;
}

export async function pageState(
  ctx: OutboundContext,
  table: "outbound_drafts" | "outbound_operations" | "outbound_schedules",
  owner: string,
  cursor: string | undefined,
) {
  if (cursor === undefined) {
    const snapshot = await db(ctx)
      .prepare(`SELECT coalesce(max(rowid),0) FROM ${table} WHERE principal_id = ?`)
      .bind(owner)
      .first<number>("coalesce(max(rowid),0)");
    return { snapshot: snapshot ?? 0, after: 0 };
  }
  if (typeof cursor !== "string" || cursor.length > 512) fail("invalid_cursor");
  try {
    const parsed = JSON.parse(atob(cursor)) as { snapshot: number; after: number; table: string };
    if (
      parsed.table !== table ||
      !Number.isSafeInteger(parsed.snapshot) ||
      !Number.isSafeInteger(parsed.after) ||
      parsed.after < 0 ||
      parsed.snapshot < parsed.after
    )
      fail("invalid_cursor");
    return { snapshot: parsed.snapshot, after: parsed.after };
  } catch {
    return fail("invalid_cursor");
  }
}

export function pageCursor(snapshot: number, after: number, table: string) {
  return btoa(JSON.stringify({ snapshot, after, table }));
}
