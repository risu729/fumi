import SlidersHorizontal from "lucide-react/icons/sliders-horizontal";
import X from "lucide-react/icons/x";
import { type ReactNode, type Ref, useState } from "react";
import {
  NOT_NOTIFIED,
  type SearchOutcome,
  type SearchState,
  TODO,
} from "../src/shared/search-values.ts";
import {
  daysBefore,
  type Filters,
  NO_FILTERS,
  sameChoices,
  smsFilters,
  smsQueryRest,
} from "./search-query.ts";

/** Mail or SMS alone (`?type=`), or null for both. */
export type Kind = "mail" | "sms";

/** All that narrows the list: the query's words and operators, and the kind beside it. */
export interface Narrowing {
  /** The words, and the operators no condition shows. */
  rest: string;
  filters: Filters;
  kind: Kind | null;
}
/** A condition of a few to choose from: its words, and what they mean where they do not
 * say it. */
interface Choice<Value> {
  label: string;
  title?: string;
  value: Value;
}
type Handling = Pick<Filters, "outcome" | "spam">;

const STATES: Choice<readonly SearchState[]>[] = [
  { label: "To do", title: "New and kept", value: TODO },
  { label: "Kept", title: "Something is still owed", value: ["kept"] },
  { label: "Done", value: ["done"] },
];
const HANDLINGS: Choice<Handling>[] = [
  {
    label: "Notified",
    title: "fumi asked the bot to look at it",
    value: { outcome: ["notified"], spam: null },
  },
  {
    label: "Not notified",
    title: "Everything else, plugins included",
    value: { outcome: NOT_NOTIFIED, spam: null },
  },
  {
    label: "By a plugin",
    title: "Handled by a plugin, such as Kogane or Pateat",
    value: { outcome: ["owner"], spam: null },
  },
  {
    label: "Undecided or failed",
    title: "fumi could not finish",
    value: { outcome: ["unknown", "failed"], spam: null },
  },
  { label: "Spam", value: { outcome: null, spam: true } },
];
const KINDS: Choice<Kind>[] = [
  { label: "Mail", value: "mail" },
  { label: "SMS", value: "sms" },
];
const RANGES: Choice<number>[] = [
  { label: "Last 7 days", value: 7 },
  { label: "Last 30 days", value: 30 },
];

// What a typed operator selects that no choice does, such as `is:unmarked`.
const STATE_WORDS: Record<SearchState, string> = {
  new: "New",
  kept: "Kept",
  done: "Done",
  unmarked: "Unmarked",
};
const OUTCOME_WORDS: Record<SearchOutcome, string> = {
  notified: "Notified",
  left: "Left",
  ignored: "Ignored",
  owner: "By a plugin",
  unknown: "Undecided",
  pending: "Pending",
  failed: "Failed",
  none: "No result",
};

const same = (one: readonly string[] | null, other: readonly string[] | null) =>
  one === null || other === null ? one === other : sameChoices(one, other);
const stateChoice = (filters: Filters) => STATES.find(({ value }) => same(filters.state, value));
const handlingChoice = (filters: Filters) =>
  HANDLINGS.find(
    ({ value }) => same(filters.outcome, value.outcome) && filters.spam === value.spam,
  );

function stateWords(filters: Filters): string | null {
  if (filters.state === null) return null;
  return stateChoice(filters)?.label ?? filters.state.map((state) => STATE_WORDS[state]).join(", ");
}
function handlingWords(filters: Filters): string | null {
  if (filters.outcome === null && filters.spam === null) return null;
  const choice = handlingChoice(filters);
  if (choice) return choice.label;
  const results = same(filters.outcome, NOT_NOTIFIED)
    ? ["Not notified"]
    : (filters.outcome?.map((result) => OUTCOME_WORDS[result]) ?? []);
  const spam = filters.spam === null ? [] : [filters.spam ? "Spam" : "Not spam"];
  return [...results, ...spam].join(", ");
}

/** `2026-12-04` as `Dec 4`, with the year unless it is known to be this one. */
function shortDate(day: string, now: number | null) {
  const date = new Date(day);
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
    ...(now !== null && date.getUTCFullYear() === new Date(now).getUTCFullYear()
      ? {}
      : { year: "numeric" }),
  });
}
/**
 * What a range of days is called. `now` is the time the page was read, when it knows
 * one: without it, a range of the last days is named by its first day.
 */
