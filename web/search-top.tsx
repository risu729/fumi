import { SEARCH_LIMITS } from "../src/search/search-limits.ts";
import { useLocation } from "@tanstack/react-router";
import SearchIcon from "lucide-react/icons/search";
import SlidersHorizontal from "lucide-react/icons/sliders-horizontal";
import User from "lucide-react/icons/user";
import X from "lucide-react/icons/x";
import { type ComponentType, type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  Conditions,
  ConditionsButton,
  conditionsFor,
  InForce,
  type Narrowing,
} from "./filters.tsx";
import { type PersonField, useCorrespondents } from "./people.ts";
import { listReads, readQuery, withTyped, writeQuery } from "./search-query.ts";
import { takeSearch, useShortcuts } from "./shortcuts.ts";
import { suggestionsFor } from "./suggestions.ts";
import { listScroll } from "./wide.ts";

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
  /** The time the list was read at; null while it is not known. */
  now: number | null;
  onSearch: (q: string, kind: Narrowing["kind"]) => void;
}) {
  const { q, kind } = props;
  const { filters, rest } = readQuery(q);
  const narrowing: Narrowing = { rest, filters, kind };
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // `at` is when it was opened. `pinned`: the list was scrolled down then, so the
  // conditions stay under the box instead of standing at the top of the list, out of
  // sight. `lines`: they are wanted whatever is typed.
  const [open, setOpen] = useState<{ at: number; pinned: boolean; lines: boolean } | null>(null);
  const show = (lines = false) =>
    setOpen((current) => ({
      at: current?.at ?? Date.now(),
      pinned: listScroll() > 0,
      lines,
    }));
  // Asked first, whatever has the focus: beside an open mail the box is there too.
  useShortcuts("row", { "/": () => input.current?.focus() });
  useEffect(() => {
    if (takeSearch()) input.current?.focus();
  }, []);
  const [typed, setTyped] = useState(rest);
  /** The box takes a person for this field, not words: what it said and what that asks for
   * are kept meanwhile. */
  const [person, setPerson] = useState<{
    field: PersonField;
    words: string;
    beside: Narrowing;
  } | null>(null);
  /** The suggestion the keys marked; null before they do. */
  const [marked, setMarked] = useState<number | null>(null);
  const settle = (words: string) => {
    setTyped(words);
    setPerson(null);
    setMarked(null);
  };
  // Another query starts the box again: an operator typed in it is a condition now.
  const query = JSON.stringify([q, kind]);
  const [shown, setShown] = useState(query);
  if (shown !== query) {
    setShown(query);
    settle(rest);
    // Its rows start at the top.
    if (open?.pinned) setOpen({ ...open, pinned: false });
  }
  // A mail opened from the rows leaves the conditions and what was not searched behind.
  const path = useLocation({ select: (location) => location.pathname });
  const [stood, setStood] = useState(path);
  if (stood !== path) {
    setStood(path);
    if (path !== "/mail") {
      settle(rest);
      setOpen(null);
    }
  }

  const apply = (next: Narrowing) => {
    const written = writeQuery(next.rest, next.filters);
    // SMS are found by state and handling alone: anything else is a search of mail.
    const only = next.kind === "sms" && !listReads(written) ? null : next.kind;
    // The choice already in force: nothing to read again.
    if (written !== q || only !== kind) props.onSearch(written, only);
  };
  /** Where the keyboard goes on when what it was on goes away; a phone's stays shut. */
  const stay = () => button.current?.focus({ preventScroll: true });
  const close = () => {
    settle(rest);
    setOpen(null);
    stay();
  };
  /** What a suggestion gives: the box is done with, so its rows have the whole screen. */
  const found = (next: Narrowing) => {
    settle(next.rest);
    setOpen(null);
    // A phone's keyboard goes.
    input.current?.blur();
    apply(next);
  };
  // Any white space is one space, also the full-width one of a Japanese keyboard.
  const words = typed.trim().replaceAll(/\s+/g, " ");
  // What the box says is what is searched: words deleted from it are gone, whatever is
  // chosen next.
  const isPlain = readQuery(words).rest === words && !/(^|\s)-?[a-z\d]+:\S/.test(words);
  const isShort =
    isPlain && words !== "" && words !== rest && words.length < SEARCH_LIMITS.phraseLeast;
  const asTyped: Narrowing =
    person?.beside ??
    (isShort
      ? { ...narrowing, rest: "", filters: { ...filters, subject: words } }
      : { ...readQuery(withTyped(words, filters)), kind });

  // Words not searched yet, or a person to name: suggestions take the place of the lines.
  const drafting =
    open !== null && (person !== null || (!open.lines && words !== "" && words !== rest));
  // Words added to the ones searched are the new ones' suggestions beside the old ones.
  const kept = !person && rest !== "" && words.startsWith(`${rest} `) ? rest : "";
  const draft = words.slice(kept.length).trim();
  const field = person?.field ?? "from";
  const people = useCorrespondents(open ? field : null);
  const suggestions: Suggestion[] = [];
  if (drafting) {
    const beside: Narrowing = person?.beside ?? { ...narrowing, rest: kept };
    const byPerson = (value: string) => ({
      ...beside,
      filters: { ...beside.filters, [field]: value },
    });
    const some = suggestionsFor(people ?? [], draft).map((row) => ({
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
    if (person) {
      if (words !== "")
        suggestions.push({
          key: "contains",
          icon: SearchIcon,
          text: <Contains what={NAMES[field]} words={words} />,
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
        text: <Contains what="Subject" words={draft} />,
        next: { ...beside, filters: { ...filters, subject: draft } },
      };
      if (!isPlain) suggestions.push(inMail);
      else {
        suggestions.push(
          ...(isShort ? [inSubject] : [inMail, inSubject]),
          ...conditionsFor(beside, draft, open!.at).map(({ label, next }) => ({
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
  // Enter takes the first, unless nothing is typed for a person: that takes the field off.
  const active = marked ?? (person && words === "" ? -1 : 0);
  const move = (by: 1 | -1) => {
    const last = suggestions.length - 1;
    const next = by === 1 ? (active >= last ? 0 : active + 1) : active <= 0 ? last : active - 1;
    setMarked(next);
    document.getElementById(`${id}-${next}`)?.scrollIntoView({ block: "nearest" });
  };
  const name = person ? NAMES[field] : "Search mail";
  return (
    // No box of its own, which would end the sticky header where it ends.
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- Escape, from whatever has the focus in it.
    <search
      className="contents"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        close();
      }}
    >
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
            else if (person) found({ ...asTyped, filters: { ...asTyped.filters, [field]: null } });
            else found(asTyped);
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
              {name}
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
            maxLength={SEARCH_LIMITS.queryCharacters}
            onFocus={() => show()}
            onClick={() => show()}
            onChange={(event) => {
              show();
              setTyped(event.target.value);
              setMarked(null);
            }}
            onKeyDown={(event) => {
              // Keys that pick a word of an input method (Japanese) are its own.
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Backspace" && person && typed === "") {
                event.preventDefault();
                settle(person.words);
              } else if (
                suggestions.length > 0 &&
                (event.key === "ArrowDown" || event.key === "ArrowUp")
              ) {
                event.preventDefault();
                move(event.key === "ArrowDown" ? 1 : -1);
              }
            }}
            className="h-11 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted [&::-webkit-search-cancel-button]:hidden"
          />
          {typed !== "" || person ? (
            <button
              type="button"
              aria-label={person ? "Back to words" : "Clear the words"}
              title={person ? "Back to words" : "Clear the words"}
              // The keyboard stays as it is, shown or not.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (person) settle(person.words);
                else {
                  settle("");
                  apply({ ...narrowing, rest: "" });
                }
                if (document.activeElement !== input.current) stay();
              }}
              className="-mr-2 flex h-11 w-9 shrink-0 items-center justify-center rounded-xl text-muted hover:text-text"
            >
              <X aria-hidden="true" size={17} strokeWidth={2} />
            </button>
          ) : null}
          <ConditionsButton
            open={open !== null}
            panel={`${id}-panel`}
            ref={button}
            onClick={() => {
              // What is typed stays while conditions are added to it; and lines that
              // scrolled away with the rows come back.
              const seen =
                panel.current!.getBoundingClientRect().bottom >
                button.current!.getBoundingClientRect().bottom;
              if (open && seen && !drafting) close();
              else {
                if (person) settle(person.words);
                show(true);
              }
            }}
          />
        </form>
      </header>
      <div
        ref={panel}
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
              narrowing={asTyped}
              now={open.at}
              onChange={(next) => {
                // An operator typed is one of the conditions now, also when the choice
                // takes it off again.
                settle(next.rest);
                apply(next);
              }}
              onGone={stay}
              onPerson={(chosen) => {
                settle(asTyped.filters[chosen] ?? "");
                setPerson({ field: chosen, words, beside: asTyped });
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
        <InForce
          narrowing={narrowing}
          now={props.now}
          onChange={(next) => {
            apply(next);
            stay();
          }}
          onOpen={() => {
            show(true);
            stay();
          }}
        />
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
