import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { imageKey, MAIL_IMAGE_LIMITS } from "../src/mail/mail-image.ts";
import {
  IMAGE_PREFETCH,
  planImagePrefetch,
  prefetchImages,
  receiptImage,
  recordRefusal,
  refusedImages,
  storedImageKey,
} from "../src/processing/mail-image-prefetch.ts";
import { clearMail, insertMail } from "./synthetic-live-mail.ts";

const gate = vi.hoisted(() => ({ load: true }));
// The real receipt gate stays closed until routing stores the spam boolean.
vi.mock("../src/mail/remote-image-gate.ts", () => ({ mayFetchAtReceipt: async () => gate.load }));

const settings = { ...env, API_ORIGIN: "https://mail.example.invalid" };
const received = Date.parse("2026-12-11T03:00:00.000Z");
const rawKey = "ingest/2026-12-11/synthetic-prefetch/raw.eml";
const png = (size = 12) => {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
  return bytes;
};
const address = (name: string) => `https://img.example.com/${name}.png`;

async function mail(names: string[], extra = "") {
  await env.MAIL_ARCHIVE.put(
    "synthetic/prefetch/html",
    `<p>${names.map((name) => `<img src="${address(name)}" alt="${name}">`).join("")}${extra}</p>`,
  );
  await insertMail(env.MAIL_CATALOG, "synthetic-prefetch", {
    bodyHtmlKey: "synthetic/prefetch/html",
  });
}

/** A fetch that serves each image address with `answer`, and records what it was asked. */
function sender(answer: (url: string) => Response = () => new Response(png())) {
  const asked: string[] = [];
  const fetch = (async (url: RequestInfo | URL) => {
    asked.push(String(url));
    return answer(String(url));
  }) as typeof globalThis.fetch;
  return { asked, fetch };
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  gate.load = true;
  await clearMail(env.MAIL_CATALOG);
  await env.MAIL_CATALOG.exec("DELETE FROM mail_remote_images");
});

