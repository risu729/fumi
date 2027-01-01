// Shared Web Standards bounded-stream and deadline utilities (#763).
// Consolidates size-capped stream reads, non-blocking stream cancellation, empty-body
// assertions, and timer-cleaned deadlines so callers never duplicate getReader() loops.

export type BoundedReadCode = "too_large" | "size_mismatch" | "timeout" | "stalled" | "aborted";

export class BoundedReadError extends Error {
  readonly code: BoundedReadCode;

  constructor(code: BoundedReadCode, message = code) {
    super(message);
    this.name = "BoundedReadError";
    this.code = code;
  }
}

/**
 * Cancel a ReadableStream or reader without letting a stalled or synchronously throwing
 * underlying source extend the caller's deadline or mask a primary error.
 */
export async function cancelStream(
  target: { cancel(): Promise<unknown> } | null | undefined,
): Promise<void> {
  if (!target) return;
  try {
    await Promise.race([
      Promise.resolve(target.cancel()).catch(() => undefined),
      Promise.resolve(),
    ]);
  } catch {
    // Ignore synchronous cancellation failures during cleanup.
  }
}

export interface Deadline {
  readonly promise: Promise<never>;
  readonly expired: () => boolean;
  race<T>(operation: Promise<T>): Promise<T>;
  dispose(): void;
}

/**
 * Create a single shared deadline across multiple sequential operations, with guaranteed
 * timer cleanup via `dispose()`.
 */
