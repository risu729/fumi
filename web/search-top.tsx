import { useLocation } from "@tanstack/react-router";
import SearchIcon from "lucide-react/icons/search";
import SlidersHorizontal from "lucide-react/icons/sliders-horizontal";
import User from "lucide-react/icons/user";
import X from "lucide-react/icons/x";
import { type ComponentType, type ReactNode, useId, useRef, useState } from "react";
import {
  Conditions,
  ConditionsButton,
  conditionsFor,
  InForce,
  type Narrowing,
} from "./filters.tsx";
import { type PersonField, useCorrespondents } from "./people.ts";
import { listReads, readQuery, withTyped, writeQuery } from "./search-query.ts";
import { suggestionsFor } from "./suggestions.ts";
import { listScroll } from "./wide.ts";

/** The fewest characters a search of mail text takes (docs/content-search.md). */
const FEWEST = 3;
/** People suggested beside the other suggestions, and in a field that takes people alone. */
const SOME_PEOPLE = 4;

const NAMES = { from: "From", to: "To" } as const;

/** What the text in the box can become, one line each. */
interface Suggestion {
  key: string;
  icon: ComponentType<{ "aria-hidden": "true"; size: number; strokeWidth: number }>;
  text: ReactNode;
  below?: string;
  /** What the list is narrowed to by it. */
  next: Narrowing;
}

/**
 * The top of All mail: the search box, and what narrows the list (docs/web-client.md,
 * "Conditions"). At rest only the conditions in force stand under the box. The box, or
 * the button at its end, opens every condition over the rows, which follow each choice;
 * what is typed is turned into suggestions: words in mail, a sender, a subject, a
 * condition of that name.
 */
