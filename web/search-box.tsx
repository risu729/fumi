import SearchIcon from "lucide-react/icons/search";
import { type ReactNode, useState } from "react";

/**
 * The search box at the top of the screen (design E, owner 2026-12-11 16:25 UTC). A form
 * that works before the page's script runs; the script then moves within the app.
 * `children` go at its end, such as the button that opens the filters, and `hint` under
 * it while it is empty and has the focus.
 */
export function SearchBox(props: {
  /** What the box shows as typed: a new value starts the box again. */
  value: string;
  /** Whether the box takes the focus as the page opens. */
  focus?: boolean;
  onSearch: (text: string) => void;
  children?: ReactNode;
  hint?: ReactNode;
}) {
  const [focused, setFocused] = useState(false);
  const [typed, setTyped] = useState(props.value);
  // A new value starts the box again, and what it holds with it.
  const [given, setGiven] = useState(props.value);
  if (given !== props.value) {
    setGiven(props.value);
    setTyped(props.value);
  }
  return (
    <search className="relative min-w-0 flex-1">
      <form
        action="/mail"
        method="get"
        className="flex min-h-11 items-center gap-2 rounded-xl border border-transparent bg-hover px-3.5 focus-within:border-text"
        onSubmit={(event) => {
          event.preventDefault();
          const value = new FormData(event.currentTarget).get("q");
          props.onSearch(typeof value === "string" ? value.trim() : "");
        }}
      >
        <SearchIcon
          aria-hidden="true"
          size={17}
          strokeWidth={1.8}
          className="shrink-0 text-muted"
        />
        <input
          key={props.value}
          type="search"
          name="q"
          defaultValue={props.value}
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- Only the search screen with nothing searched yet, which is only the box.
          autoFocus={props.focus}
          aria-label="Search mail"
          placeholder="Search mail"
          enterKeyHint="search"
          maxLength={1000}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onInput={(event) => setTyped(event.currentTarget.value)}
          className="min-w-0 flex-1 bg-transparent py-2.5 text-base outline-none placeholder:text-muted"
        />
        {props.children}
      </form>
      {props.hint && focused && typed.trim() === "" ? (
        <div className="absolute inset-x-0 top-full z-[3] mt-1 space-y-2 rounded-xl border border-line bg-surface px-4 py-3 text-sm text-muted shadow-lg">
          {props.hint}
        </div>
      ) : null}
    </search>
  );
}