export function createDeadline(ms: number, onTimeout: () => Error): Deadline {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isExpired = false;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      isExpired = true;
      reject(onTimeout());
    }, ms);
  });
  // Avoid unhandled rejection warnings when the caller finishes before the deadline or
  // races after expiration.
  void promise.catch(() => undefined);
  return {
    promise,
    expired: () => isExpired,
    race<T>(operation: Promise<T>): Promise<T> {
      if (isExpired) {
        void operation.catch(() => undefined);
        return promise;
      }
      return Promise.race([operation, promise]);
    },
    dispose() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

/** Run an async operation with a hard timeout and guaranteed timer cleanup. */
export async function withTimeout<T>(
  operation: Promise<T>,
  ms: number,
  onTimeout: () => Error,
): Promise<T> {
  const deadline = createDeadline(ms, onTimeout);
  try {
    return await deadline.race(operation);
  } finally {
    deadline.dispose();
  }
}

/** Run an async operation, resolving to `fallback` if it does not finish within `ms`. */
export async function withFallbackTimeout<T>(
  operation: Promise<T>,
  ms: number,
  fallback: () => T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback()), ms);
  });
  try {
    return await Promise.race([operation, late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface ReadStreamBytesOptions {
  /** Hard maximum bytes to read before aborting with `too_large`. */
  maxBytes: number;
  /**
   * Exact expected byte count (pre-allocates one fixed buffer and never grows it).
   * Throws `too_large` if the stream yields more than `exactBytes`, and `size_mismatch`
   * if EOF arrives before `exactBytes`.
   */
  exactBytes?: number;
  /** Hint for initial buffer allocation when `exactBytes` is omitted. */
  initialCapacity?: number;
  /** Optional per-call timeout in milliseconds (can be combined with a shared `deadline`). */
  timeoutMs?: number;
  /** Shared deadline promise across a larger operation. */
  deadline?: Promise<never>;
  /** External AbortSignal bounding the complete stream read. */
  signal?: AbortSignal;
  /** Reject with `stalled` if more than this many consecutive 0-byte chunks arrive. */
  maxEmptyChunks?: number;
}

/**
 * Read a `ReadableStream<Uint8Array>` into a single `Uint8Array<ArrayBuffer>` bounded by
 * byte cap, optional exact byte count, deadline/timeout, AbortSignal, and empty-chunk cap.
 * Guarantees timer/listener cleanup, non-blocking stream cancellation on incomplete exit,
 * and lock release.
 */
export async function readStreamBytes(
  stream: ReadableStream<Uint8Array>,
  options: ReadStreamBytesOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const { maxBytes, exactBytes, initialCapacity, timeoutMs, signal, maxEmptyChunks } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    await cancelStream(stream);
    throw new BoundedReadError("too_large");
  }
  if (
    exactBytes !== undefined &&
    (!Number.isSafeInteger(exactBytes) || exactBytes < 0 || exactBytes > maxBytes)
  ) {
    await cancelStream(stream);
    throw new BoundedReadError("too_large");
  }
  if (signal?.aborted) {
    await cancelStream(stream);
    throw new BoundedReadError("aborted");
  }

  const reader = stream.getReader();
  const ownedDeadline =
    timeoutMs !== undefined
      ? createDeadline(timeoutMs, () => new BoundedReadError("timeout"))
      : undefined;

  let onAbort: (() => void) | undefined;
  let abortedPromise: Promise<never> | undefined;
  if (signal) {
    abortedPromise = new Promise<never>((_, reject) => {
      onAbort = () => reject(new BoundedReadError("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    void abortedPromise.catch(() => undefined);
  }

  const racers: Promise<never>[] = [];
  if (ownedDeadline) racers.push(ownedDeadline.promise);
  if (options.deadline) racers.push(options.deadline);
  if (abortedPromise) racers.push(abortedPromise);

  let done = false;
  try {
    const initialSize =
      exactBytes !== undefined
        ? exactBytes
        : Math.min(maxBytes, initialCapacity && initialCapacity > 0 ? initialCapacity : 64 * 1024);
    let buffer = new Uint8Array(initialSize);
    let offset = 0;
    let emptyChunks = 0;

    while (true) {
      const next = racers.length ? Promise.race([reader.read(), ...racers]) : reader.read();
      // oxlint-disable-next-line no-await-in-loop -- Bounded sequential stream consumption.
      const chunk = await next;
      if (chunk.done) {
        done = true;
        break;
      }
      const len = chunk.value.byteLength;
      if (len === 0) {
        if (maxEmptyChunks !== undefined && ++emptyChunks > maxEmptyChunks)
          throw new BoundedReadError("stalled");
        continue;
      }
      emptyChunks = 0;
      if (exactBytes !== undefined) {
        if (len > exactBytes - offset) throw new BoundedReadError("too_large");
      } else {
        if (len > maxBytes - offset) throw new BoundedReadError("too_large");
        const needed = offset + len;
        if (needed > buffer.byteLength) {
          const grown = new Uint8Array(Math.min(maxBytes, Math.max(needed, buffer.byteLength * 2)));
          grown.set(buffer.subarray(0, offset));
          buffer = grown;
        }
      }
      buffer.set(chunk.value, offset);
      offset += len;
    }
    if (exactBytes !== undefined) {
      if (offset !== exactBytes) throw new BoundedReadError("size_mismatch");
      return buffer;
    }
    if (offset === 0) return new Uint8Array(0);
    if (offset === buffer.byteLength) return buffer;
    // Copy only when slack exceeds half the backing buffer; otherwise return a zero-copy
    // subarray so large (up to 25 MiB) downloads never double peak isolate memory.
    return offset < buffer.byteLength / 2 ? buffer.slice(0, offset) : buffer.subarray(0, offset);
  } finally {
    ownedDeadline?.dispose();
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    if (!done) await cancelStream(reader);
    reader.releaseLock();
  }
}

/**
 * Verify that an HTTP request carries no body bytes (handling streams that yield zero-byte
 * chunks before closing), bounded by elapsed time and chunk count.
 */
export async function isEmptyBody(
  request: Request,
  options: { timeoutMs?: number; maxReads?: number } = {},
): Promise<boolean> {
  if (!request.body) return true;
  if (request.bodyUsed || request.body.locked) return false;
  const timeoutMs = options.timeoutMs ?? 1000;
  const maxReads = options.maxReads ?? 8;
  const reader = request.body.getReader();
  const deadline = createDeadline(timeoutMs, () => new BoundedReadError("timeout"));
  let done = false;
  try {
    for (let reads = 0; reads < maxReads; reads++) {
      // oxlint-disable-next-line no-await-in-loop -- Reject the first byte; cap empty reads and total elapsed time.
      const part = await deadline.race(reader.read());
      if (part.done) {
        done = true;
        return true;
      }
      if (part.value.byteLength) return false;
    }
    return false;
  } catch {
    return false;
  } finally {
    deadline.dispose();
    if (!done) await cancelStream(reader);
    reader.releaseLock();
  }
}
