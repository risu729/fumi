import AtSign from "lucide-react/icons/at-sign";
import BellOff from "lucide-react/icons/bell-off";
import Calendar from "lucide-react/icons/calendar";
import Check from "lucide-react/icons/check";
import ListTodo from "lucide-react/icons/list-todo";
import Route from "lucide-react/icons/route";
import ShieldAlert from "lucide-react/icons/shield-alert";
import MailIcon from "lucide-react/icons/mail";
import MessageSquareText from "lucide-react/icons/message-square-text";
import ChevronDown from "lucide-react/icons/chevron-down";
import Paperclip from "lucide-react/icons/paperclip";
import SlidersHorizontal from "lucide-react/icons/sliders-horizontal";
import User from "lucide-react/icons/user";
import X from "lucide-react/icons/x";
import { type ComponentType, type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  type Filters,
  type MailStateFilter,
  NO_FILTERS,
  type OutcomeFilter,
  daysBefore,
} from "./search-query.ts";
import { SuggestInput, useCorrespondents } from "./suggest-input.tsx";

type Icon = ComponentType<{
  "aria-hidden"?: boolean | "true";
  size?: number;
  strokeWidth?: number;
}>;

/** The parts of a filter a chip takes off. */
type FilterKey = "from" | "to" | "date" | "attachment" | "state" | "outcome" | "spam";

/** The words of the state filter (docs/mail-state.md#searching-by-state). */
export const STATE_FILTER_WORDS: Record<MailStateFilter, string> = {
  todo: "To do",
  new: "New",
  kept: "Kept",
  done: "Done",
};
/**
 * The words of the outcome filter: "Not notified" (every live mail fumi did not notify,
 * `-outcome:notified`), then the list's outcome line, except "Handled by owner".
 */
export const OUTCOME_FILTER_WORDS: Record<OutcomeFilter, string> = {
  notified: "Notified",
  "not-notified": "Not notified",
  left: "Left",
  ignored: "Ignored",
  owner: "Handled by owner",
  unknown: "Undecided",
  pending: "Pending",
  failed: "Failed",
};
/** The words of the spam filter (ADR 0021): `is:spam` and `-is:spam`. */
export const SPAM_FILTER_WORDS = { spam: "Spam", "not-spam": "Not spam" } as const;
const spamWords = (spam: boolean | null) =>
  spam === null ? null : SPAM_FILTER_WORDS[spam ? "spam" : "not-spam"];
/** How the list itself is narrowed: mail nobody was told about, or mail still to do. */
export type ListShow = "not-notified" | "todo";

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

function Chip(props: {
  icon: Icon;
  label: string;
  /** The filter's value, when it is set: the chip then takes it off. */
  value: string | null;
  /** What a chip that is not set does: open the sheet (it shows a caret) or set it. */
  onSet: () => void;
  opens: boolean;
  onRemove: () => void;
}) {
  const Glyph = props.icon;
  if (props.value === null)
    return (
      <button
        type="button"
        onClick={props.onSet}
        aria-haspopup={props.opens ? "dialog" : undefined}
        className={`${PILL} border-line bg-surface text-text hover:bg-hover`}
      >
        <Glyph aria-hidden="true" size={15} strokeWidth={1.8} />
        {props.label}
        {props.opens ? <ChevronDown aria-hidden="true" size={14} strokeWidth={1.8} /> : null}
      </button>
    );
  return (
    <button
      type="button"
      onClick={props.onRemove}
      aria-label={`${props.value === props.label ? props.label : `${props.label}: ${props.value}`}, take off`}
      title="Take off"
      className={`${PILL} max-w-60 border-accent bg-surface font-medium text-accent hover:bg-hover`}
    >
      <Glyph aria-hidden="true" size={15} strokeWidth={1.8} />
      <span className="truncate">{props.value}</span>
      <X aria-hidden="true" size={14} strokeWidth={2} />
    </button>
  );
}

/**
 * The filters as chips under the search box (design E, owner 2026-12-11 16:25 UTC): a
 * chip that is not set opens the filter sheet, and a set one shows its value and takes
 * it off. They scroll sideways when they do not fit.
 */