function dateWords(filters: Filters, now: number | null): string | null {
  const { after, before } = filters;
  if (after === null && before === null) return null;
  if (before === null) {
    if (now !== null && after === daysBefore(now, 7)) return "Last 7 days";
    if (now !== null && after === daysBefore(now, 30)) return "Last 30 days";
    return `Since ${shortDate(after!, now)}`;
  }
  if (after === null) return `Before ${shortDate(before, now)}`;
  return `${shortDate(after, now)} – ${shortDate(before, now)}`;
}

/** SMS have a state and a handling alone: with them, the rest of the query is dropped. */
const withKind = (one: Narrowing, kind: Kind | null): Narrowing =>
  kind === "sms"
    ? { rest: smsQueryRest(one.rest), filters: smsFilters(one.filters), kind }
    : { ...one, kind };
const withFilters = (one: Narrowing, some: Partial<Filters>): Narrowing => ({
  ...one,
  filters: { ...one.filters, ...some },
});

/** One condition in force, in words, and what is left without it. */
interface Condition {
  /** The field where the words alone do not name it. */
  field?: "From" | "To" | "Subject";
  words: string;
  without: Narrowing;
}
/** The conditions in force, in the order of the lines they are chosen from. */
function conditionsOf(one: Narrowing, now: number | null): Condition[] {
  const { filters, kind } = one;
  const found: Condition[] = [];
  const add = (words: string | null, some: Partial<Filters>, field?: Condition["field"]) => {
    if (words !== null)
      found.push({ words, without: withFilters(one, some), ...(field ? { field } : {}) });
  };
  add(filters.from, { from: null }, "From");
  add(filters.to, { to: null }, "To");
  add(filters.subject, { subject: null }, "Subject");
  add(dateWords(filters, now), { after: null, before: null });
  add(filters.attachment ? "With files" : null, { attachment: false });
  if (kind)
    found.push({
      words: KINDS.find(({ value }) => value === kind)!.label,
      without: withKind(one, null),
    });
  add(stateWords(filters), { state: null });
  add(handlingWords(filters), { outcome: null, spam: null });
  return found;
}

/** The pill is 36 px tall; `::after` makes a finger's target of 44 px. */
const TARGET = "relative after:absolute after:inset-x-0 after:-inset-y-1";

/**
 * What narrows the list now, over its rows: only the conditions in force, each in words
 * with a cross. Nothing is there while there are none.
 */
export function InForce(props: {
  narrowing: Narrowing;
  now: number | null;
  onChange: (next: Narrowing) => void;
  /** A tap on the words, to choose others. */
  onOpen: () => void;
}) {
  const { narrowing } = props;
  const conditions = conditionsOf(narrowing, props.now);
  if (conditions.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 px-4 pt-1 pb-2">
      <ul aria-label="Conditions" className="contents">
        {conditions.map(({ field, words, without }) => (
          <li
            key={field ?? words}
            className="flex h-9 max-w-full min-w-0 items-center rounded-full bg-hover text-sm"
          >
            <button
              type="button"
              onClick={props.onOpen}
              aria-label={`Change ${field ? `${field} ` : ""}${words}`}
              className={`flex h-full min-w-0 items-center gap-1.5 rounded-full pl-3.5 ${TARGET}`}
            >
              {field ? <span className="shrink-0 text-muted">{field}</span> : null}
              <span className="truncate font-semibold">{words}</span>
            </button>
            <button
              type="button"
              onClick={() => props.onChange(without)}
              aria-label={`Take off ${field ? `${field} ` : ""}${words}`}
              title="Take off"
              className={`flex h-full w-10 shrink-0 items-center justify-center rounded-full text-muted hover:text-text ${TARGET}`}
            >
              <X aria-hidden="true" size={15} strokeWidth={2.2} />
            </button>
          </li>
        ))}
      </ul>
      {conditions.length > 2 ? (
        <button
          type="button"
          onClick={() => props.onChange({ ...narrowing, filters: NO_FILTERS, kind: null })}
          className={`h-9 rounded-full px-2.5 text-sm text-muted hover:text-text ${TARGET}`}
        >
          Clear
        </button>
      ) : null}
    </div>
  );
}