export function SearchTop(props: {
  q: string;
  kind: Narrowing["kind"];
  /** When the list was read; null while it is not known. */
  now: number | null;
  onSearch: (q: string, kind: Narrowing["kind"]) => void;
}) {
  const { q, kind } = props;
  const { filters, rest } = readQuery(q);
  const narrowing: Narrowing = { rest, filters, kind };
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  // `at` is when it was opened, and `pinned` that the list was scrolled down then: the
  // conditions stay under the box instead of standing at the top of the list, out of sight.
  const [open, setOpen] = useState<{ at: number; pinned: boolean } | null>(null);
  const show = (event: { timeStamp: number }) => {
    // The event's own time, as the page's clock has it.
    const at = Math.round(performance.timeOrigin + event.timeStamp);
    setOpen((current) => current ?? { at, pinned: listScroll() > 0 });
  };
  const [typed, setTyped] = useState(rest);
  /** The box takes a person for this field, not words. */
  const [person, setPerson] = useState<PersonField | null>(null);
  const [active, setActive] = useState(0);
  const settle = (words: string) => {
    setTyped(words);
    setPerson(null);
    setActive(0);
  };
  // Another query starts the box again: an operator typed in it is a condition now.
  const [shown, setShown] = useState(q);
  if (shown !== q) {
    setShown(q);
    settle(rest);
    // Its rows start at the top.
    if (open?.pinned) setOpen({ ...open, pinned: false });
  }
  // A mail opened from the rows leaves the conditions behind.
  const path = useLocation({ select: (location) => location.pathname });
  const [stood, setStood] = useState(path);
  if (stood !== path) {
    setStood(path);
    if (path !== "/mail") setOpen(null);
  }

  const apply = (next: Narrowing) => {
    const query = writeQuery(next.rest, next.filters);
    // The choice already in force: nothing to read again.
    if (query !== q || next.kind !== kind) props.onSearch(query, next.kind);
  };
  const close = () => {
    settle(rest);
    setOpen(null);
    input.current?.blur();
  };
  /** What a suggestion gives: the box is done with, so its rows have the whole screen. */
  const found = (next: Narrowing) => {
    settle(next.rest);
    setOpen(null);
    // A phone's keyboard goes.
    input.current?.blur();
    // SMS are found by state and handling alone: anything else is a search of mail.
    const query = writeQuery(next.rest, next.filters);
    apply({ ...next, kind: next.kind === "sms" && !listReads(query) ? null : next.kind });
  };
  const words = typed.trim();
  const asTyped: Narrowing = { ...readQuery(withTyped(words, filters)), kind };

  // Words not searched yet, or a person to name: suggestions take the place of the lines.
  const drafting = open !== null && (person !== null || (words !== "" && words !== rest));
  const people = useCorrespondents(open ? (person ?? "from") : null);
  const suggestions: Suggestion[] = [];
  if (drafting) {
    const field = person ?? "from";
    const byPerson = (value: string) => ({
      ...narrowing,
      filters: { ...filters, [field]: value },
    });
    const some = suggestionsFor(people ?? [], typed).map((row) => ({
      key: row.address,
      icon: User,
      text: (
        <>
          {person ? null : <span className="font-normal text-muted">From </span>}
          {row.name ?? row.address}
        </>
      ),
      ...(row.name ? { below: row.address } : {}),
      // The words typed were the person's name, not words to search for as well.
      next: byPerson(row.address),
    }));
    const { rest: plain } = readQuery(typed);
    const isPlain = plain === words && !/(^|\s)-?[a-z\d]+:\S/.test(words);
    if (person) {
      if (words !== "")
        suggestions.push({
          key: "contains",
          icon: SearchIcon,
          text: <Contains what={NAMES[person]} words={words} />,
          next: byPerson(words),
        });
      suggestions.push(...some);
    } else {
      const inMail: Suggestion = {
        key: "words",
        icon: SearchIcon,
        text: isPlain ? <Contains what="Text" words={words} /> : words,
        next: asTyped,
      };
      const inSubject: Suggestion = {
        key: "subject",
        icon: SearchIcon,
        text: <Contains what="Subject" words={words} />,
        next: { ...narrowing, filters: { ...filters, subject: words } },
      };
      if (!isPlain) suggestions.push(inMail);
      else {
        suggestions.push(
          ...(words.length < FEWEST ? [inSubject] : [inMail, inSubject]),
          ...conditionsFor(narrowing, words, open!.at).map(({ label, next }) => ({
            key: label,
            icon: SlidersHorizontal,
            text: label,
            next,
          })),
          ...some.slice(0, SOME_PEOPLE),
        );
      }
    }
  }
  const move = (to: number) => {
    const last = suggestions.length - 1;
    const next = to < 0 ? last : to > last ? 0 : to;
    setActive(next);
    document.getElementById(`${id}-${next}`)?.scrollIntoView({ block: "nearest" });
  };
  const name = person ? NAMES[person] : "Search mail";
  return (
    <search>
      <header className="sticky top-0 z-[2] bg-surface px-4 pt-1.5 pb-1">
        <h1 className="sr-only">All mail</h1>
        <form
          action="/mail"
          method="get"
          className="flex min-h-11 items-center gap-2 rounded-xl border border-transparent bg-hover pl-3.5 focus-within:border-text"
          onSubmit={(event) => {
            event.preventDefault();
            const picked = drafting ? suggestions[active] : undefined;
            if (picked) found(picked.next);
            else if (!person) found(asTyped);
          }}
        >
          <SearchIcon
            aria-hidden="true"
            size={17}
            strokeWidth={1.8}
            className="shrink-0 text-muted"
          />
          {person ? (
            <span aria-hidden="true" className="shrink-0 text-base font-semibold">
              {NAMES[person]}
            </span>
          ) : null}
          <input
            ref={input}
            type="search"
            name="q"
            value={typed}
            role="combobox"
            aria-label={name}
            aria-expanded={suggestions.length > 0}
            aria-controls={`${id}-list`}
            aria-autocomplete="list"
            aria-activedescendant={suggestions[active] ? `${id}-${active}` : undefined}
            placeholder={person ? "Name or address" : "Search mail"}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="search"
            maxLength={1000}
            onFocus={show}
            onPointerDown={show}
            onChange={(event) => {
              show(event);
              setTyped(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              // Keys that pick a word of an input method (Japanese) are its own.
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape") {
                event.preventDefault();
                close();
              } else if (event.key === "Backspace" && person && typed === "") {
                event.preventDefault();
                settle(rest);
              } else if (
                suggestions.length > 0 &&
                (event.key === "ArrowDown" || event.key === "ArrowUp")
              ) {
                event.preventDefault();
                move(active + (event.key === "ArrowDown" ? 1 : -1));
              }
            }}
            className="h-11 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted [&::-webkit-search-cancel-button]:hidden"
          />
          {typed !== "" || person ? (
            <button
              type="button"
              aria-label={person ? "Back to words" : "Clear the words"}
              title={person ? "Back to words" : "Clear the words"}
              onClick={() => {
                if (person) settle(rest);
                else {
                  settle("");
                  apply({ rest: "", filters, kind });
                }
              }}
              className="-mr-2 flex h-11 w-9 shrink-0 items-center justify-center rounded-xl text-muted hover:text-text"
            >
              <X aria-hidden="true" size={17} strokeWidth={2} />
            </button>
          ) : null}
          <ConditionsButton
            open={open !== null}
            panel={`${id}-panel`}
            onClick={(event) => (open ? close() : show(event))}
          />
        </form>
      </header>
      <div
        id={`${id}-panel`}
        hidden={!open}
        className={
          open?.pinned || drafting
            ? "sticky top-[54px] z-[2] max-h-[calc(100dvh-7rem)] overflow-y-auto border-b border-line bg-surface shadow-lg"
            : "border-b border-line"
        }
      >
        {/* Its own list rather than a <datalist>, which shows neither names nor this order
            on every browser. The keys work on the box (aria-activedescendant). */}
        <div
          id={`${id}-list`}
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- See above.
          role="listbox"
          aria-label="Suggestions"
          hidden={suggestions.length === 0}
          className="pb-1.5"
        >
          {suggestions.map(({ key, icon: Icon, text, below, next }, index) => (
            // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- The box takes the keys for the list.
            <div
              key={key}
              id={`${id}-${index}`}
              // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- See above.
              role="option"
              tabIndex={-1}
              aria-selected={index === active}
              onClick={() => found(next)}
              className={`flex min-h-12 cursor-pointer items-center gap-3 px-4 py-1.5 hover:bg-hover lg:min-h-11 ${index === active ? "bg-hover" : ""}`}
            >
              <span className="shrink-0 text-muted">
                <Icon aria-hidden="true" size={17} strokeWidth={1.8} />
              </span>
              <span className="min-w-0">
                <span className="block truncate text-[15px] leading-5 font-semibold">{text}</span>
                {below ? (
                  <span className="block truncate text-[13px] leading-[18px] text-muted">
                    {below}
                  </span>
                ) : null}
              </span>
            </div>
          ))}
        </div>
        {open && !drafting ? (
          <>
            <Conditions
              narrowing={narrowing}
              now={open.at}
              onChange={apply}
              onPerson={(field) => {
                settle(filters[field] ?? "");
                setPerson(field);
                // In the tap itself, or a phone shows no keyboard.
                input.current?.focus();
                input.current?.select();
              }}
            />
            <Operators />
          </>
        ) : null}
      </div>
      {open ? null : (
        <InForce narrowing={narrowing} now={props.now} onChange={apply} onOpen={show} />
      )}
    </search>
  );
}

const Contains = (props: { what: string; words: string }) => (
  <>
    <span className="font-normal text-muted">{props.what} contains </span>
    {props.words}
  </>
);

/** What the box takes as text, the MCP search tools' own words, for who knows them. */
function Operators() {
  return (
    <details className="mx-4 border-t border-line py-2.5 text-[13px] text-muted">
      <summary className="w-fit cursor-pointer hover:text-text">Search operators</summary>
      <p className="pt-1.5">
        <code>from:</code>, <code>to:</code>, <code>subject:</code>, <code>after:2026-12-01</code>,{" "}
        <code>before:</code>, <code>has:attachment</code>, <code>in:inbox</code>,{" "}
        <code>in:sent</code>, <code>is:todo</code> (<code>new</code>, <code>kept</code>,{" "}
        <code>done</code>, <code>unmarked</code>), <code>outcome:notified</code> (or{" "}
        <code>-outcome:</code>), <code>is:spam</code>, <code>-is:spam</code>. Commas give
        alternatives: <code>is:new,done</code>. Words are looked for as one phrase, in bodies and
        text attachments.
      </p>
    </details>
  );
}
