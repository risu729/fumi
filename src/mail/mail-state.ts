// Whether anything is still owed on a live mail or an SMS (ADR 0017): `new` (nobody has
// decided), `kept` (something is still owed, with or without a note) or `done`. Only
// decisions are stored (migrations 0041, 0055); `new` is derived from the state start
// time, and setting `new` deletes the decision (amendment of 2026-12-18). Every caller of
// set_mail_state reports its own `actor`; the verified principal ID is stored beside it,
// because every Portal client shares one principal.
import * as v from "valibot";
import { IDENTITY_VERSION } from "../catalog/mail-identity.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";

export interface MailStateEnvironment {
  MAIL_CATALOG: D1Database;
}

export const MAIL_STATE_LIMITS = {
  ids: 50,
  note: 500,
  history: 10,
  copies: 10,
} as const;

export type StoredState = "kept" | "done";
export type StateValue = "new" | StoredState;

/** Names only fumi writes: the web client's buttons and the classifier. */
const RESERVED_ACTORS = new Set(["web", "model"]);
const ACTOR = /^[a-z][a-z0-9_-]{0,63}$/;
const MAIL_ID = /^mail_[a-zA-Z0-9-]{1,128}$/;
const SMS_ID = /^sms_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Control, direction and invisible characters (the set routing labels refuse) other than
// line breaks and tabs are refused, so a note shows as written.
const NOTE_FORBIDDEN =
  // oxlint-disable-next-line no-control-regex
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u202a-\u202e\u2066-\u2069\u00ad\u200b-\u200f\u2060-\u2064\ufeff\ufff9-\ufffb\u3164\u2028\u2029]/;

export const setMailStateSchema = v.strictObject({
  ids: v.pipe(
    v.array(v.pipe(v.string(), v.maxLength(200))),
    v.minLength(1),
    v.maxLength(MAIL_STATE_LIMITS.ids),
  ),
  state: v.picklist(["new", "kept", "done"]),
  expected_state: v.optional(v.picklist(["new", "kept", "done"])),
  actor: v.pipe(v.string(), v.regex(ACTOR)),
  note: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(MAIL_STATE_LIMITS.note))),
});
export type SetMailStateInput = v.InferOutput<typeof setMailStateSchema>;

export interface MailStateChange {
  at: string;
  from: StoredState | null;
  /** `new`: the decision was taken back. */
  to: StateValue;
  actor: string;
  note: string | null;
}
export interface MailState {
  value: StateValue;
  /** When the stored decision was made; null for `new`. */
  at: string | null;
  actor: string | null;
  note: string | null;
  changes: MailStateChange[];
}

/** A mail's state with the states of its other live copies (copy grouping). */
export interface MailStateWithCopies extends MailState {
  /** Other live originals of the same message, at most MAIL_STATE_LIMITS.copies. */
  copies: { id: string; value: StateValue | null }[];
  copies_truncated: boolean;
}

interface Item {
  rawKey: string;
  kind: "mail" | "sms";
  receivedAt: string;
}
interface StateRow {
  state: StoredState;
  changed_at: number;
  actor: string;
  note: string | null;
}

function db(env: MailStateEnvironment) {
  return env.MAIL_CATALOG.withSession("first-primary");
}

/** The state start time, or null before the administrator sets it. */
export async function stateStart(env: MailStateEnvironment): Promise<string | null> {
  const row = await db(env)
    .prepare("SELECT start_at FROM mail_state_start WHERE id=1")
    .first<{ start_at: string }>();
  return row?.start_at ?? null;
}

