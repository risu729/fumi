import { useEffect, useState } from "react";
import { getCorrespondents } from "./mail.ts";
import type { Correspondent } from "./suggestions.ts";

export type PersonField = "from" | "to";

/** How long a read of the addresses serves the box before it is read again. */
const FRESH_MS = 5 * 60_000;

/** The addresses read so far in this window, by field, with when they were read. */
const read: Partial<Record<PersonField, { at: number; rows: Correspondent[] }>> = {};

/**
 * The addresses mail named in `field`, the ones with the most mails first: read once they
 * are wanted (`field` is not null), then kept for a few minutes. Null until read, or when
 * the read failed: the box then works without suggesting anyone.
 */
export function useCorrespondents(field: PersonField | null): Correspondent[] | null {
  const [rows, setRows] = useState<Partial<Record<PersonField, Correspondent[]>>>({});
  useEffect(() => {
    if (field === null) return undefined;
    let current = true;
    const load = async () => {
      let kept = read[field];
      if (!kept || Date.now() - kept.at >= FRESH_MS) {
        const answer = await getCorrespondents({ data: { field } });
        if (answer.status !== "ready") return;
        kept = { at: Date.now(), rows: answer.rows };
        read[field] = kept;
      }
      const found = kept.rows;
      if (current) setRows((before) => ({ ...before, [field]: found }));
    };
    // A failed read leaves the box without them.
    load().catch(() => {});
    return () => {
      current = false;
    };
  }, [field]);
  return field === null ? null : (rows[field] ?? null);
}
