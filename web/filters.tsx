import Check from "lucide-react/icons/check";
import ChevronDown from "lucide-react/icons/chevron-down";
import X from "lucide-react/icons/x";
import { useLocation } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { NOT_NOTIFIED, type SearchOutcome, type SearchState, TODO } from "../src/search-values.ts";
import { PersonField } from "./person-field.tsx";
import { daysBefore, type Filters, sameChoices, smsFilters } from "./search-query.ts";
import { useWide } from "./wide.ts";

/** Mail or SMS alone (`?type=`), or null for both. */
export type Kind = "mail" | "sms";

/** A choice of a field: its words, and what they mean where they do not say it. */
interface Choice<Value> {
  label: string;
  hint?: string;
  value: Value;
}
type Handling = Pick<Filters, "outcome" | "spam">;

const STATES: Choice<readonly SearchState[] | null>[] = [
  { label: "Any", value: null },
  { label: "To do", hint: "New and kept", value: TODO },
  { label: "Kept", hint: "Something is still owed", value: ["kept"] },
  { label: "Done", value: ["done"] },
];
const HANDLINGS: Choice<Handling>[] = [
  { label: "Any", value: { outcome: null, spam: null } },
  {
    label: "Notified",
    hint: "fumi asked the bot to look at it",
    value: { outcome: ["notified"], spam: null },
  },
  {
    label: "Not notified",
    hint: "Everything else, plugins included",
    value: { outcome: NOT_NOTIFIED, spam: null },
  },
  {
    label: "Handled by a plugin",
    hint: "Such as Kogane or Pateat",
    value: { outcome: ["owner"], spam: null },
  },
  {
    label: "Undecided or failed",
    hint: "fumi could not finish",
    value: { outcome: ["unknown", "failed"], spam: null },
  },
  { label: "Spam", value: { outcome: null, spam: true } },
];
const KINDS: Choice<Kind | null>[] = [
  { label: "Mail and SMS", value: null },
  { label: "Mail", value: "mail" },
  { label: "SMS", value: "sms" },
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
  owner: "Handled by a plugin",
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
 * What the Date chip says of a range. `now` is the time the page was read, when it knows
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

const NAMES = {
  state: "State",
  from: "From",
  handling: "Handling",
  date: "Date",
  files: "Has files",
  type: "Type",
  to: "To",
} as const;
type Field = keyof typeof NAMES;
/** SMS have a state and a handling alone; the other fields are mail's. */
const SMS_FIELDS: ReadonlySet<Field> = new Set(["state", "handling", "type"]);

/** What a field is narrowed to, in words; null when it is not. */
function valueOf(field: Field, filters: Filters, kind: Kind | null, now: number | null) {
  switch (field) {
    case "state":
      return stateWords(filters);
    case "handling":
      return handlingWords(filters);
    case "date":
      return dateWords(filters, now);
    case "files":
      return filters.attachment ? NAMES.files : null;
    case "type":
      return kind && KINDS.find(({ value }) => value === kind)!.label;
    default:
      return filters[field];
  }
}
function without(field: Field, filters: Filters): Filters {
  switch (field) {
    case "handling":
      return { ...filters, outcome: null, spam: null };
    case "date":
      return { ...filters, after: null, before: null };
    case "files":
      return { ...filters, attachment: false };
    case "type":
      return filters;
    default:
      return { ...filters, [field]: null };
  }
}

/** The pill is 38 px tall; `::after` makes a finger's target of 46 px. */
const TARGET = "relative after:absolute after:inset-x-0 after:-inset-y-1";

/**
 * One chip for each field of the query (ADR 0030), the ones in force first. A tap opens
 * the field's choices, and a choice applies at once; the cross takes the field off. The
 * chips scroll sideways on a phone, and stand in lines beside a mail.
 */
export function FilterChips(props: {
  filters: Filters;
  kind: Kind | null;
  now: number | null;
  onChange: (filters: Filters, kind: Kind | null) => void;
}) {
  const { filters, kind } = props;
  // The time it was opened at is what its "last days" count from.
  const [open, setOpen] = useState<{ field: Field; now: number; chip: HTMLElement } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  /** The chip changed last, until it is drawn in its new place. */
  const changed = useRef<Field | null>(null);
  const change = (field: Field, picked: Filters, only: Kind | null = kind) => {
    const next = only === "sms" ? smsFilters(picked) : picked;
    // The choice already in force: nothing to read again.
    if (JSON.stringify([next, only]) === JSON.stringify([filters, kind])) return;
    changed.current = field;
    props.onChange(next, only);
  };
  const chips = (Object.keys(NAMES) as Field[])
    .filter((field) => kind !== "sms" || SMS_FIELDS.has(field))
    .map((field) => ({ field, value: valueOf(field, filters, kind, props.now) }))
    .toSorted((one, other) => Number(one.value === null) - Number(other.value === null));
  const said = JSON.stringify(chips);
  // A changed chip moves among the others: the row goes back to its start, where the ones
  // in force are, and the keyboard stays on a chip that moved or whose cross went away.
  useEffect(() => {
    const field = changed.current;
    changed.current = null;
    if (!field || !said) return;
    list.current?.scrollTo({ left: 0 });
    if (document.activeElement !== document.body) return;
    list.current
      ?.querySelector<HTMLElement>(`[data-field="${field}"] button`)
      ?.focus({ preventScroll: true });
  }, [said, list, changed]);
  const chip = ({ field, value }: (typeof chips)[number]) => {
    const name = NAMES[field];
    const title = value === null || value === name ? name : `${name}: ${value}`;
    const off = () => change(field, without(field, filters), field === "type" ? null : kind);
    return (
      <li
        key={field}
        data-field={field}
        className={`flex h-[38px] shrink-0 items-center rounded-full border text-sm font-medium ${value === null ? "border-line" : "border-text bg-text text-on"}`}
      >
        {field === "files" && value !== null ? (
          <span className="pl-3.5">{value}</span>
        ) : (
          <button
            type="button"
            aria-label={value === null ? name : `Edit ${title}`}
            {...(field === "files"
              ? { onClick: () => change(field, { ...filters, attachment: true }) }
              : {
                  "aria-haspopup": "dialog" as const,
                  onClick: (event) =>
                    setOpen({
                      field,
                      now: Date.now(),
                      chip: event.currentTarget.parentElement!,
                    }),
                })}
            className={`flex h-full max-w-56 min-w-11 items-center gap-1.5 rounded-full pl-3.5 ${value === null ? "pr-3 hover:bg-hover" : ""} ${TARGET}`}
          >
            <span className="truncate">{value ?? name}</span>
            {value === null && field !== "files" ? (
              <ChevronDown aria-hidden="true" size={15} strokeWidth={2} />
            ) : null}
          </button>
        )}
        {value === null ? null : (
          <button
            type="button"
            onClick={off}
            aria-label={`${title}, take off`}
            title="Take off"
            className={`flex h-full w-11 items-center justify-center rounded-full ${TARGET}`}
          >
            <X aria-hidden="true" size={15} strokeWidth={2.2} />
          </button>
        )}
      </li>
    );
  };
  return (
    <>
      <ul
        ref={list}
        aria-label="Filters"
        data-chips=""
        className="flex gap-2 overflow-x-auto px-4 py-1.5 [scrollbar-width:none] lg:flex-wrap lg:pb-2.5"
      >
        {chips.map(chip)}
      </ul>
      {open ? (
        <Panel
          field={open.field}
          chip={open.chip}
          now={open.now}
          filters={filters}
          kind={kind}
          onClosed={() => setOpen(null)}
          onChange={(next, only) => change(open.field, next, only)}
        />
      ) : null}
    </>
  );
}

/**
 * What a field can be set to: from the foot of a phone's screen, under its chip on a wide
 * window. It closes without a change on Escape, a tap outside or the cross.
 */
function Panel(
  props: ChoicesProps & {
    chip: HTMLElement;
    onClosed: () => void;
  },
) {
  const name = NAMES[props.field];
  const dialog = useRef<HTMLDialogElement>(null);
  const wide = useWide();
  const [chip, setChip] = useState(() => props.chip.getBoundingClientRect());
  // What a phone's keyboard covers at the foot of the screen, and what is left above it:
  // the page keeps its height under a keyboard, so the choices move up themselves.
  const [screen, setScreen] = useState<{ covered: number; height: number } | null>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element || element.open) return;
    // The dialog takes the focus itself, so a touch screen shows no keyboard over it.
    element.setAttribute("autofocus", "");
    element.showModal();
    // The choice in force, or the field for a keyboard that is there already.
    const first =
      element.querySelector<HTMLElement>('[aria-pressed="true"]') ??
      (matchMedia("(pointer: fine)").matches ? element.querySelector("input") : null);
    first?.focus();
  }, []);
  useEffect(() => {
    const viewport = window.visualViewport;
    const measure = () => {
      if (props.chip.isConnected) setChip(props.chip.getBoundingClientRect());
      // A page zoomed by the fingers covers nothing.
      setScreen(
        viewport && viewport.scale === 1
          ? {
              covered: Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop),
              height: viewport.height,
            }
          : null,
      );
    };
    window.addEventListener("resize", measure);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    return () => {
      window.removeEventListener("resize", measure);
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
    };
  }, [props.chip]);
  // Back leads to another query under it, while a mail beside the list closes.
  const href = useLocation({ select: (location) => location.href });
  const [opened] = useState(href);
  useEffect(() => {
    if (href !== opened) dialog.current?.close();
  }, [href, opened]);
  const close = () => dialog.current?.close();
  // A press that starts in the dialog and ends outside it, as text is marked, is no tap.
  const outside = useRef(false);
  const top = chip.bottom + 6;
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- A click on the backdrop; Escape closes it for the keyboard.
    <dialog
      ref={dialog}
      aria-label={name}
      onClose={props.onClosed}
      // The backdrop is the dialog's own; what the dialog holds covers it whole.
      onPointerDown={(event) => {
        outside.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (outside.current && event.target === event.currentTarget) close();
      }}
      style={
        wide
          ? {
              top,
              left: Math.min(chip.left, window.innerWidth - 336),
              maxHeight: `calc(100dvh - ${top + 16}px)`,
            }
          : screen
            ? { marginBottom: screen.covered, maxHeight: screen.height * 0.9 }
            : undefined
      }
      className="mx-auto mt-auto mb-0 max-h-[90dvh] w-full max-w-none overflow-y-auto overscroll-contain rounded-t-2xl bg-surface p-0 text-text shadow-xl outline-none backdrop:bg-black/40 md:max-w-lg lg:right-auto lg:bottom-auto lg:m-0 lg:w-80 lg:rounded-xl lg:border lg:border-line lg:backdrop:bg-transparent"
    >
      <div className="sticky top-0 z-10 flex items-center bg-surface pt-2 pr-2 pl-5 lg:hidden">
        <h2 className="flex-1 text-lg font-semibold">{name}</h2>
        <button
          type="button"
          onClick={close}
          aria-label="Close"
          title="Close"
          className="flex size-11 items-center justify-center rounded-xl hover:bg-hover"
        >
          <X aria-hidden="true" size={21} strokeWidth={1.8} />
        </button>
      </div>
      <div className="pt-1 pb-4 lg:py-1.5">
        <Choices
          field={props.field}
          now={props.now}
          filters={props.filters}
          kind={props.kind}
          onChange={(filters, kind) => {
            close();
            props.onChange(filters, kind);
          }}
        />
      </div>
    </dialog>
  );
}

