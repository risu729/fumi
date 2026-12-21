import AtSign from "lucide-react/icons/at-sign";
import Calendar from "lucide-react/icons/calendar";
import Check from "lucide-react/icons/check";
import ListTodo from "lucide-react/icons/list-todo";
import Route from "lucide-react/icons/route";
import ShieldAlert from "lucide-react/icons/shield-alert";
import MailIcon from "lucide-react/icons/mail";
import MessageSquareText from "lucide-react/icons/message-square-text";
import Paperclip from "lucide-react/icons/paperclip";
import SlidersHorizontal from "lucide-react/icons/sliders-horizontal";
import User from "lucide-react/icons/user";
import X from "lucide-react/icons/x";
import { type ComponentType, type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  type Filters,
  sameChoices,
  NO_FILTERS,
  toggleChoice,
  daysBefore,
  smsFilters,
} from "./search-query.ts";
import {
  NOT_NOTIFIED,
  SEARCH_OUTCOMES,
  SEARCH_STATES,
  TODO,
  type SearchOutcome,
  type SearchState,
} from "../src/search-values.ts";
import { SuggestInput, useCorrespondents } from "./suggest-input.tsx";

type Icon = ComponentType<{
  "aria-hidden"?: boolean | "true";
  size?: number;
  strokeWidth?: number;
}>;

const FILTER_NAMES = {
  from: "From",
  to: "To",
  date: "Date",
  attachment: "Files",
  state: "Status",
  outcome: "Outcome",
  spam: "Spam",
};
type FilterKey = keyof typeof FILTER_NAMES;
export type FilterPanel = FilterKey | "all";

const STATE_FILTER_WORDS: Record<SearchState, string> = {
  new: "New",
  kept: "Kept",
  done: "Done",
  unmarked: "Unmarked",
};
const OUTCOME_FILTER_WORDS: Record<SearchOutcome, string> = {
  notified: "Notified",
  left: "Left",
  ignored: "Ignored",
  owner: "Handled by owner",
  unknown: "Undecided",
  pending: "Pending",
  failed: "Failed",
  none: "No result",
};
/** The words of the spam filter (ADR 0021): `is:spam` and `-is:spam`. */
export const SPAM_FILTER_WORDS = { spam: "Spam", "not-spam": "Not spam" } as const;
const spamWords = (spam: boolean | null) =>
  spam === null ? null : SPAM_FILTER_WORDS[spam ? "spam" : "not-spam"];
/** Mail or SMS alone (`?type=`), or null for both. */
export type Kind = "mail" | "sms";

/** `2026-12-04` as `Dec 4`, with the year unless it is known to be this one. */
function shortDate(day: string, now: number | null) {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date!)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
    ...(now !== null && year === new Date(now).getUTCFullYear() ? {} : { year: "numeric" }),
  });
}
/**
 * What the Date chip says of a range. `now` is the time the page was read, when it knows
 * one: without it, a range of the last days is named by its first day.
 */
