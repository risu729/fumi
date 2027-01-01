// Who wrote a draft, in words (docs/web-client.md, "Writing").
import type { DraftAuthor, DraftAuthors, DraftRevision } from "../src/web/web-context.ts";

const NAMES: Record<DraftAuthor, string> = {
  you: "you",
  agent: "an agent",
  other: "another sign-in",
};

/** Null for a draft that is this sign-in's alone. `opened` is the draft as it was opened, and
 * `draft` what it is now: saved here since, or another one that was kept in its place. */
export function authorsText(
  opened: { draft: DraftRevision | null; authors: DraftAuthors | null },
  draft: DraftRevision | null,
): string | null {
  const { authors } = opened;
  // A page of this version may be answered by an older Worker, which names no authors.
  if (!authors || draft?.id !== opened.draft?.id) return null;
  const { created } = authors;
  const last = draft?.revision === opened.draft?.revision ? authors.changed : "you";
  if (created === last) return created === "you" ? null : `Written by ${NAMES[created]}.`;
  if (created === "you") return `Last changed by ${NAMES[last]}.`;
  return `Begun by ${NAMES[created]}, last changed by ${NAMES[last]}.`;
}
