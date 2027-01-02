/// <reference types="vite/client" />
import { describe, expect, it, vi } from "vitest";
import { resolveGrant } from "../src/shared/auth.ts";
import {
  BoundedReadError,
  cancelStream,
  createDeadline,
  isEmptyBody as isEmptyWithin,
  readStreamBytes,
  withFallbackTimeout,
  withTimeout,
} from "../src/shared/bounded-io.ts";

const isEmptyBody = (request: Request, limits: { timeoutMs?: number; maxReads?: number } = {}) =>
  isEmptyWithin(request, { timeoutMs: 1000, maxReads: 8, ...limits });

const encode = (text: string) => new TextEncoder().encode(text);

function chunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("bounded-io shared stream and deadline utilities (#763)", () => {
  it("reads variable-size, zero-byte, and exact-size streams without doubling memory on nearly-full buffers", async () => {
    const variable = await readStreamBytes(
      chunkedStream([encode("hello "), encode("world"), encode("!")]),
      { maxBytes: 32, initialCapacity: 4 },
    );
    expect(new TextDecoder().decode(variable)).toBe("hello world!");

    // Nearly-full buffer (> 50%) returns zero-copy subarray; heavily over-allocated buffer trims.
    const nearlyFull = await readStreamBytes(chunkedStream([new Uint8Array(70)]), {
      maxBytes: 100,
      initialCapacity: 100,
    });
    expect(nearlyFull.byteLength).toBe(70);
    expect(nearlyFull.buffer.byteLength).toBe(100);

    const sparse = await readStreamBytes(chunkedStream([new Uint8Array(10)]), {
      maxBytes: 100,
      initialCapacity: 100,
    });
    expect(sparse.byteLength).toBe(10);
    expect(sparse.buffer.byteLength).toBe(10);

    // Zero-byte bounds (maxBytes: 0 and exactBytes: 0).
    expect((await readStreamBytes(chunkedStream([]), { maxBytes: 0 })).byteLength).toBe(0);
    expect(
      (await readStreamBytes(chunkedStream([]), { maxBytes: 0, exactBytes: 0 })).byteLength,
    ).toBe(0);
    await expect(
      readStreamBytes(chunkedStream([encode("a")]), { maxBytes: 0 }),
    ).rejects.toMatchObject({ code: "too_large" });

    const exact = await readStreamBytes(chunkedStream([encode("abc"), encode("def")]), {
      maxBytes: 16,
      exactBytes: 6,
    });
    expect(new TextDecoder().decode(exact)).toBe("abcdef");
    expect(exact.byteLength).toBe(6);
    expect(exact.buffer.byteLength).toBe(6);
  });

  it("enforces maxBytes, exactBytes overflow vs underflow, stalled empty chunks, timeout, shared deadline, and mid-stream abort", async () => {
    await expect(
      readStreamBytes(chunkedStream([encode("12345"), encode("6")]), { maxBytes: 5 }),
    ).rejects.toMatchObject({ code: "too_large" });

    // Underflow -> size_mismatch; overflow -> too_large.
    await expect(
      readStreamBytes(chunkedStream([encode("123")]), { maxBytes: 10, exactBytes: 5 }),
    ).rejects.toMatchObject({ code: "size_mismatch" });
    await expect(
      readStreamBytes(chunkedStream([encode("123456")]), { maxBytes: 10, exactBytes: 5 }),
    ).rejects.toMatchObject({ code: "too_large" });

    // Invalid exactBytes > maxBytes cancels stream before throwing.
    let cancelled = false;
    const cancelTracked = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      readStreamBytes(cancelTracked, { maxBytes: 4, exactBytes: 8 }),
    ).rejects.toMatchObject({ code: "too_large" });
    expect(cancelled).toBe(true);

    await expect(
      readStreamBytes(chunkedStream(Array.from({ length: 10 }, () => new Uint8Array(0))), {
        maxBytes: 16,
        maxEmptyChunks: 8,
      }),
    ).rejects.toMatchObject({ code: "stalled" });

    // Pre-aborted signal cancels stream immediately without reading.
    let preAbortedCancelled = false;
    const preAc = new AbortController();
    preAc.abort();
    await expect(
      readStreamBytes(
        new ReadableStream({
          cancel() {
            preAbortedCancelled = true;
          },
          pull() {
            throw new Error("should_not_pull");
          },
        }),
        { maxBytes: 16, signal: preAc.signal },
      ),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(preAbortedCancelled).toBe(true);

    // Mid-stream abort with stalled cancel() resolves promptly without hanging.
    const midAc = new AbortController();
    let reads = 0;
    const midPending = readStreamBytes(
      new ReadableStream({
        pull(controller) {
          if (reads++ === 0) {
            controller.enqueue(encode("hi"));
            return;
          }
          queueMicrotask(() => midAc.abort());
          return new Promise(() => undefined);
        },
        cancel() {
          return new Promise(() => undefined);
        },
      }),
      { maxBytes: 16, signal: midAc.signal },
    );
    await expect(midPending).rejects.toMatchObject({ code: "aborted" });

    vi.useFakeTimers();
    try {
      const pending = expect(
        readStreamBytes(
          new ReadableStream({
            pull() {
              return new Promise(() => undefined);
            },
          }),
          { maxBytes: 16, timeoutMs: 250 },
        ),
      ).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(251);
      await pending;

      // Shared deadline passed via options.deadline.
      const shared = createDeadline(150, () => new Error("shared_stream_deadline"));
      const sharedPending = expect(
        readStreamBytes(
          new ReadableStream({
            pull() {
              return new Promise(() => undefined);
            },
          }),
          { maxBytes: 16, deadline: shared.promise },
        ),
      ).rejects.toThrow("shared_stream_deadline");
      await vi.advanceTimersByTimeAsync(151);
      await sharedPending;
      shared.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("verifies empty HTTP bodies and rejects non-empty, used, locked, stalled, or timed-out streams", async () => {
    expect(await isEmptyBody(new Request("https://example.invalid/", { method: "POST" }))).toBe(
      true,
    );
    expect(
      await isEmptyBody(
        new Request("https://example.invalid/", {
          method: "POST",
          body: chunkedStream([new Uint8Array(0), new Uint8Array(0)]),
        }),
      ),
    ).toBe(true);
    expect(
      await isEmptyBody(
        new Request("https://example.invalid/", {
          method: "POST",
          body: chunkedStream([new Uint8Array(0), encode("x")]),
        }),
      ),
    ).toBe(false);
    expect(
      await isEmptyBody(
        new Request("https://example.invalid/", {
          method: "POST",
          body: chunkedStream(Array.from({ length: 10 }, () => new Uint8Array(0))),
        }),
        { maxReads: 8 },
      ),
    ).toBe(false);

    // Already consumed (bodyUsed) and locked bodies return false.
    const usedReq = new Request("https://example.invalid/", { method: "POST", body: "x" });
    await usedReq.text();
    expect(await isEmptyBody(usedReq)).toBe(false);

    const lockedReq = new Request("https://example.invalid/", {
      method: "POST",
      body: chunkedStream([]),
    });
    const lockReader = lockedReq.body!.getReader();
    try {
      expect(await isEmptyBody(lockedReq)).toBe(false);
    } finally {
      lockReader.releaseLock();
    }

    vi.useFakeTimers();
    try {
      const stalledReq = new Request("https://example.invalid/", {
        method: "POST",
        body: new ReadableStream({
          pull() {
            return new Promise(() => undefined);
          },
        }),
      });
      const resultPromise = isEmptyBody(stalledReq, { timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(101);
      expect(await resultPromise).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles withTimeout, withFallbackTimeout, createDeadline, and non-blocking cancelStream", async () => {
    expect(
      await withTimeout(Promise.resolve("ok"), 1000, () => new BoundedReadError("timeout")),
    ).toBe("ok");

    vi.useFakeTimers();
    try {
      const timedOut = expect(
        withTimeout(new Promise(() => undefined), 100, () => new Error("late")),
      ).rejects.toThrow("late");
      await vi.advanceTimersByTimeAsync(101);
      await timedOut;

      const fallbackPromise = withFallbackTimeout(
        new Promise<string>(() => undefined),
        100,
        () => "fallback",
      );
      await vi.advanceTimersByTimeAsync(101);
      expect(await fallbackPromise).toBe("fallback");

      let timeoutCalls = 0;
      const shared = createDeadline(100, () => {
        timeoutCalls++;
        return new Error("shared_expired");
      });
      expect(shared.expired()).toBe(false);
      await vi.advanceTimersByTimeAsync(101);
      expect(shared.expired()).toBe(true);
      await expect(shared.race(Promise.resolve("too_late"))).rejects.toThrow("shared_expired");
      // Post-expiration race() reuses the settled promise without calling onTimeout() again.
      expect(timeoutCalls).toBe(1);
      shared.dispose();
    } finally {
      vi.useRealTimers();
    }

    // cancelStream handles stalled, rejecting, and synchronously throwing cancel().
    await cancelStream({ cancel: () => new Promise(() => undefined) });
    await cancelStream({ cancel: () => Promise.reject(new Error("cancel_failed")) });
    await cancelStream({
      cancel() {
        throw new Error("sync_cancel_throw");
      },
    });
  });

  it("forbids ad-hoc getReader() loops outside src/shared/bounded-io.ts and allowlisted streaming parsers", () => {
    const sources = import.meta.glob<string>("../src/**/*.ts", {
      query: "?raw",
      import: "default",
      eager: true,
    });
    const allowlist = new Set([
      "../src/shared/bounded-io.ts",
      // Streaming DKIM canonicalizer operates incrementally on email chunks.
      "../src/security/dkim.ts",
    ]);
    const offenders = Object.entries(sources)
      .filter(([path, content]) => !allowlist.has(path) && /\.getReader\s*\(/.test(content))
      .map(([path]) => path)
      .sort();
    expect(offenders).toEqual([]);
  });
});

describe("resolveGrant single-slot deep-frozen memoization (#763)", () => {
  it("returns deep-frozen principals, rejects prototype keys, and clears cache on change/invalid/oversize input", () => {
    const grantsV1 = JSON.stringify({
      "user:alice": {
        scopes: ["mail:read"],
        fromAddresses: ["alice@example.invalid"],
        fromDomains: ["example.invalid"],
      },
    });
    const first = resolveGrant(grantsV1, "user:alice");
    const second = resolveGrant(grantsV1, "user:alice");
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(first).toEqual({
      id: "user:alice",
      scopes: ["mail:read"],
      fromAddresses: ["alice@example.invalid"],
      fromDomains: ["example.invalid"],
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first!.scopes)).toBe(true);
    expect(Object.isFrozen(first!.fromAddresses)).toBe(true);
    expect(Object.isFrozen(first!.fromDomains)).toBe(true);
    expect(() => {
      (first!.scopes as string[]).push("mail:send");
    }).toThrow(TypeError);
    expect(() => {
      (first!.fromAddresses as string[]).push("spoof@example.invalid");
    }).toThrow(TypeError);

    // Prototype keys never resolve.
    expect(resolveGrant(grantsV1, "__proto__")).toBeNull();
    expect(resolveGrant(grantsV1, "constructor")).toBeNull();
    expect(resolveGrant(grantsV1, "toString")).toBeNull();

    // Changing MAIL_GRANTS immediately invalidates and replaces the single cache slot.
    const grantsV2 = JSON.stringify({
      "user:bob": {
        scopes: ["mail:read"],
        fromAddresses: [],
      },
    });
    expect(resolveGrant(grantsV2, "user:alice")).toBeNull();
    expect(resolveGrant(grantsV2, "user:bob")).toEqual({
      id: "user:bob",
      scopes: ["mail:read"],
      fromAddresses: [],
    });

    // Invalid JSON, > 32_768 chars, and > 64 entries all return null and clear the cache.
    expect(resolveGrant("{broken", "user:bob")).toBeNull();
    expect(resolveGrant(" ".repeat(32_769), "user:bob")).toBeNull();
    const tooMany: Record<string, { scopes: string[]; fromAddresses: string[] }> = {};
    for (let i = 0; i < 65; i++)
      tooMany[`user:u${i}`] = { scopes: ["mail:read"], fromAddresses: [] };
    expect(resolveGrant(JSON.stringify(tooMany), "user:u0")).toBeNull();
  });
});