/** A live original's or an SMS's raw key; imported mail has no state. */
async function resolve(
  env: MailStateEnvironment,
  principal: MailPrincipal,
  id: string,
): Promise<Item> {
  if (MAIL_ID.test(id)) {
    const rows = (
      await db(env)
        .prepare(
          "SELECT raw_key,source_kind,received_at FROM archive_sources WHERE external_id=? LIMIT 2",
        )
        .bind(id.slice(5))
        .all<{ raw_key: string; source_kind: string; received_at: string | null }>()
    ).results;
    if (!rows.length) throw new MailReadError("message_not_found");
    if (rows.length > 1) throw new MailReadError("message_conflict");
    const row = rows[0]!;
    if (row.source_kind !== "email_routing") throw new MailReadError("not_live_mail");
    return { rawKey: row.raw_key, kind: "mail", receivedAt: row.received_at ?? "" };
  }
  if (SMS_ID.test(id)) {
    // Mail scopes grant no SMS (ADR 0010).
    if (!hasScope(principal, "sms:read")) throw new MailReadError("forbidden");
    const row = await db(env)
      .prepare("SELECT raw_key,received_at FROM sms_messages WHERE sms_id=?")
      .bind(id)
      .first<{ raw_key: string; received_at: string }>();
    if (!row) throw new MailReadError("sms_not_found");
    return { rawKey: row.raw_key, kind: "sms", receivedAt: row.received_at };
  }
  throw new MailReadError("invalid_id");
}

/** Whether an item nobody decided reads `new`: it was received at or after the start time. */
export function readsNew(receivedAt: string | null, start: string | null) {
  return start !== null && receivedAt !== null && receivedAt >= start;
}

function currentValue(row: StateRow | null, receivedAt: string, start: string | null) {
  if (row) return row.state;
  return readsNew(receivedAt, start) ? ("new" as const) : null;
}

export interface SetResult {
  id: string;
  state: StateValue | null;
  changed: boolean;
  error?: string;
}

/**
 * Sets `kept`, `done` or `new` (a decision taken back) on each ID. Each ID is one original: the same message delivered
 * to two fumi addresses is two originals, each marked on its own. A change is written
 * only while the item still holds the state that was read (and `expected_state`, when
 * given), so a concurrent decision is never overwritten.
 */
export async function setMailStates(
  env: MailStateEnvironment,
  principal: MailPrincipal,
  input: SetMailStateInput,
  options: { actor?: "web"; now?: () => number } = {},
): Promise<{ results: SetResult[] }> {
  if (!hasScope(principal, "mail:read") || !hasScope(principal, "mail:state"))
    throw new MailReadError("forbidden");
  const actor = options.actor ?? input.actor;
  if (options.actor === undefined && RESERVED_ACTORS.has(actor))
    throw new MailReadError("reserved_actor");
  const note = input.note ?? null;
  if (note !== null && NOTE_FORBIDDEN.test(note)) throw new MailReadError("invalid_note");
  const now = options.now ?? Date.now;
  const start = await stateStart(env);
  const results: SetResult[] = [];
  // Each ID is checked and written on its own, so one bad ID does not stop the rest.
  for (const id of new Set(input.ids)) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- At most 50 IDs; each write depends on its own read.
      results.push(await setOne(env, principal, id, input, actor, note, start, now));
    } catch (error) {
      if (!(error instanceof MailReadError)) throw error;
      results.push({ id, state: null, changed: false, error: error.code });
    }
  }
  return { results };
}

