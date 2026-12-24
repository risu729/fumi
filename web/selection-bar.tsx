import Bookmark from "lucide-react/icons/bookmark";
import Check from "lucide-react/icons/check";
import ListChecks from "lucide-react/icons/list-checks";
import X from "lucide-react/icons/x";
import { pick, stopSelecting, useSelection } from "./selection.ts";
import { ICON_BUTTON } from "./shell.tsx";

/** Starts choosing rows, or stops, for whoever does not hold a row down or press X. */
export function SelectButton() {
  const { offered, picked } = useSelection();
  if (!offered) return null;
  return (
    <button
      type="button"
      aria-label="Select several"
      aria-pressed={picked !== null}
      title="Select several (X)"
      onClick={() => (picked ? stopSelecting() : pick([]))}
      className={`${ICON_BUTTON} ${picked ? "bg-hover" : ""}`}
    >
      <ListChecks aria-hidden="true" size={21} strokeWidth={1.8} />
    </button>
  );
}

const DEED =
  "flex h-12 items-center justify-center gap-2 rounded-xl px-3.5 text-[15px] font-semibold aria-disabled:opacity-50 md:h-11 md:text-sm";

/**
 * What to do with the rows that are chosen: in place of the app's places on a phone, and at
 * the foot of the list on a wider window.
 */
export function SelectionBar(props: {
  count: number;
  busy: boolean;
  onSet: (to: "done" | "kept") => void;
  onStop: () => void;
}) {
  const idle = props.busy || props.count === 0;
  return (
    <section
      aria-label="Chosen mail"
      data-selection
      className="fixed inset-x-0 bottom-0 z-20 flex h-20 items-center gap-2 border-t border-line bg-surface pr-4 pl-1.5 md:left-52 md:h-18 lg:right-auto lg:w-90 lg:border-r xl:w-106 print:hidden"
    >
      <button
        type="button"
        aria-label="Stop selecting"
        title="Stop selecting (Esc)"
        onClick={props.onStop}
        className={ICON_BUTTON}
      >
        <X aria-hidden="true" size={21} strokeWidth={1.8} />
      </button>
      <output className="min-w-0 flex-1 truncate text-[15px] font-semibold tabular-nums">
        {props.count}
        {/* The number alone where it would not fit beside the buttons. */}
        <span className="max-[379px]:sr-only"> selected</span>
      </output>
      <button
        type="button"
        // Not `disabled`, which would take the focus from it.
        aria-disabled={idle}
        onClick={() => props.onSet("kept")}
        aria-keyshortcuts="s"
        className={`${DEED} border border-line hover:bg-hover`}
      >
        <Bookmark aria-hidden="true" size={17} strokeWidth={2} />
        Keep
      </button>
      <button
        type="button"
        aria-disabled={idle}
        onClick={() => props.onSet("done")}
        aria-keyshortcuts="e"
        className={`${DEED} min-[380px]:min-w-28 bg-text text-on hover:opacity-90 md:min-w-0`}
      >
        <Check aria-hidden="true" size={17} strokeWidth={2} />
        Done
      </button>
    </section>
  );
}