export function dateWords(filters: Filters, now: number | null): string | null {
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

/** The pill drawn 32 px tall; its `::after` makes a finger's target of 48 px. */
const PILL =
  "relative flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-sm after:absolute after:inset-x-0 after:-inset-y-2";

/** The label opens just this field. The cross takes it off without opening a sheet. */
function Chip(props: {
  icon: Icon;
  label: string;
  value: string | null;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const Glyph = props.icon;
  const { label, value } = props;
  const title = value === null || label === value ? label : `${label}: ${value}`;
  const active = value !== null;
  return (
    <div
      className={`flex h-8 shrink-0 items-center rounded-full border bg-surface text-sm ${active ? "border-accent font-medium text-accent" : "border-line text-text"}`}
    >
      <button
        type="button"
        onClick={props.onOpen}
        aria-haspopup="dialog"
        aria-label={active ? `Edit ${title}` : label}
        className={`flex h-12 max-w-56 min-w-12 items-center gap-1.5 rounded-full pl-3 hover:underline ${active ? "" : "pr-3"}`}
      >
        <Glyph aria-hidden="true" size={15} strokeWidth={1.8} />
        <span className="truncate">{value ?? label}</span>
      </button>
      {active ? (
        <button
          type="button"
          onClick={props.onRemove}
          aria-label={`${title}, take off`}
          title="Take off"
          className="flex h-12 w-11 items-center justify-center rounded-full hover:text-text"
        >
          <X aria-hidden="true" size={15} strokeWidth={2} />
        </button>
      ) : null}
    </div>
  );
}

export function FilterChips(props: {
  filters: Filters;
  now: number | null;
  mail: boolean;
  onOpen: (field: FilterKey) => void;
  onChange: (filters: Filters) => void;
  children?: ReactNode;
}) {
  const { filters, onOpen, onChange } = props;
  const chip = (field: FilterKey, icon: Icon, value: string | null) => ({
    icon,
    label: FILTER_NAMES[field],
    value,
    onOpen: () => onOpen(field),
    onRemove: () => onChange(without(filters, field)),
  });
  // From, Status, Outcome and Spam have shortcuts. Other fields appear when set.
  const chips = [
    ...(props.mail ? [chip("from", User, filters.from)] : []),
    chip(
      "state",
      ListTodo,
      sameChoices(filters.state, TODO)
        ? "To do"
        : (filters.state?.map((state) => STATE_FILTER_WORDS[state]).join(", ") ?? null),
    ),
    chip(
      "outcome",
      Route,
      sameChoices(filters.outcome, NOT_NOTIFIED)
        ? "Not notified"
        : (filters.outcome?.map((result) => OUTCOME_FILTER_WORDS[result]).join(", ") ?? null),
    ),
    chip("spam", ShieldAlert, spamWords(filters.spam)),
    ...[
      chip("to", AtSign, filters.to),
      chip("date", Calendar, dateWords(filters, props.now)),
      chip("attachment", Paperclip, filters.attachment ? "Files" : null),
    ].filter((each) => props.mail && each.value !== null),
  ];
  return (
    <fieldset className="m-0 flex min-w-0 gap-2 overflow-x-auto border-0 px-3 pt-2 pb-2.5 [scrollbar-width:none]">
      <legend className="sr-only">Filters</legend>
      {props.children}
      {/* The filters in force come first, so a narrowed screen shows what narrows it. */}
      {chips
        .filter((each) => each.value !== null)
        .concat(chips.filter((each) => each.value === null))
        .map((each) => (
          <Chip key={each.label} {...each} />
        ))}
    </fieldset>
  );
}

/** The button at the end of the search box that opens the filter sheet. */
export function FilterButton(props: { on: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={props.onOpen}
      aria-haspopup="dialog"
      aria-label={props.on ? "All filters, some set" : "All filters"}
      title="All filters"
      className="relative -mr-3 flex size-11 shrink-0 items-center justify-center rounded-full text-text hover:bg-hover"
    >
      <SlidersHorizontal aria-hidden="true" size={19} strokeWidth={1.8} />
      {props.on ? (
        <span
          aria-hidden="true"
          className="absolute top-2.5 right-2.5 size-2 rounded-full bg-accent"
        />
      ) : null}
    </button>
  );
}

/** A filter with this part taken off. */
function without(filters: Filters, key: FilterKey): Filters {
  if (key === "date") return { ...filters, after: null, before: null };
  if (key === "attachment") return { ...filters, attachment: false };
  return { ...filters, [key]: null };
}

type Range = "any" | "7" | "30" | "dates";
function rangeOf(filters: Filters, now: number): Range {
  if (filters.after === null && filters.before === null) return "any";
  if (filters.before === null) {
    if (filters.after === daysBefore(now, 7)) return "7";
    if (filters.after === daysBefore(now, 30)) return "30";
  }
  return "dates";
}

function Option(props: { on: boolean; icon?: Icon; label: string; onClick: () => void }) {
  const Glyph = props.on ? Check : props.icon;
  return (
    <button
      type="button"
      aria-pressed={props.on}
      onClick={props.onClick}
      className={`${PILL} ${props.on ? "border-accent font-medium text-accent" : "border-line text-text"} bg-surface hover:bg-hover`}
    >
      {Glyph ? <Glyph aria-hidden="true" size={15} strokeWidth={1.8} /> : null}
      {props.label}
    </button>
  );
}

function Section(props: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2.5">
      <h3 id={id} className="text-[13px] font-semibold text-muted">
        {props.title}
      </h3>
      {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A fieldset's legend would repeat the heading. */}
      <div role="group" aria-labelledby={id} className="flex flex-wrap gap-x-2 gap-y-4">
        {props.children}
      </div>
    </section>
  );
}

/** A preset is shown alongside the individual choices it selects. */
function Choices<T extends string>(props: {
  title: string;
  values: readonly T[];
  selected: readonly T[] | null;
  words: Record<T, string>;
  preset: { label: string; values: readonly T[] };
  onChange: (selected: readonly T[] | null) => void;
}) {
  const { selected, values, words, preset, onChange } = props;
  return (
    <Section title={props.title}>
      <Option on={selected === null} label="Any" onClick={() => onChange(null)} />
      <Option
        on={sameChoices(selected, preset.values)}
        label={preset.label}
        onClick={() => onChange(preset.values)}
      />
      <div className="flex w-full flex-wrap gap-x-2 gap-y-4">
        {values.map((value) => (
          <Option
            key={value}
            on={selected === null || selected.includes(value)}
            label={words[value]}
            onClick={() => onChange(toggleChoice(values, selected, value))}
          />
        ))}
      </div>
    </Section>
  );
}

const FIELD =
  "min-h-11 w-full rounded-lg border border-line bg-page px-3 text-base text-text outline-none placeholder:text-muted focus:border-accent";

/** Mounted fresh on each opening. Every native close path applies the draft once,
 * including Escape and a tap outside the sheet. */
export function FilterSheet(props: {
  panel: FilterPanel;
  filters: Filters;
  now: number;
  kind: Kind | null;
  onApply: (filters: Filters, kind: Kind | null) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(props.filters);
  const [range, setRange] = useState<Range>(() => rangeOf(props.filters, props.now));
  const [kind, setKind] = useState(props.kind);
  const sms = kind === "sms";
  const { panel } = props;
  const title = panel === "all" ? "Filters" : `${FILTER_NAMES[panel]} filter`;
  const show = (field: FilterKey) => panel === "all" || panel === field;
  const senders = useCorrespondents("from", !sms && show("from"));
  const recipients = useCorrespondents("to", !sms && show("to"));
  useEffect(() => {
    const element = dialog.current;
    if (!element || element.open) return;
    element.showModal();
    if (panel === "from" || panel === "to") element.querySelector("input")?.focus();
  }, [panel]);
  const pick = (next: Range) => {
    setRange(next);
    const after =
      next === "7" ? daysBefore(props.now, 7) : next === "30" ? daysBefore(props.now, 30) : null;
    setDraft((current) => (next === "dates" ? current : { ...current, after, before: null }));
  };
  const text = (key: "from" | "to") => (value: string) =>
    setDraft((current) => ({ ...current, [key]: value.trim() === "" ? null : value }));
  const apply = () => {
    const clear = dialog.current?.returnValue === "clear";
    if (clear && panel === "all") {
      props.onApply(NO_FILTERS, null);
      return;
    }
    const next = clear && panel !== "all" ? without(draft, panel) : draft;
    props.onApply(sms ? smsFilters(next) : next, kind);
  };
  return (
    <dialog
      ref={dialog}
      onClose={apply}
      aria-label={title}
      closedby="any"
      className="m-0 mt-auto max-h-[90dvh] w-full max-w-none overflow-y-auto rounded-t-2xl bg-surface p-0 text-text shadow-xl backdrop:bg-black/40 md:m-auto md:max-w-lg md:rounded-2xl"
    >
      <form method="dialog" className="flex flex-col">
        <div className="sticky top-0 z-20 flex items-center gap-2 border-b border-line bg-surface py-2 pr-2 pl-5">
          <h2 className="min-w-0 flex-1 text-[17px] font-semibold">{title}</h2>
          {/* Keep the field focused until a click lands. Hiding inline suggestions on
              mouse down would move these buttons out from under the pointer. */}
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => dialog.current?.close("clear")}
            className="min-h-11 rounded-full px-3 text-sm font-semibold text-accent hover:bg-hover"
          >
            Clear
          </button>
          <button
            type="submit"
            onMouseDown={(event) => event.preventDefault()}
            aria-label="Close"
            title="Close"
            className="flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-hover"
          >
            <X aria-hidden="true" size={20} strokeWidth={1.8} />
          </button>
        </div>
        <div className="flex flex-col gap-5 px-5 pt-4 pb-6">
          {panel === "all" ? (
            <>
              <Section title="Type">
                <Option on={kind === null} label="Mail and SMS" onClick={() => setKind(null)} />
                <Option
                  on={kind !== "sms"}
                  icon={MailIcon}
                  label="Mail"
                  onClick={() => setKind(kind === null ? "mail" : null)}
                />
                <Option
                  on={kind !== "mail"}
                  icon={MessageSquareText}
                  label="SMS"
                  onClick={() => setKind(kind === null ? "sms" : null)}
                />
              </Section>
              {sms ? (
                <p className="text-sm text-muted">SMS are narrowed by Status, Outcome and Spam.</p>
              ) : null}
            </>
          ) : null}
          {!sms && show("from") ? (
            <SuggestInput
              label="From"
              name="from"
              value={draft.from ?? ""}
              placeholder="Name or address"
              className={FIELD}
              suggestions={senders}
              inline={panel === "from"}
              onChange={text("from")}
            />
          ) : null}
          {!sms && show("to") ? (
            <SuggestInput
              label="To"
              name="to"
              value={draft.to ?? ""}
              placeholder="Address"
              className={FIELD}
              suggestions={recipients}
              inline={panel === "to"}
              onChange={text("to")}
            />
          ) : null}
          {!sms && show("date") ? (
            <>
              <Section title="Received">
                <Option on={range === "any"} label="Any time" onClick={() => pick("any")} />
                <Option on={range === "7"} label="7 days" onClick={() => pick("7")} />
                <Option on={range === "30"} label="30 days" onClick={() => pick("30")} />
                <Option
                  on={range === "dates"}
                  icon={Calendar}
                  label="Pick dates"
                  onClick={() => pick("dates")}
                />
              </Section>
              {range === "dates" ? (
                <div className="flex gap-3">
                  <label className="flex min-w-0 flex-1 flex-col gap-1 text-[13px] text-muted">
                    On or after
                    <input
                      type="date"
                      name="after"
                      value={draft.after ?? ""}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          after: event.target.value === "" ? null : event.target.value,
                        }))
                      }
                      className={FIELD}
                    />
                  </label>
                  <label className="flex min-w-0 flex-1 flex-col gap-1 text-[13px] text-muted">
                    Before
                    <input
                      type="date"
                      name="before"
                      value={draft.before ?? ""}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          before: event.target.value === "" ? null : event.target.value,
                        }))
                      }
                      className={FIELD}
                    />
                  </label>
                </div>
              ) : null}
              {range === "dates" ? (
                <p className="-mt-2 text-[13px] text-muted">Days start at 00:00 UTC.</p>
              ) : null}
            </>
          ) : null}
          {!sms && show("attachment") ? (
            <Section title="Has">
              <Option
                on={draft.attachment}
                icon={Paperclip}
                label="Files"
                onClick={() =>
                  setDraft((current) => ({ ...current, attachment: !current.attachment }))
                }
              />
            </Section>
          ) : null}
          {show("state") ? (
            <Choices
              title="Status"
              values={SEARCH_STATES}
              words={STATE_FILTER_WORDS}
              preset={{ label: "To do", values: TODO }}
              selected={draft.state}
              onChange={(state) => setDraft((current) => ({ ...current, state }))}
            />
          ) : null}
          {show("outcome") ? (
            <Choices
              title="Outcome"
              values={SEARCH_OUTCOMES}
              words={OUTCOME_FILTER_WORDS}
              preset={{ label: "Not notified", values: NOT_NOTIFIED }}
              selected={draft.outcome}
              onChange={(outcome) => setDraft((current) => ({ ...current, outcome }))}
            />
          ) : null}
          {show("spam") ? (
            <Section title="Spam">
              {sms ? null : (
                <Option
                  on={draft.spam === null}
                  label="Any"
                  onClick={() => setDraft((current) => ({ ...current, spam: null }))}
                />
              )}
              <Option
                on={sms ? draft.spam === true : draft.spam !== false}
                label={sms ? "Spam only" : SPAM_FILTER_WORDS.spam}
                onClick={() =>
                  setDraft((current) => ({
                    ...current,
                    spam: current.spam === null || (sms && !current.spam) ? true : null,
                  }))
                }
              />
              {sms ? null : (
                <Option
                  on={draft.spam !== true}
                  label={SPAM_FILTER_WORDS["not-spam"]}
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      spam: current.spam === null ? false : null,
                    }))
                  }
                />
              )}
            </Section>
          ) : null}
          <p className="text-sm text-muted">Changes apply when you close.</p>
        </div>
      </form>
    </dialog>
  );
}