async function setOne(
  env: MailStateEnvironment,
  principal: MailPrincipal,
  id: string,
  input: SetMailStateInput,
  actor: string,
  note: string | null,
  start: string | null,
  now: () => number,
): Promise<SetResult> {
  const item = await resolve(env, principal, id);
  const row = await db(env)
    .prepare("SELECT state,changed_at,actor,note FROM mail_states WHERE raw_key=?")
    .bind(item.rawKey)
    .first<StateRow>();
  const current = currentValue(row, item.receivedAt, start);
  // expected_state "new" means "nobody has decided": no stored row, even before the
  // start time, when the item itself reads as null.
  const matches = input.expected_state === "new" ? row === null : input.expected_state === current;
  if (input.expected_state !== undefined && !matches)
    return { id, state: current, changed: false, error: "state_mismatch" };
  // Setting the state an item already has changes nothing, whatever the note, so the
  // actor that decided it stays recorded (ADR 0017 item 2). `new` on an item nobody
  // decided is the same.
  if (row ? row.state === input.state : input.state === "new")
    return { id, state: current, changed: false };
  const from = row?.state ?? null;
  // Taken after the reads, so a later write never carries an earlier time.
  const at = now();
  if (input.state === "new") {
    // Only an item that reads `new` with no decision can go back to it; one received
    // before the start time would have no state at all.
    if (!readsNew(item.receivedAt, start))
      return { id, state: current, changed: false, error: "before_start" };
    return takeBack(env, principal, id, item, row!, actor, note, start, at);
  }
  // The upsert changes a row only while it still holds the state read above; the
  // history row follows only when it did (changes() of the statement before it).
  const results = await db(env).batch([
    db(env)
      .prepare(
        `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
         SELECT ?1,?2,?3,?4,?5,?6,?7,?8 WHERE true
         ON CONFLICT(raw_key) DO UPDATE SET state=excluded.state,changed_at=excluded.changed_at,
           actor=excluded.actor,principal=excluded.principal,note=excluded.note
         WHERE ?9 IS NOT NULL AND mail_states.state=?9 AND mail_states.changed_at=?10`,
      )
      .bind(
        item.rawKey,
        item.kind,
        input.state,
        item.receivedAt,
        at,
        actor,
        principal.id,
        note,
        from,
        row?.changed_at ?? null,
      ),
    db(env)
      .prepare(
        `INSERT INTO mail_state_changes(raw_key,changed_at,from_state,to_state,actor,principal,note)
         SELECT ?,?,?,?,?,?,? WHERE changes()=1`,
      )
      .bind(item.rawKey, at, from, input.state, actor, principal.id, note),
  ]);
  if (results[0]!.meta.changes !== 1) {
    const latest = await db(env)
      .prepare("SELECT state,changed_at,actor,note FROM mail_states WHERE raw_key=?")
      .bind(item.rawKey)
      .first<StateRow>();
    return {
      id,
      state: currentValue(latest, item.receivedAt, start),
      changed: false,
      error: "state_mismatch",
    };
  }
  return { id, state: input.state, changed: true };
}

/**
 * Takes a decision back: deletes the item's row while it still holds the decision read,
 * and records the change to `new` in the history. The item then reads `new` again, or
 * no state when it was received before the start time.
 */
async function takeBack(
  env: MailStateEnvironment,
  principal: MailPrincipal,
  id: string,
  item: Item,
  row: StateRow,
  actor: string,
  note: string | null,
  start: string | null,
  at: number,
): Promise<SetResult> {
  const results = await db(env).batch([
    db(env)
      .prepare("DELETE FROM mail_states WHERE raw_key=? AND state=? AND changed_at=?")
      .bind(item.rawKey, row.state, row.changed_at),
    db(env)
      .prepare(
        `INSERT INTO mail_state_changes(raw_key,changed_at,from_state,to_state,actor,principal,note)
         SELECT ?,?,?,'new',?,?,? WHERE changes()=1`,
      )
      .bind(item.rawKey, at, row.state, actor, principal.id, note),
  ]);
  if (results[0]!.meta.changes !== 1) {
    const latest = await db(env)
      .prepare("SELECT state,changed_at,actor,note FROM mail_states WHERE raw_key=?")
      .bind(item.rawKey)
      .first<StateRow>();
    return {
      id,
      state: currentValue(latest, item.receivedAt, start),
      changed: false,
      error: "state_mismatch",
    };
  }
  return { id, state: "new", changed: true };
}

/**
 * The state of one item by its raw key, or null when it has none: imported mail, sent
 * mail, and live mail or SMS received before the state start time with no decision.
 */
export async function readMailState(
  env: MailStateEnvironment,
  rawKey: string,
  receivedAt: string | null,
): Promise<MailState | null> {
  const [row, start, changes] = await Promise.all([
    db(env)
      .prepare("SELECT state,changed_at,actor,note FROM mail_states WHERE raw_key=?")
      .bind(rawKey)
      .first<StateRow>(),
    stateStart(env),
    db(env)
      .prepare(
        `SELECT changed_at,from_state,to_state,actor,note FROM mail_state_changes
         WHERE raw_key=? ORDER BY changed_at DESC,id DESC LIMIT ?`,
      )
      .bind(rawKey, MAIL_STATE_LIMITS.history)
      .all<{
        changed_at: number;
        from_state: StoredState | null;
        to_state: StateValue;
        actor: string;
        note: string | null;
      }>(),
  ]);
  const value = currentValue(row, receivedAt ?? "", start);
  if (value === null) return null;
  return {
    value,
    at: row ? new Date(row.changed_at).toISOString() : null,
    actor: row?.actor ?? null,
    note: row?.note ?? null,
    changes: changes.results.map((c) => ({
      at: new Date(c.changed_at).toISOString(),
      from: c.from_state,
      to: c.to_state,
      actor: c.actor,
      note: c.note,
    })),
  };
}

