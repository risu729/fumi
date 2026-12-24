// The rows of a list for the keyboard: which one has the focus, and giving it to one.
import { listPane } from "./wide.ts";

const rowOf = (id: string) =>
  document.querySelector<HTMLElement>(
    `li:is([data-mail="${CSS.escape(id)}"], [data-sent="${CSS.escape(id)}"])`,
  );

/** The mail of the row that has the focus. */
export const focusedRow = () =>
  document.activeElement?.closest<HTMLElement>("li[data-mail]")?.dataset["mail"] ?? null;

/** Where the rows are seen: under the list's header, over what stands at the foot. */
function seen() {
  const header = document.querySelector("[data-list-pane] header")?.getBoundingClientRect();
  // The app's places are at the foot on a phone, and at the side of a wider window.
  const feet = [...document.querySelectorAll("[data-selection], nav[aria-label=Places]")]
    .map((foot) => foot.getBoundingClientRect().top)
    .filter((top) => top > window.innerHeight / 2);
  return { from: header?.bottom ?? 0, to: Math.min(window.innerHeight, ...feet) };
}

/** Scrolls the list as little as shows the row; a row in view stays where it is. */
export function showRow(id: string) {
  const row = rowOf(id)?.getBoundingClientRect();
  if (!row) return;
  const { from, to } = seen();
  const by = row.top < from ? row.top - from : Math.max(0, row.bottom - to);
  if (by !== 0) (listPane() ?? window).scrollBy(0, by);
}

/** The first row that is not under the list's header. */
export function firstRowOnScreen(): string | null {
  const { from } = seen();
  for (const row of document.querySelectorAll<HTMLElement>("li[data-mail]"))
    if (row.getBoundingClientRect().top >= from - 1) return row.dataset["mail"] ?? null;
  return null;
}

/** Whether there is such a row to take the focus. */
export function focusRow(id: string): boolean {
  const link = rowOf(id)?.querySelector<HTMLElement>("a");
  if (!link) return false;
  link.focus({ preventScroll: true });
  showRow(id);
  return true;
}

/** The mail that Escape left on a narrow window, whose row has the focus once it is drawn. */
let left: string | null = null;
export const leaveFor = (id: string) => {
  left = id;
};
export const takeLeft = () => {
  const id = left;
  left = null;
  return id;
};