/** The button at the end of the search box that shows the conditions, without a keyboard. */
export function ConditionsButton(props: {
  open: boolean;
  panel: string;
  ref: Ref<HTMLButtonElement>;
  onClick: () => void;
}) {
  return (
    <button
      ref={props.ref}
      type="button"
      onClick={props.onClick}
      aria-label="Conditions"
      title="Conditions"
      aria-expanded={props.open}
      aria-controls={props.panel}
      className="group flex size-11 shrink-0 items-center justify-center text-muted hover:text-text"
    >
      <span className="flex size-8 items-center justify-center rounded-lg group-aria-expanded:bg-text group-aria-expanded:text-on">
        <SlidersHorizontal aria-hidden="true" size={19} strokeWidth={1.8} />
      </span>
    </button>
  );
}

function Line({ name, children }: { name: string; children: ReactNode }) {
  return (
    <fieldset className="flex min-w-0 items-start border-t border-line py-1 first:border-t-0">
      <legend className="float-left w-18 shrink-0 text-[13px] leading-9 text-faint">{name}</legend>
      {/* The words of a line start where the line's own do. */}
      <div className="-ml-3 flex min-w-0 flex-1 flex-wrap gap-x-0.5 gap-y-2">{children}</div>
    </fieldset>
  );
}
/** One condition: a tap puts it in force at once, and another takes it off. */
function Toggle(props: {
  on: boolean;
  title?: string | undefined;
  /** What is shown below when it asks for more; null when the search box asks. */
  expanded?: boolean | null;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={props.title}
      onClick={props.onClick}
      {...(props.expanded === undefined
        ? { "aria-pressed": props.on }
        : props.expanded === null
          ? {}
          : { "aria-expanded": props.expanded })}
      className={`h-9 max-w-full rounded-full px-3 text-sm ${TARGET} ${
        props.on ? "bg-text font-semibold text-on" : "hover:bg-hover"
      }`}
    >
      {/* Cut here, as a cut button would cut its target too. */}
      <span className="block truncate">{props.children}</span>
    </button>
  );
}

/**
 * Every condition there is, with all its choices in view (ADR 0030): a line for each kind
 * of condition. A tap applies one at once and the lines stay, so that the next one adds
 * to it over the rows it already shows.
 */
export function Conditions(props: {
  narrowing: Narrowing;
  /** When they were opened: what "last days" count from. */
  now: number;
  onChange: (next: Narrowing) => void;
  /** From and To are typed in the search box. */
  onPerson: (field: "from" | "to") => void;
  /** What was tapped is gone, and the focus with it. */
  onGone: () => void;
}) {
  const { narrowing, now, onChange } = props;
  const { filters, kind } = narrowing;
  const set = (some: Partial<Filters>) => onChange(withFilters(narrowing, some));
  const range = RANGES.find(
    ({ value }) => filters.before === null && filters.after === daysBefore(now, value),
  );
  const dates = range ? null : dateWords(filters, now);
  const state = stateWords(filters);
  const handling = handlingWords(filters);
  const [picking, setPicking] = useState(false);
  return (
    <div className="px-4 pb-1">
      {kind === "sms" ? null : (
        <>
          <Line name="Who">
            {(["from", "to"] as const).map((field) => {
              const name = field === "from" ? "From" : "To";
              const value = filters[field];
              return (
                <Toggle
                  key={field}
                  on={value !== null}
                  expanded={null}
                  onClick={() => props.onPerson(field)}
                >
                  {value === null ? `${name}…` : `${name} ${value}`}
                </Toggle>
              );
            })}
          </Line>
          <Line name="When">
            {RANGES.map((choice) => (
              <Toggle
                key={choice.label}
                on={choice === range}
                onClick={() => {
                  setPicking(false);
                  set({
                    after: choice === range ? null : daysBefore(now, choice.value),
                    before: null,
                  });
                }}
              >
                {choice.label}
              </Toggle>
            ))}
            <Toggle
              on={dates !== null}
              expanded={picking}
              onClick={() => setPicking((shown) => !shown)}
            >
              {dates ?? "Dates…"}
            </Toggle>
          </Line>
          {picking ? (
            <Dates
              key={`${filters.after} ${filters.before}`}
              filters={filters}
              onPick={(days) => {
                setPicking(false);
                set(days);
                props.onGone();
              }}
            />
          ) : null}
        </>
      )}
      <Line name="What">
        {kind === "sms" ? null : (
          <Toggle on={filters.attachment} onClick={() => set({ attachment: !filters.attachment })}>
            With files
          </Toggle>
        )}
        {KINDS.map(({ label, value }) => (
          <Toggle
            key={label}
            on={kind === value}
            onClick={() => onChange(withKind(narrowing, kind === value ? null : value))}
          >
            {label}
          </Toggle>
        ))}
      </Line>
      <Line name="State">
        <Choices
          choices={STATES}
          words={state}
          onGone={props.onGone}
          onPick={(choice) => set({ state: choice?.value ?? null })}
        />
      </Line>
      <Line name="Handling">
        <Choices
          choices={HANDLINGS}
          words={handling}
          onGone={props.onGone}
          onPick={(choice) => set(choice?.value ?? { outcome: null, spam: null })}
        />
      </Line>
    </div>
  );
}

