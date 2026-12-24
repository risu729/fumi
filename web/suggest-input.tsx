import { useEffect, useId, useState } from "react";
import { getCorrespondents } from "./mail.ts";
import { type Correspondent, suggestionsFor } from "./suggestions.ts";

/** How long a read of the addresses serves the sheet before it is read again. */
const FRESH_MS = 5 * 60_000;

/** The addresses read so far in this window, by field, with when they were read. */
const read: Partial<Record<"from" | "to", { at: number; rows: Correspondent[] }>> = {};

/**
 * The addresses of `field` for the filter sheet's suggestions: read once the sheet opens,
 * then kept for a few minutes. Null until read, or when the read failed: the field then
 * works without suggestions.
 */
export function useCorrespondents(field: "from" | "to", open: boolean): Correspondent[] | null {
  // A read only renders again; the rows are those kept for the window, also when they
  // were read while the sheet was shut, or by the other sheet of the window.
  const [, setRead] = useState(0);
  useEffect(() => {
    if (!open) return;
    const kept = read[field];
    if (kept && Date.now() - kept.at < FRESH_MS) return;
    let current = true;
    const load = async () => {
      const answer = await getCorrespondents({ data: { field } });
      if (answer.status !== "ready") return;
      read[field] = { at: Date.now(), rows: answer.rows };
      if (current) setRead((count) => count + 1);
    };
    // A failed read leaves the field without suggestions.
    load().catch(() => {});
    return () => {
      current = false;
    };
  }, [field, open]);
  return read[field]?.rows ?? null;
}

/**
 * A text field of the filter sheet that suggests addresses while it is typed in, as the
 * owner asked on 2026-12-11 at 16:25 UTC ("from, to and the like must show
 * suggestions while typing"). A combobox: the list shows under the field while it has the
 * focus, arrow keys move in it, Enter or a tap puts the address in the field, and Escape
 * shuts the list alone.
 */
export function SuggestInput(props: {
  label: string;
  name: string;
  value: string;
  placeholder: string;
  className: string;
  suggestions: Correspondent[] | null;
  /** A single-field editor has no other fields to cover. Let its suggestions size it. */
  inline?: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const [focused, setFocused] = useState(false);
  const [shut, setShut] = useState(false);
  const [active, setActive] = useState(-1);
  const shown =
    props.suggestions && focused && !shut ? suggestionsFor(props.suggestions, props.value) : [];
  const pick = (row: Correspondent) => {
    props.onChange(row.address);
    setShut(true);
    setActive(-1);
  };
  return (
    <div className="relative flex flex-col gap-2.5">
      <label htmlFor={`${id}-field`} className="text-[13px] font-semibold text-muted">
        {props.label}
      </label>
      <input
        id={`${id}-field`}
        name={props.name}
        value={props.value}
        role="combobox"
        aria-expanded={shown.length > 0}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 && active < shown.length ? `${id}-${active}` : undefined}
        onChange={(event) => {
          props.onChange(event.target.value);
          setShut(false);
          setActive(-1);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setShut(false);
          setActive(-1);
        }}
        onKeyDown={(event) => {
          // Keys that pick a word of an input method (Japanese) are its own.
          if (!shown.length || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const last = shown.length - 1;
            setActive((current) =>
              event.key === "ArrowDown"
                ? current >= last
                  ? 0
                  : current + 1
                : current <= 0
                  ? last
                  : current - 1,
            );
          } else if (event.key === "Enter" && active >= 0 && shown[active]) {
            // The address goes in the field; the form is not sent yet.
            event.preventDefault();
            pick(shown[active]);
          } else if (event.key === "Escape") {
            // The list shuts, and the sheet stays.
            event.preventDefault();
            event.stopPropagation();
            setShut(true);
            setActive(-1);
          }
        }}
        placeholder={props.placeholder}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        enterKeyHint="search"
        className={props.className}
      />
      {/* A list of its own rather than a <datalist>, which shows neither names nor this
          order on every browser. The keys work on the field (aria-activedescendant). */}
      <div
        id={`${id}-list`}
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- See above.
        role="listbox"
        aria-label={`${props.label} suggestions`}
        hidden={shown.length === 0}
        // Over what follows, so that the sheet does not move when the list shuts.
        className={`${props.inline ? "" : "absolute inset-x-0 top-full z-10 mt-1"} overflow-hidden rounded-lg border border-line bg-surface shadow-lg`}
      >
        {shown.map((row, index) => (
          // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- The field takes the keys for the list.
          <div
            key={row.address}
            id={`${id}-${index}`}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- See above.
            role="option"
            tabIndex={-1}
            aria-selected={index === active}
            // The field keeps the focus, so the list stays until the address is in.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => pick(row)}
            className={`flex min-h-11 cursor-pointer flex-col justify-center border-b border-line px-3 py-1.5 last:border-b-0 ${index === active ? "bg-hover" : "hover:bg-hover"}`}
          >
            {row.name ? (
              <>
                <span className="truncate text-[15px]">{row.name}</span>
                <span className="truncate text-[13px] text-muted">{row.address}</span>
              </>
            ) : (
              <span className="truncate text-[15px]">{row.address}</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
