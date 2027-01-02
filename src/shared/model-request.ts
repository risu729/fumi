/**
 * Shared, bounded building blocks for the optional Claude calls: bounded reads of
 * private R2 objects, the shared daily call budget and one structured-output
 * request to the fixed Anthropic origin. Used by routing classification
 * (`routing-policy.ts`) and link selection (`link-selection.ts`).
 *
 * Nothing here logs. Errors carry fixed messages, never a prompt, response or credential.
 */
import * as v from "valibot";
import { BoundedReadError, readStreamBytes } from "./bounded-io.ts";

const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";

const textBlockSchema = v.strictObject({ type: v.literal("text"), text: v.string() });
/** Models that think when a request sets no `thinking` (Claude Haiku 5.5, the 5-series
 * Opus and Sonnet, Fable) can put `thinking` or `redacted_thinking` blocks before the
 * answer. Their text is omitted by default, but the encrypted signature grows with it. */
const thinkingBlockSchema = v.object({ type: v.picklist(["thinking", "redacted_thinking"]) });
const responseSchema = v.object({
  stop_reason: v.literal("end_turn"),
  content: v.array(v.union([textBlockSchema, thinkingBlockSchema])),
});

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
}

export async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("Policy input unavailable"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

const MODEL_INPUT_LIMITS = {
  /** How long looking up and reading one object may take.
   * Choice: a small object in the same network; what is late is read again by a later try. */
  readMs: 5_000,
  /** Empty chunks read before a body counts as broken. Choice: a stream sends one at most. */
  emptyReads: 8,
  /** Bytes the buffer starts with. Choice: most bodies fit, and it grows. */
  startBytes: 64 * 1024,
} as const;

/** The object exists but its size, stream or deadline made it unreadable. */
export class BoundedObjectReadError extends Error {}
/** The object is over the limit, which reading it again cannot change. */
export class ObjectTooLargeError extends BoundedObjectReadError {}

/** Lookup and complete stream share one deadline; late R2 results are discarded. */
export async function boundedObjectText(bucket: R2Bucket, key: string, limit: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_INPUT_LIMITS.readMs);
  let finished = false;
  try {
    const pending = bucket.get(key);
    void pending
      .then((late) => {
        if (finished && controller.signal.aborted && late)
          void late.body.cancel().catch(() => undefined);
        return undefined;
      })
      .catch(() => undefined);
    const object = await abortable(pending, controller.signal);
    if (!object) return null;
    if (object.size > limit) {
      void object.body.cancel().catch(() => undefined);
      throw new ObjectTooLargeError("Policy input exceeds bound");
    }
    try {
      return { object, input: await boundedText(object.body, limit, controller.signal) };
    } catch {
      throw new BoundedObjectReadError("Policy input unavailable");
    }
  } finally {
    finished = true;
    clearTimeout(timer);
  }
}

/** Both the body and time limits apply to the complete stream, not just headers. */
export async function boundedText(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal,
) {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await readStreamBytes(stream, {
      maxBytes: limit,
      initialCapacity: Math.min(limit, MODEL_INPUT_LIMITS.startBytes),
      signal,
      maxEmptyChunks: MODEL_INPUT_LIMITS.emptyReads,
    });
  } catch (error) {
    if (error instanceof BoundedReadError) {
      if (error.code === "aborted") throw new Error("Policy input unavailable", { cause: error });
      if (error.code === "stalled") throw new Error("Policy input stalled", { cause: error });
      if (error.code === "too_large")
        throw new Error("Policy input exceeds bound", { cause: error });
    }
    throw error;
  }
  return {
    bytes,
    text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
  };
}

/**
 * Atomically reserve one call in the shared UTC-day budget (`routing_model_budget`).
 * Returns false once `maxCallsPerDay` calls are reserved for that day. A reserved
 * call stays spent, because an ambiguous provider request may have been billed; the one
 * exception is `returnModelCall`.
 */
export async function reserveModelCall(
  db: D1Database | D1DatabaseSession,
  now: number,
  maxCallsPerDay: number,
) {
  const budget = await db
    .prepare(`INSERT INTO routing_model_budget(utc_day,calls) VALUES (?,1)
      ON CONFLICT(utc_day) DO UPDATE SET calls=calls+1 WHERE calls<? RETURNING calls`)
    .bind(new Date(now).toISOString().slice(0, 10), maxCallsPerDay)
    .first();
  return !!budget;
}

/**
 * Give back a call that never reached Claude, because Cloudflare's credential binding
 * refused it first: only for its documented refusals.
 */
export async function returnModelCall(db: D1Database | D1DatabaseSession, now: number) {
  await db
    .prepare("UPDATE routing_model_budget SET calls=calls-1 WHERE utc_day=? AND calls>0")
    .bind(new Date(now).toISOString().slice(0, 10))
    .run();
}

/** Sends a request with the credential, which the caller never sees. */
export type ClaudeFetch = (
  url: string,
  init: RequestInit & { signal: AbortSignal },
) => Promise<Response>;

export interface StructuredOutputRequest {
  /** From `claudeFetch`, which adds the credential. */
  send: ClaudeFetch;
  model: string;
  maxTokens: number;
  system: string;
  /** The single user message. Callers put untrusted data here, never in `system`. */
  user: string;
  schema: Record<string, unknown>;
  /** Covers the request and the whole response body. */
  signal: AbortSignal;
  maxResponseBytes: number;
}

/**
 * Send one request without tools to the fixed Anthropic origin, with
 * `redirect: "manual"` and JSON-schema output. Returns the single text block of a
 * complete answer, read by block type after any thinking blocks, or `{ ok: false }` for an HTTP error or redirect (not followed).
 * Throws `ClaudeRefusedError` when the credential was refused, and otherwise on a network failure, timeout, oversized body, refusal, partial answer or
 * any other response shape.
 */
export async function requestStructuredOutput(
  request: StructuredOutputRequest,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const response = await request.send(ANTHROPIC_MESSAGES_URL, {
    method: "POST",
    redirect: "manual",
    signal: request.signal,
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: request.model,
      max_tokens: request.maxTokens,
      system: request.system,
      messages: [{ role: "user", content: request.user }],
      output_config: { format: { type: "json_schema", schema: request.schema } },
    }),
  });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  const wire = await boundedText(response.body, request.maxResponseBytes, request.signal);
  const parsed = v.parse(responseSchema, JSON.parse(wire.text) as unknown);
  const [answer, ...rest] = parsed.content.filter((block) => block.type === "text");
  if (!answer || rest.length > 0 || !("text" in answer))
    throw new Error("Unexpected model response");
  return { ok: true, text: answer.text };
}