describe("remote images fetched at receipt (ADR 0019)", () => {
  it("plans the keys the frame names, only for a new live mail that may load", async () => {
    await mail(["a", "b"], `<img src="${address("t")}" width="1" height="1">`);
    const keys = [await imageKey(address("a")), await imageKey(address("b"))];
    expect(await planImagePrefetch(settings, rawKey, received + 60_000)).toEqual({
      status: "planned",
      keys,
    });
    expect(
      await planImagePrefetch(settings, rawKey, received + IMAGE_PREFETCH.maxAgeMs + 1),
    ).toEqual({ status: "late", keys: [] });
    gate.load = false;
    expect(await planImagePrefetch(settings, rawKey, received)).toEqual({
      status: "held",
      keys: [],
    });
    gate.load = true;
    expect(await planImagePrefetch(settings, "ingest/absent/raw.eml", received)).toEqual({
      status: "skipped",
      keys: [],
    });
    // Recorded keys are not planned again.
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO mail_remote_images(raw_key,image_key,outcome,fetched_at) VALUES(?,?,'http_404',0)",
    )
      .bind(rawKey, keys[0])
      .run();
    expect((await planImagePrefetch(settings, rawKey, received)).keys).toEqual([keys[1]]);
  });

  it("plans nothing for imported mail", async () => {
    await env.MAIL_ARCHIVE.put("synthetic/prefetch/html", `<img src="${address("a")}">`);
    await insertMail(env.MAIL_CATALOG, "synthetic-prefetch", {
      bodyHtmlKey: "synthetic/prefetch/html",
      sourceKind: "gmail",
    });
    expect((await planImagePrefetch(settings, rawKey, received)).status).toBe("skipped");
  });

  it("stores each image once, records failures, and serves the route from them", async () => {
    await mail(["a", "b", "c"]);
    const [a, b, c] = await Promise.all(["a", "b", "c"].map((name) => imageKey(address(name))));
    const { asked, fetch } = sender((url) =>
      url.endsWith("/b.png") ? new Response(null, { status: 404 }) : new Response(png()),
    );
    expect(
      await prefetchImages(settings, rawKey, [a!, b!], { fetch, now: () => received + 1 }),
    ).toEqual({
      stored: 1,
      failed: 1,
      skipped: 0,
    });
    // A batch that runs past the window, or for a held mail, fetches nothing.
    expect(
      await prefetchImages(settings, rawKey, [c!], {
        fetch,
        now: () => received + IMAGE_PREFETCH.maxAgeMs + 1,
      }),
    ).toEqual({ stored: 0, failed: 0, skipped: 1 });
    gate.load = false;
    expect(await prefetchImages(settings, rawKey, [c!], { fetch, now: () => received })).toEqual({
      stored: 0,
      failed: 0,
      skipped: 1,
    });
    gate.load = true;
    // A retried step skips what is recorded; a key the mail does not name is skipped.
    expect(
      await prefetchImages(settings, rawKey, [a!, b!, "f".repeat(32)], {
        fetch,
        now: () => received + 2,
      }),
    ).toEqual({ stored: 0, failed: 0, skipped: 3 });
    expect(asked).toEqual([address("a"), address("b")]);
    const rows = await env.MAIL_CATALOG.prepare(
      "SELECT image_key,outcome,type,size FROM mail_remote_images ORDER BY outcome",
    ).all();
    expect(rows.results).toEqual([
      { image_key: b, outcome: "http_404", type: null, size: null },
      { image_key: a, outcome: "stored", type: "image/png", size: 12 },
    ]);
    const stored = await env.MAIL_ARCHIVE.get(storedImageKey(rawKey, a!));
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(png());

    expect((await receiptImage(env, rawKey, a!)).kind).toBe("stored");
    expect((await receiptImage(env, rawKey, b!)).kind).toBe("failed");
    expect((await receiptImage(env, rawKey, c!)).kind).toBe("fetch");
    await env.MAIL_ARCHIVE.delete(storedImageKey(rawKey, a!));
  });

  it("stops storing at the per-mail cap", async () => {
    const names = ["a", "b", "c", "d", "e"];
    await mail(names);
    const keys = await Promise.all(names.map((name) => imageKey(address(name))));
    const { fetch } = sender(() => new Response(png(MAIL_IMAGE_LIMITS.maxBytes - 16)));
    const counts = await prefetchImages(settings, rawKey, keys, { fetch, now: () => received });
    const fit = Math.floor(IMAGE_PREFETCH.mailBytes / (MAIL_IMAGE_LIMITS.maxBytes - 16));
    expect(counts).toEqual({ stored: fit, failed: names.length - fit, skipped: 0 });
    const capped = await env.MAIL_CATALOG.prepare(
      "SELECT COUNT(*) AS n FROM mail_remote_images WHERE outcome='mail_cap'",
    ).first<{ n: number }>();
    expect(capped?.n).toBe(names.length - fit);
    await Promise.all(keys.map((key) => env.MAIL_ARCHIVE.delete(storedImageKey(rawKey, key))));
  });

  it("keeps stored bytes over a refusal an opening recorded meanwhile", async () => {
    await mail(["a"]);
    const key = await imageKey(address("a"));
    const fetch = (async () => {
      await recordRefusal(settings, rawKey, key, address("a"), "http_403");
      return new Response(png());
    }) as typeof globalThis.fetch;
    expect(await refusedImages(settings, "mail_synthetic-prefetch")).toEqual(new Set());
    expect(
      await prefetchImages(settings, rawKey, [key], { fetch, now: () => received + 1 }),
    ).toEqual({ stored: 1, failed: 0, skipped: 0 });
    expect(await refusedImages(settings, "mail_synthetic-prefetch")).toEqual(new Set());
    expect((await receiptImage(settings, rawKey, key)).kind).toBe("stored");
    // A later refusal does not replace them either.
    await recordRefusal(settings, rawKey, key, address("a"), "http_403");
    expect(await refusedImages(settings, "mail_synthetic-prefetch")).toEqual(new Set());
    // Until R2 has deleted them: then the image is expired, and a refusal is kept.
    await env.MAIL_ARCHIVE.delete(storedImageKey(rawKey, key));
    expect((await receiptImage(settings, rawKey, key)).kind).toBe("expired");
    await recordRefusal(settings, rawKey, key, address("a"), "http_403", true);
    expect(await refusedImages(settings, "mail_synthetic-prefetch")).toEqual(new Set([key]));
    expect((await receiptImage(settings, rawKey, key)).kind).toBe("failed");
    // By its size and time, the gate still knows that the image was stored once.
    const row = await env.MAIL_CATALOG.prepare(
      "SELECT size,fetched_at FROM mail_remote_images",
    ).first();
    expect(row).toEqual({ size: 12, fetched_at: received + 1 });
  });

  it("serves an image stored between the two reads of an opening", async () => {
    await mail(["a"]);
    const key = await imageKey(address("a"));
    const { fetch } = sender();
    let reads = 0;
    const archive = new Proxy(env.MAIL_ARCHIVE, {
      get: (bucket, name) =>
        name === "get"
          ? async (object: string) => {
              if (object !== storedImageKey(rawKey, key) || reads++ > 0) return bucket.get(object);
              await prefetchImages(settings, rawKey, [key], { fetch, now: () => received + 1 });
              return null;
            }
          : Reflect.get(bucket, name),
    });
    expect((await receiptImage({ ...env, MAIL_ARCHIVE: archive }, rawKey, key)).kind).toBe(
      "stored",
    );
    await env.MAIL_ARCHIVE.delete(storedImageKey(rawKey, key));
  });
});