export function FilterChips(props: {
  filters: Filters;
  now: number | null;
  /** Whether to show the filters' own chips (else `children` alone). */
  others?: boolean;
  onOpen: () => void;
  onChange: (filters: Filters) => void;
  /** Chips before these, such as the list's "Not notified". */
  children?: ReactNode;
  /** Only on the search: the Status, Outcome and Spam chips (the list has "To do" and
   * "Not notified" instead). */
  withState?: boolean;
}) {
  const { filters, onOpen, onChange } = props;
  return (
    <fieldset className="m-0 flex min-w-0 gap-2 overflow-x-auto border-0 px-3 pt-2 pb-2.5 [scrollbar-width:none]">
      <legend className="sr-only">Filters</legend>
      {props.children}
      {props.others === false ? null : (
        <>
          <Chip
            icon={User}
            label="From"
            value={filters.from}
            opens
            onSet={onOpen}
            onRemove={() => onChange(without(filters, "from"))}
          />
          <Chip
            icon={AtSign}
            label="To"
            value={filters.to}
            opens
            onSet={onOpen}
            onRemove={() => onChange(without(filters, "to"))}
          />
          <Chip
            icon={Calendar}
            label="Date"
            value={dateWords(filters, props.now)}
            opens
            onSet={onOpen}
            onRemove={() => onChange(without(filters, "date"))}
          />
          <Chip
            icon={Paperclip}
            label="Files"
            value={filters.attachment ? "Files" : null}
            opens={false}
            onSet={() => onChange({ ...filters, attachment: true })}
            onRemove={() => onChange(without(filters, "attachment"))}
          />
          {props.withState ? (
            <Chip
              icon={ListTodo}
              label="Status"
              value={filters.state === null ? null : STATE_FILTER_WORDS[filters.state]}
              opens
              onSet={onOpen}
              onRemove={() => onChange(without(filters, "state"))}
            />
          ) : null}
          {props.withState ? (
            <Chip
              icon={Route}
              label="Outcome"
              value={filters.outcome === null ? null : OUTCOME_FILTER_WORDS[filters.outcome]}
              opens
              onSet={onOpen}
              onRemove={() => onChange(without(filters, "outcome"))}
            />
          ) : null}
          {props.withState ? (
            <Chip
              icon={ShieldAlert}
              label="Spam"
              value={spamWords(filters.spam)}
              opens
              onSet={onOpen}
              onRemove={() => onChange(without(filters, "spam"))}
            />
          ) : null}
        </>
      )}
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
  if (key === "state") return { ...filters, state: null };
  if (key === "outcome") return { ...filters, outcome: null };
  if (key === "spam") return { ...filters, spam: null };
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
      <div role="group" aria-labelledby={id} className="flex flex-wrap gap-2">
        {props.children}
      </div>
    </section>
  );
}

const FIELD =
  "min-h-11 w-full rounded-lg border border-line bg-page px-3 text-base text-text outline-none placeholder:text-muted focus:border-accent";

/**
 * The filter sheet: a bottom sheet on a phone and a box in the middle of a wider window,
 * like the mail page's details. The list offers "Not notified", "To do" and the kind (Mail
 * or SMS alone) too, which narrow the list itself (the search finds mail alone and has
 * neither; it has the status filter instead). These go with no other filter: the others
 * are the search's.
 */