interface ChoicesProps {
  field: Field;
  now: number;
  filters: Filters;
  kind: Kind | null;
  onChange: (filters: Filters, kind?: Kind | null) => void;
}
function Choices(props: ChoicesProps) {
  const { field, filters, kind, onChange } = props;
  switch (field) {
    case "state":
      return (
        <Options
          choices={STATES}
          on={stateChoice(filters)}
          onPick={({ value }) => onChange({ ...filters, state: value })}
        />
      );
    case "handling":
      return (
        <Options
          choices={HANDLINGS}
          on={handlingChoice(filters)}
          onPick={({ value }) => onChange({ ...filters, ...value })}
        />
      );
    case "type":
      return (
        <Options
          choices={KINDS}
          on={KINDS.find(({ value }) => value === kind)}
          onPick={({ value }) => onChange(filters, value)}
        />
      );
    case "date":
      return <Dates now={props.now} filters={filters} onChange={onChange} />;
    case "from":
    case "to":
      return (
        <PersonField
          field={field}
          label={NAMES[field]}
          value={filters[field] ?? ""}
          onPick={(value) => onChange({ ...filters, [field]: value === "" ? null : value })}
        />
      );
    default:
      return null;
  }
}

/** One choice of several, applied by a tap. Up and Down move between them too. */
function Options<Value>(props: {
  choices: Choice<Value>[];
  on: Choice<Value> | undefined;
  onPick: (choice: Choice<Value>) => void;
}) {
  return (
    <ul>
      {props.choices.map((choice) => (
        <li key={choice.label}>
          <button
            type="button"
            aria-pressed={choice === props.on}
            onClick={() => props.onPick(choice)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              const row = event.currentTarget.parentElement!;
              const next = event.key === "ArrowDown" ? row.nextSibling : row.previousSibling;
              if (next) (next.firstChild as HTMLElement).focus();
            }}
            className="flex min-h-[54px] w-full items-center gap-3 px-5 py-1.5 text-left hover:bg-hover focus-visible:bg-hover focus-visible:outline-none lg:min-h-11 lg:px-3.5"
          >
            <span className="w-[22px] shrink-0">
              {choice === props.on ? <Check aria-hidden="true" size={19} strokeWidth={2} /> : null}
            </span>
            <span className="min-w-0">
              <span className="block text-[15px] leading-5 font-medium">{choice.label}</span>
              {choice.hint ? (
                <span className="block text-[13px] leading-[18px] text-muted">{choice.hint}</span>
              ) : null}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

const DATE_FIELD =
  "h-11 w-full rounded-xl border border-transparent bg-hover px-3 text-base text-text outline-none focus:border-text";

/** Before any mail; it refuses a year typed with two digits. */
const FIRST_DAY = "1970-01-01";

/** The last days, or from one day to another. */
function Dates(props: { now: number; filters: Filters; onChange: (filters: Filters) => void }) {
  const { filters, now, onChange } = props;
  const week = daysBefore(now, 7);
  const month = daysBefore(now, 30);
  const ranges: Choice<string | null>[] = [
    { label: "Any time", value: null },
    { label: "Last 7 days", value: week },
    { label: "Last 30 days", value: month },
  ];
  const pick: Choice<string | null> = {
    label: "Pick dates",
    hint: "From one day to another",
    value: null,
  };
  const inForce =
    filters.before === null ? ranges.find(({ value }) => value === filters.after) : undefined;
  const [picking, setPicking] = useState(inForce === undefined);
  const [after, setAfter] = useState(filters.after ?? "");
  return (
    <>
      <Options
        choices={[...ranges, pick]}
        on={picking ? pick : inForce}
        onPick={(choice) => {
          if (choice.label === pick.label) setPicking(true);
          else onChange({ ...filters, after: choice.value, before: null });
        }}
      />
      {picking ? (
        <form
          className="px-5 pt-2 lg:px-3.5 lg:pb-2"
          onSubmit={(event) => {
            event.preventDefault();
            const typed = new FormData(event.currentTarget);
            const day = (name: string) => {
              const value = typed.get(name);
              return typeof value === "string" && value !== "" ? value : null;
            };
            onChange({ ...filters, after: day("after"), before: day("before") });
          }}
        >
          <div className="flex gap-3">
            <label className="min-w-0 flex-1 text-[13px] text-muted">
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
            <label className="min-w-0 flex-1 text-[13px] text-muted">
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
          </div>
          <p className="pt-1.5 text-[13px] text-muted">Days start at 00:00 UTC.</p>
          <button
            type="submit"
            className="mt-3 h-11 w-full rounded-xl bg-text text-[15px] font-semibold text-on hover:opacity-90"
          >
            Show
          </button>
        </form>
      ) : null}
    </>
  );
}