/** The state of a `mail_` ID for read_email: null for imported mail and when it has none. */
export async function stateOfMail(
  env: MailStateEnvironment,
  id: string,
): Promise<MailStateWithCopies | null> {
  if (!MAIL_ID.test(id)) return null;
  const row = await db(env)
    .prepare(
      "SELECT raw_key,received_at FROM archive_sources WHERE external_id=? AND source_kind='email_routing' LIMIT 2",
    )
    .bind(id.slice(5))
    .all<{ raw_key: string; received_at: string | null }>();
  if (row.results.length !== 1) return null;
  const { raw_key: rawKey, received_at: receivedAt } = row.results[0]!;
  const [state, copies, start] = await Promise.all([
    readMailState(env, rawKey, receivedAt),
    // Other live originals that copy grouping links with this one, as collapsed reads link
    // them: current identity rows written for the SHA-256 of a present original.
    db(env)
      .prepare(
        `SELECT s.external_id,s.received_at,m.state,m.changed_at,m.actor,m.note
         FROM mail_identity a
         JOIN mail_identity b ON b.group_id=a.group_id AND b.raw_key<>a.raw_key
           AND b.identity_version=?2 AND b.status='complete'
         JOIN archive_sources s ON s.raw_key=b.raw_key AND s.source_kind='email_routing'
           AND s.raw_state='present' AND s.raw_sha256=b.raw_sha256
         JOIN archive_sources o ON o.raw_key=a.raw_key AND o.raw_state='present'
           AND o.raw_sha256=a.raw_sha256
         LEFT JOIN mail_states m ON m.raw_key=b.raw_key
         WHERE a.raw_key=?1 AND a.identity_version=?2 AND a.status='complete'
         ORDER BY COALESCE(s.received_at,''),s.external_id LIMIT ?3`,
      )
      .bind(rawKey, IDENTITY_VERSION, MAIL_STATE_LIMITS.copies + 1)
      .all<{
        external_id: string;
        received_at: string | null;
        state: StoredState | null;
        changed_at: number | null;
        actor: string | null;
        note: string | null;
      }>(),
    stateStart(env),
  ]);
  if (state === null) return null;
  return {
    ...state,
    copies: copies.results.slice(0, MAIL_STATE_LIMITS.copies).map((copy) => ({
      id: `mail_${copy.external_id}`,
      value: currentValue(
        copy.state === null
          ? null
          : {
              state: copy.state,
              changed_at: copy.changed_at!,
              actor: copy.actor!,
              note: copy.note,
            },
        copy.received_at ?? "",
        start,
      ),
    })),
    copies_truncated: copies.results.length > MAIL_STATE_LIMITS.copies,
  };
}

/** The state of an `sms_` ID for read_sms. */
export async function stateOfSms(env: MailStateEnvironment, id: string) {
  const row = await db(env)
    .prepare("SELECT raw_key,received_at FROM sms_messages WHERE sms_id=?")
    .bind(id)
    .first<{ raw_key: string; received_at: string }>();
  return row ? readMailState(env, row.raw_key, row.received_at) : null;
}

/**
 * stateOfMail and stateOfSms for read results: a failed state lookup gives null, so it
 * never fails the read of the message itself.
 */
export async function safeStateOfMail(env: MailStateEnvironment, id: string) {
  try {
    return await stateOfMail(env, id);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "mail_state_read_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return null;
  }
}

/** See safeStateOfMail. */
export async function safeStateOfSms(env: MailStateEnvironment, id: string) {
  try {
    return await stateOfSms(env, id);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "mail_state_read_failed",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return null;
  }
}
