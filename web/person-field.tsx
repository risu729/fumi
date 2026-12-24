import { useEffect, useId, useState } from "react";
import { getCorrespondents } from "./mail.ts";
import { type Correspondent, suggestionsFor } from "./suggestions.ts";

/** How long a read of the addresses serves the field before it is read again. */
const FRESH_MS = 5 * 60_000;

/** The addresses read so far in this window, by field, with when they were read. */
const read: Partial<Record<"from" | "to", { at: number; rows: Correspondent[] }>> = {};

/**
 * The addresses of `field` to suggest: read once its field opens, then kept for a few
 * minutes. Null until read, or when the read failed: the field then
 * works without suggestions.
 */
function useCorrespondents(field: "from" | "to"): Correspondent[] | null {
  // A read only renders again; the rows are those kept for the window, also when they
  // were read while the field was shut.
  const [, setRead] = useState(0);
  useEffect(() => {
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
  }, [field]);
  return read[field]?.rows ?? null;
}

/**
 * The From or To of the filters: who mail named most, narrowed as a name or address is
 * typed (owner, 2026-12-11 16:25 UTC: "from, to and the like must show suggestions while
 * typing"). A tap on one applies it; Enter applies what is typed as it is, as part of a
 * name finds mail too. A combobox: the arrow keys move in the list from the field.
 */
export function PersonField(props: {
  field: "from" | "to";
  label: string;
  /** The value in force. */
  value: string;
  onPick: (value: string) => void;
}) {
  const id = useId();
  const [typed, setTyped] = useState(props.value);
  const [active, setActive] = useState(-1);
  const people = useCorrespondents(props.field);
  const shown = people ? suggestionsFor(people, typed) : [];
  const words = typed.trim();
  const move = (to: number) => {
    setActive(to);
    document.getElementById(`${id}-${to}`)?.scrollIntoView({ block: "nearest" });
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        props.onPick(shown[active]?.address ?? words);
      }}
    >
      <div className="px-5 pt-1 pb-1.5 lg:px-3">
        <input
          name={props.field}
          value={typed}
          role="combobox"
          aria-label={props.label}
          aria-expanded={shown.length > 0}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={shown[active] ? `${id}-${active}` : undefined}
          onChange={(event) => {
            setTyped(event.target.value);
            setActive(-1);
          }}
          onFocus={(event) => event.target.select()}
          onKeyDown={(event) => {
            // Keys that pick a word of an input method (Japanese) are its own.
            if (!shown.length || event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            const last = shown.length - 1;
            move(
              event.key === "ArrowDown"
                ? active >= last
                  ? 0
                  : active + 1
                : active <= 0
                  ? last
                  : active - 1,
            );
          }}
          placeholder="Name or address"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="search"
          className="h-12 w-full rounded-xl border border-transparent bg-hover px-3.5 text-base text-text outline-none placeholder:text-muted focus:border-text lg:h-11 lg:text-[15px]"
        />
      </div>
      {/* Its own list rather than a <datalist>, which shows neither names nor this order on
          every browser. The keys work on the field (aria-activedescendant). */}
      <div
        id={`${id}-list`}
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- See above.
        role="listbox"
        aria-label={`${props.label} suggestions`}
        hidden={shown.length === 0}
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
            onClick={() => props.onPick(row.address)}
            className={`flex min-h-14 cursor-pointer flex-col justify-center px-5 py-1.5 hover:bg-hover lg:min-h-12 lg:px-3.5 ${index === active ? "bg-hover" : ""}`}
          >
            <span className="truncate text-[15px] leading-5 font-medium">
              {row.name ?? row.address}
            </span>
            {row.name ? (
              <span className="truncate text-[13px] leading-[18px] text-muted">{row.address}</span>
            ) : null}
          </div>
        ))}
      </div>
      {words === "" ? null : (
        <button
          type="button"
          onClick={() => props.onPick(words)}
          className="flex min-h-14 w-full items-center px-5 text-left text-[15px] hover:bg-hover lg:min-h-12 lg:px-3.5"
        >
          <span className="truncate">
            {props.label} contains <span className="font-semibold">{words}</span>
          </span>
        </button>
      )}
    </form>
  );
}