/** One of these at a time; what a typed operator selects and none of them does stands
 * after them, as `is:new,unmarked`. */
function Choices<Value>(props: {
  choices: Choice<Value>[];
  words: string | null;
  onPick: (choice: Choice<Value> | null) => void;
  onGone: () => void;
}) {
  const { choices, words, onPick } = props;
  return (
    <>
      {choices.map((choice) => (
        <Toggle
          key={choice.label}
          title={choice.title}
          on={choice.label === words}
          onClick={() => onPick(choice.label === words ? null : choice)}
        >
          {choice.label}
        </Toggle>
      ))}
      {words === null || choices.some(({ label }) => label === words) ? null : (
        <Toggle
          on
          onClick={() => {
            onPick(null);
            props.onGone();
          }}
        >
          {words}
        </Toggle>
      )}
    </>
  );
}

/** The conditions whose words are being typed in the search box. */
export function conditionsFor(one: Narrowing, typed: string, now: number) {
  const text = typed.trim().toLowerCase();
  if (text.length < 2) return [];
  const all: { label: string; title?: string; next: Narrowing }[] = [
    { label: "With files", title: "attachments", next: withFilters(one, { attachment: true }) },
    ...KINDS.map(({ label, value }) => ({ label, next: withKind(one, value) })),
    ...STATES.map(({ label, value }) => ({ label, next: withFilters(one, { state: value }) })),
    ...HANDLINGS.map(({ label, value }) => ({ label, next: withFilters(one, value) })),
    ...RANGES.map(({ label, value }) => ({
      label,
      next: withFilters(one, { after: daysBefore(now, value), before: null }),
    })),
  ];
  return all.filter(({ label, title }) =>
    [label, ...`${label} ${title ?? ""}`.split(" ")].some((word) =>
      word.toLowerCase().startsWith(text),
    ),
  );
}

const DATE_FIELD =
  "block h-11 w-full rounded-xl border border-transparent bg-hover px-3 text-base text-text outline-none focus:border-text";

/** Before any mail; it refuses a year typed with two digits. */
const FIRST_DAY = "1970-01-01";

/** From one day to another. */
function Dates(props: {
  filters: Filters;
  onPick: (days: Pick<Filters, "after" | "before">) => void;
}) {
  const { filters } = props;
  const [after, setAfter] = useState(filters.after ?? "");
  return (
    <form
      aria-label="Dates"
      className="flex flex-wrap items-end gap-x-2 gap-y-1.5 pb-3"
      onSubmit={(event) => {
        event.preventDefault();
        const typed = new FormData(event.currentTarget);
        const day = (name: string) => {
          const value = typed.get(name);
          return typeof value === "string" && value !== "" ? value : null;
        };
        props.onPick({ after: day("after"), before: day("before") });
      }}
    >
      <label className="min-w-32 flex-1 text-[13px] text-muted">
        On or after
        <input
          type="date"
          name="after"
          min={FIRST_DAY}
          value={after}
          onChange={(event) => setAfter(event.target.value)}
          className={DATE_FIELD}
        />
      </label>
      <label className="min-w-32 flex-1 text-[13px] text-muted">
        Before
        <input
          type="date"
          name="before"
          // The browser says so when no day would be left between the two.
          min={after === "" ? FIRST_DAY : daysBefore(Date.parse(after), -1)}
          defaultValue={filters.before ?? ""}
          className={DATE_FIELD}
        />
      </label>
      <button
        type="submit"
        className="h-11 rounded-xl bg-text px-4 text-[15px] font-semibold text-on hover:opacity-90"
      >
        Show
      </button>
      <p className="w-full text-[13px] text-muted">Days start at 00:00 UTC.</p>
    </form>
  );
}