export function FilterSheet(props: {
  open: boolean;
  onClose: () => void;
  filters: Filters;
  now: number;
  /**
   * Only on the list: how it is narrowed ("Not notified" or "To do" alone), or null
   * when it is not.
   */
  show?: ListShow | null;
  /** Only on the list: the kind it keeps alone, or null for both. */
  kind?: "mail" | "sms" | null;
  onApply: (filters: Filters, show: ListShow | null, kind: "mail" | "sms" | null) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const senders = useCorrespondents("from", props.open);
  const recipients = useCorrespondents("to", props.open);
  const [draft, setDraft] = useState(props.filters);
  const [range, setRange] = useState<Range>(() => rangeOf(props.filters, props.now));
  const [narrow, setNarrow] = useState<ListShow | null>(props.show ?? null);
  const [kind, setKind] = useState(props.kind ?? null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (props.open && !element.open) element.showModal();
    if (!props.open && element.open) element.close();
  }, [props.open]);
  // Each opening starts from the filters in force.
  const [opened, setOpened] = useState(props.open);
  if (opened !== props.open) {
    setOpened(props.open);
    if (props.open) {
      setDraft(props.filters);
      setRange(rangeOf(props.filters, props.now));
      setNarrow(props.show ?? null);
      setKind(props.kind ?? null);
    }
  }
  const pick = (next: Range) => {
    setRange(next);
    const after =
      next === "7" ? daysBefore(props.now, 7) : next === "30" ? daysBefore(props.now, 30) : null;
    setDraft((current) => (next === "dates" ? current : { ...current, after, before: null }));
  };
  const text = (key: "from" | "to") => (value: string) =>
    setDraft((current) => ({ ...current, [key]: value.trim() === "" ? null : value }));
  const list = props.show !== undefined;
  // "Not notified", "To do" and SMS narrow the list with no filter of the search's.
  const others = list && (narrow !== null || kind === "sms");
  return (
    <dialog
      ref={dialog}
      onClose={props.onClose}
      aria-label="Filters"
      closedby="any"
      className="m-0 mt-auto max-h-[90dvh] w-full max-w-none overflow-y-auto rounded-t-2xl bg-surface p-0 text-text shadow-xl backdrop:bg-black/40 md:m-auto md:max-w-lg md:rounded-2xl"
    >
      {props.open ? (
        <form
          method="dialog"
          onSubmit={(event) => {
            event.preventDefault();
            // Shut first, so that the focus goes back to what opened the sheet.
            dialog.current?.close();
            props.onApply(others ? NO_FILTERS : draft, list ? narrow : null, list ? kind : null);
          }}
          className="flex flex-col"
        >
          <div className="flex items-center gap-2 border-b border-line py-2 pr-2 pl-5">
            <h2 className="min-w-0 flex-1 text-[17px] font-semibold">Filters</h2>
            <button
              type="button"
              aria-label="Close"
              title="Close"
              onClick={() => dialog.current?.close()}
              className="flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-hover"
            >
              <X aria-hidden="true" size={20} strokeWidth={1.8} />
            </button>
          </div>
          <div className="flex flex-col gap-4 px-5 pt-4 pb-5">
            {list ? (
              <Section title="Type">
                <Option on={kind === null} label="Mail and SMS" onClick={() => setKind(null)} />
                <Option
                  on={kind === "mail"}
                  icon={MailIcon}
                  label="Mail"
                  onClick={() => setKind("mail")}
                />
                <Option
                  on={kind === "sms"}
                  icon={MessageSquareText}
                  label="SMS"
                  onClick={() => setKind("sms")}
                />
              </Section>
            ) : null}
            {list ? (
              <Section title="Show">
                <Option on={narrow === null} label="Any" onClick={() => setNarrow(null)} />
                <Option
                  on={narrow === "not-notified"}
                  icon={BellOff}
                  label="Not notified"
                  onClick={() => setNarrow("not-notified")}
                />
                <Option
                  on={narrow === "todo"}
                  icon={ListTodo}
                  label="To do"
                  onClick={() => setNarrow("todo")}
                />
              </Section>
            ) : null}
            {others ? (
              <p className="text-sm text-muted">
                {narrow === "not-notified" ? (
                  <>&ldquo;Not notified&rdquo;</>
                ) : narrow === "todo" ? (
                  <>&ldquo;To do&rdquo;</>
                ) : (
                  "SMS alone"
                )}{" "}
                lists the newest and goes with no other filter.
              </p>
            ) : (
              <>
                <SuggestInput
                  label="From"
                  name="from"
                  value={draft.from ?? ""}
                  placeholder="Name or address"
                  className={FIELD}
                  suggestions={senders}
                  onChange={text("from")}
                />
                <SuggestInput
                  label="To"
                  name="to"
                  value={draft.to ?? ""}
                  placeholder="Address"
                  className={FIELD}
                  suggestions={recipients}
                  onChange={text("to")}
                />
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
                {/* Only on the search, as the list narrows to "To do" itself; live mail only
                    (docs/mail-state.md#searching-by-state). */}
                {list ? null : (
                  <Section title="Status">
                    <Option
                      on={draft.state === null}
                      label="Any"
                      onClick={() => setDraft((current) => ({ ...current, state: null }))}
                    />
                    {(Object.keys(STATE_FILTER_WORDS) as MailStateFilter[]).map((state) => (
                      <Option
                        key={state}
                        on={draft.state === state}
                        label={STATE_FILTER_WORDS[state]}
                        onClick={() => setDraft((current) => ({ ...current, state }))}
                      />
                    ))}
                  </Section>
                )}
                {/* The routing result the outcome line shows; live mail only. */}
                {list ? null : (
                  <Section title="Outcome">
                    <Option
                      on={draft.outcome === null}
                      label="Any"
                      onClick={() => setDraft((current) => ({ ...current, outcome: null }))}
                    />
                    {(Object.keys(OUTCOME_FILTER_WORDS) as OutcomeFilter[]).map((outcome) => (
                      <Option
                        key={outcome}
                        on={draft.outcome === outcome}
                        label={OUTCOME_FILTER_WORDS[outcome]}
                        onClick={() => setDraft((current) => ({ ...current, outcome }))}
                      />
                    ))}
                  </Section>
                )}
                {/* The spam flag (ADR 0021): Spam is live mail only; Not spam is every other
                    mail, imported and sent mail included. */}
                {list ? null : (
                  <Section title="Spam">
                    <Option
                      on={draft.spam === null}
                      label="Any"
                      onClick={() => setDraft((current) => ({ ...current, spam: null }))}
                    />
                    <Option
                      on={draft.spam === true}
                      label={SPAM_FILTER_WORDS.spam}
                      onClick={() => setDraft((current) => ({ ...current, spam: true }))}
                    />
                    <Option
                      on={draft.spam === false}
                      label={SPAM_FILTER_WORDS["not-spam"]}
                      onClick={() => setDraft((current) => ({ ...current, spam: false }))}
                    />
                  </Section>
                )}
              </>
            )}
          </div>
          <div className="flex gap-3 border-t border-line px-5 pt-3 pb-5">
            <button
              type="button"
              onClick={() => {
                setDraft(NO_FILTERS);
                setRange("any");
                setNarrow(null);
                setKind(null);
              }}
              className="min-h-12 rounded-xl border border-line px-5 font-semibold hover:bg-hover"
            >
              Clear
            </button>
            <button
              type="submit"
              className="min-h-12 flex-1 rounded-xl bg-accent font-semibold text-surface"
            >
              Show results
            </button>
          </div>
        </form>
      ) : null}
    </dialog>
  );
}
