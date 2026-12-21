import {
  NOT_NOTIFIED,
  TODO,
  searchStates,
  searchOutcomes,
  type SearchState,
  type SearchOutcome,
} from "../src/search-values.ts";

/**
 * The filters of the search box as the operators of the search tools (docs/web-client.md,
 * "Filters"): `from:`, `to:`, `after:`, `before:`, `has:attachment`, `is:` (the mail
 * state, docs/mail-state.md#searching-by-state), `outcome:` (the routing result) and
 * `is:spam` or `-is:spam` (the spam flag, ADR 0021). A filter chip or the filter sheet
 * changes these tokens of the query and leaves the rest as typed.
 */
export interface Filters {
  from: string | null;
  to: string | null;
  /** `YYYY-MM-DD`, as the operators take it: the start of that day in UTC. */
  after: string | null;
  before: string | null;
  attachment: boolean;
  /** The mail state, `is:<state>`: `todo` is new or kept. Live mail only. */
  state: readonly SearchState[] | null;
  /** The routing result, `outcome:<result>`, as the outcome line shows it. Live mail only. */
  outcome: readonly SearchOutcome[] | null;
  /** The spam flag: `is:spam` (true, live mail only) or `-is:spam` (false: every other
   * mail, imported and sent mail included). */
  spam: boolean | null;
}
/** A grouped choice such as To do highlights each of the values it includes. */
export const sameChoices = (choices: readonly string[] | null, group: readonly string[]) =>
  choices?.length === group.length && group.every((item) => choices.includes(item));

/** Any includes every value. Picking one starts a set, then individual choices toggle.
 * Removing the last or selecting them all takes the filter off. */
export function toggleChoice<T extends string>(
  all: readonly T[],
  selected: readonly T[] | null,
  value: T,
): readonly T[] | null {
  if (selected === null) return [value];
  const next = all.filter((item) => selected.includes(item) !== (item === value));
  return next.length === 0 || next.length === all.length ? null : next;
}

/** As the search reads them: an operator in lower case, its value in any case, quoted or not. */
const valueOf = (token: string) => token.slice(token.indexOf(":") + 1).replace(/^"(.*)"$/, "$1");
const outcomeOf = (token: string): readonly SearchOutcome[] | undefined => {
  if (token.startsWith("-outcome:") && valueOf(token).toLowerCase() === "notified")
    return NOT_NOTIFIED;
  return token.startsWith("outcome:") ? searchOutcomes(valueOf(token)) : undefined;
};
const stateOf = (token: string) =>
  token.startsWith("is:") ? searchStates(valueOf(token)) : undefined;
/** As the search reads it: `is:spam` or `-is:spam`, the value in any case, quoted or not. */
const spamOf = (token: string): boolean | undefined => {
  const negated = token.startsWith("-is:");
  if (!negated && !token.startsWith("is:")) return undefined;
  const value = token.slice(negated ? 4 : 3).toLowerCase();
  return value === "spam" || value === '"spam"' ? !negated : undefined;
};

export const NO_FILTERS: Filters = {
  from: null,
  to: null,
  after: null,
  before: null,
  attachment: false,
  state: null,
  outcome: null,
  spam: null,
};

/** The search tools' own tokens: runs of characters, where quotes keep spaces in a value. */
const tokensOf = (query: string) => query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
const FIELD = /^(from|to|after|before):(.+)$/;
/** A day as the search takes it: `YYYY-MM-DD`, and a day of the calendar. */
const isDay = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;
/** A value the sheet can show and write back: quoted whole, or with no quotes. */
const isPlain = (value: string) => !value.includes('"') || /^"[^"]*"$/.test(value);

/**
 * The filters a query holds, and the rest of it. The first token of each operator is its
 * filter. An operator given more than once, or a value the sheet cannot show (a day
 * not on the calendar, a value quoted in part), stays in the rest as typed, every copy
 * of it: a chip never holds one of several.
 */
export function readQuery(query: string): { filters: Filters; rest: string } {
  const filters: Filters = { ...NO_FILTERS };
  const rest: string[] = [];
  const tokens = tokensOf(query);
  const operatorOf = (token: string) =>
    token === "has:attachment"
      ? "attachment"
      : stateOf(token) !== undefined
        ? "state"
        : outcomeOf(token) !== undefined
          ? "outcome"
          : spamOf(token) !== undefined
            ? "spam"
            : (FIELD.exec(token)?.[1] ?? null);
  const counts = new Map<string, number>();
  for (const token of tokens) {
    const key = operatorOf(token);
    if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const token of tokens) {
    if ((counts.get(operatorOf(token) ?? "") ?? 0) > 1) {
      rest.push(token);
      continue;
    }
    const match = FIELD.exec(token);
    const operator = match?.[1] as "from" | "to" | "after" | "before" | undefined;
    const typed = match?.[2] ?? "";
    const value = isPlain(typed) ? typed.replace(/^"(.*)"$/, "$1") : "";
    const state = stateOf(token);
    const outcome = outcomeOf(token);
    const spam = spamOf(token);
    if (token === "has:attachment" && !filters.attachment) filters.attachment = true;
    else if (state !== undefined && filters.state === null) filters.state = state;
    else if (outcome !== undefined && filters.outcome === null) filters.outcome = outcome;
    else if (spam !== undefined && filters.spam === null) filters.spam = spam;
    else if (
      operator &&
      filters[operator] === null &&
      value !== "" &&
      ((operator !== "after" && operator !== "before") || isDay(value))
    )
      filters[operator] = value;
    else rest.push(token);
  }
  return { filters, rest: rest.join(" ") };
}

