import { type ReactNode, type Ref, useId, useState } from "react";
import { mailAddress } from "../src/shared/mail-address.ts";
import type { Correspondent } from "./suggestions.ts";
import { suggestionsFor } from "./suggestions.ts";
import { lastTyped, withLast } from "./typed-addresses.ts";

/** A line of the screen for writing: its name, what is typed, and a button at its end. */
export function Field(props: {
  id: string;
  name: string;
  /** Why what it holds cannot be sent. */
  problem?: string | null;
  end?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="relative border-b border-line px-4 focus-within:border-text">
      <div className="flex min-h-12 items-start gap-3 lg:min-h-11">
        <label
          htmlFor={props.id}
          className="w-14 shrink-0 text-sm leading-12 text-faint lg:leading-11"
        >
          {props.name}
        </label>
        {props.children}
        {props.end}
      </div>
      {props.problem ? (
        <p id={`${props.id}-problem`} className="-mt-1 pb-2 pl-17 text-[13px] text-warn">
          {props.problem}
        </p>
      ) : null}
    </div>
  );
}

export const FIELD_TEXT =
  "min-w-0 flex-1 resize-none bg-transparent text-base outline-none placeholder:text-faint lg:text-[15px]";

/**
 * Addresses, separated by commas, with the people whom mail named suggested for the one that
 * is typed. `single` takes one address alone, and offers all of its people at once.
 */
export function AddressField(props: {
  name: string;
  value: string;
  onChange: (value: string) => void;
  people: Correspondent[];
  onFocus?: () => void;
  single?: boolean;
  problem?: string | null;
  end?: ReactNode;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const { value, people, single = false } = props;
  const id = useId();
  const [open, setOpen] = useState(false);
  /** The one an arrow key went to; null leaves it to what is typed. */
  const [marked, setMarked] = useState<number | null>(null);
  const typed = single ? value.trim() : lastTyped(value);
  // One address: the others to choose from, until something else is typed.
  const listed = single && people.some((one) => one.address === typed);
  const found = !open
    ? []
    : single
      ? listed
        ? people.filter((one) => one.address !== typed)
        : suggestionsFor(people, typed)
      : typed === ""
        ? []
        : suggestionsFor(people, typed);
  // A whole address is meant as it is: another one that holds its letters is only taken when
  // it is chosen.
  const whole = mailAddress(typed) !== null;
  const active = Math.min(marked ?? (whole ? -1 : 0), found.length - 1);
  const pick = (address: string) => {
    props.onChange(single ? address : withLast(value, address));
    setMarked(null);
    if (single) setOpen(false);
  };
  return (
    <Field
      id={id}
      name={props.name}
      problem={props.problem ?? null}
      {...(props.end === undefined ? {} : { end: props.end })}
    >
      <textarea
        ref={props.ref}
        id={id}
        rows={1}
        value={value}
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- An <input> does not wrap.
        role="combobox"
        aria-expanded={found.length > 0}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={found[active] ? `${id}-${active}` : undefined}
        aria-invalid={props.problem ? true : undefined}
        aria-describedby={props.problem ? `${id}-problem` : undefined}
        placeholder={single ? "Address" : "Name or address"}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onFocus={() => {
          setOpen(true);
          props.onFocus?.();
        }}
        onBlur={() => setOpen(false)}
        onChange={(event) => {
          setOpen(true);
          setMarked(null);
          props.onChange(event.target.value.replaceAll("\n", single ? "" : ", "));
        }}
        onKeyDown={(event) => {
          // Keys that pick a word of an input method (Japanese) are its own.
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
            // The field is one line that wraps: it takes the suggestion, not a new line.
            event.preventDefault();
            if (found[active]) pick(found[active].address);
            else if (whole && !single) pick(typed);
          } else if (event.key === "Tab" && !event.shiftKey && found[active] && typed !== "") {
            event.preventDefault();
            pick(found[active].address);
          } else if (event.key === "Escape" && found.length > 0) {
            // It closes the list, not the screen.
            event.stopPropagation();
            setOpen(false);
          } else if (found.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            const by = event.key === "ArrowDown" ? 1 : -1;
            setMarked(
              active < 0 && by < 0 ? found.length - 1 : (active + by + found.length) % found.length,
            );
          }
        }}
        className={`${FIELD_TEXT} field-sizing-content py-3 leading-6 lg:py-[11px] lg:leading-[22px]`}
      />
      {/* Its own list rather than a <datalist>, which knows one address alone. */}
      <div
        id={`${id}-list`}
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- See above.
        role="listbox"
        aria-label={`Suggestions for ${props.name}`}
        hidden={found.length === 0}
        className="absolute inset-x-2 top-full z-[3] max-h-72 overflow-y-auto rounded-xl border border-line bg-surface py-1 shadow-lg lg:left-14"
      >
        {found.map((one, index) => (
          // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- The field takes the keys for the list.
          <div
            key={one.address}
            id={`${id}-${index}`}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- See above.
            role="option"
            tabIndex={-1}
            aria-selected={index === active}
            // The field keeps the focus, and a phone its keyboard.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => pick(one.address)}
            className={`flex min-h-12 cursor-pointer flex-col justify-center px-4 py-1 hover:bg-hover lg:min-h-11 ${index === active ? "bg-hover" : ""}`}
          >
            {one.name ? (
              <span className="truncate text-[15px] leading-5 font-semibold">{one.name}</span>
            ) : null}
            <span
              className={`truncate ${one.name ? "text-[13px] leading-[18px] text-muted" : "text-[15px]"}`}
            >
              {one.address}
            </span>
          </div>
        ))}
      </div>
    </Field>
  );
}