/** A value as one token: quoted when it holds a space; quotes in it cannot be written. */
function operatorToken(operator: string, value: string) {
  const clean = value.replaceAll('"', "").replace(/\s+/g, " ").trim();
  if (clean === "") return null;
  return /\s/.test(clean) ? `${operator}:"${clean}"` : `${operator}:${clean}`;
}

/** The query with these filters in place of the ones it had. */
export function writeQuery(rest: string, filters: Filters): string {
  const operators = [
    filters.from === null ? null : operatorToken("from", filters.from),
    filters.to === null ? null : operatorToken("to", filters.to),
    filters.after !== null && isDay(filters.after) ? `after:${filters.after}` : null,
    filters.before !== null && isDay(filters.before) ? `before:${filters.before}` : null,
    filters.attachment ? "has:attachment" : null,
    filters.state === null
      ? null
      : sameChoices(filters.state, TODO)
        ? "is:todo"
        : `is:${filters.state.join(",")}`,
    filters.outcome === null
      ? null
      : sameChoices(filters.outcome, NOT_NOTIFIED)
        ? "-outcome:notified"
        : `outcome:${filters.outcome.join(",")}`,
    filters.spam === null ? null : filters.spam ? "is:spam" : "-is:spam",
  ].filter((part): part is string => part !== null);
  return [rest.trim(), ...operators].filter((part) => part !== "").join(" ");
}

/**
 * The query of words typed in the search box beside these filters: a filter typed in
 * the box once (`x from:bob`) takes the place of the one set, rather than being
 * searched for as well.
 */
export function withTyped(text: string, filters: Filters): string {
  const typed = readQuery(text);
  const merged: Filters = {
    from: typed.filters.from ?? filters.from,
    to: typed.filters.to ?? filters.to,
    ...(typed.filters.after !== null || typed.filters.before !== null
      ? { after: typed.filters.after, before: typed.filters.before }
      : { after: filters.after, before: filters.before }),
    attachment: typed.filters.attachment || filters.attachment,
    state: typed.filters.state ?? filters.state,
    outcome: typed.filters.outcome ?? filters.outcome,
    spam: typed.filters.spam ?? filters.spam,
  };
  return writeQuery(typed.rest, merged);
}

export const hasFilters = (filters: Filters) =>
  filters.from !== null ||
  filters.to !== null ||
  filters.after !== null ||
  filters.before !== null ||
  filters.attachment ||
  filters.state !== null ||
  filters.outcome !== null ||
  filters.spam !== null;

/** A token the list reads: `is:<state>`, `is:spam`, `outcome:<result>` or
 * `-outcome:<result>`, the operator in lower case and its value in any case, quoted or
 * not, as `listFilterSql` in src/mail-read.ts takes them. */
const listToken = (token: string) => {
  const operator = /^(is|-?outcome):/.exec(token)?.[1];
  if (operator === undefined) return false;
  const value = valueOf(token);
  return operator === "is"
    ? searchStates(value) !== undefined || value.toLowerCase() === "spam"
    : searchOutcomes(value) !== undefined;
};

/**
 * Whether the list reads this query itself (docs/web-client.md, "One screen"): nothing,
 * or only the filters that select live mail and SMS by their own records, Status,
 * Outcome and Spam (`is:spam` alone; `-is:spam` keeps imported and sent mail too), each
 * as often as typed. Any word or other operator, or a quote the tokens leave over, is
 * the search's. It reads the tokens as the server's `listFilterSql` does, which
 * `test/web-mail.test.ts` compares.
 */
export function listReads(query: string): boolean {
  const tokens = tokensOf(query);
  return query.replace(/(?:[^\s"]+|"[^"]*")+/g, "").trim() === "" && tokens.every(listToken);
}

/** A repeated operator or a negated outcome can stay in the box instead of a chip.
 * Keep those tokens when editing SMS filters or switching from a mail search to SMS. */
export const smsQueryRest = (rest: string) => tokensOf(rest).filter(listToken).join(" ");

/** The filters SMS have: Status, Outcome and Spam; the rest are mail's alone. */
export const smsFilters = (filters: Filters): Filters => ({
  ...NO_FILTERS,
  state: filters.state,
  outcome: filters.outcome,
  spam: filters.spam === true ? true : null,
});

/** The UTC day `days` before `now`, as `after:` takes it. */
export function daysBefore(now: number, days: number): string {
  return new Date(now - days * 86_400_000).toISOString().slice(0, 10);
}
