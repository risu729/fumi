import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { Miniflare } from "miniflare";
import { chromium } from "playwright";
import {
  readBuiltWorker,
  syntheticAccess,
  syntheticAccessFront,
  syntheticTayori,
} from "./built-worker.mjs";

// Times the opening of synthetic mail with and without its remote images stored at receipt
// (docs/remote-image-timings.md). The built Worker runs in Miniflare behind a stand-in for
// Access, a synthetic sender answers every image after SENDER_DELAY_MS, and Chromium opens
// each mail in a fresh browser context, again in the same tab, and in a new tab. Prints one
// JSON summary. This is a measurement, not a test: CI does not run it.
const SENDER_DELAY_MS = Number(process.env["SENDER_DELAY_MS"] ?? 100);
/** An opening that never shows its images fails instead of waiting for ever. */
const OPEN_TIMEOUT_MS = 30_000;
const ROUNDS = Number(process.env["ROUNDS"] ?? 12);
const SIZES = [3, 22];
const IMAGE_HOST = "img.example.com";
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAHgAAAAcCAIAAAAlY+zJAAAAQ0lEQVR42u3QMQ0AAAgDsP1oQiSOccFBmlRBUz0ciALRohEtWrQF0aIRLVq0BdGiES1aNKJFI1q0aESLRrRo0Yj+YgFfciDGbO9/vgAAAABJRU5ErkJggg==",
  "base64",
);

const port = await new Promise((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});
const config = await readBuiltWorker();
const access = await syntheticAccess(
  config,
  { "user:synthetic": { scopes: ["mail:read"], fromAddresses: [] } },
  `https://mail.example.invalid:${port}`,
);
const asked = [];
const outboundService = {
  type: "fetcher",
  handler: async (request) => {
    if (new URL(request.url).host !== IMAGE_HOST) return access.outboundService.handler(request);
    asked.push(request.url);
    await new Promise((resolve) => setTimeout(resolve, SENDER_DELAY_MS));
    return new Response(image, { headers: { "Content-Type": "image/png" } });
  },
};
// The receipt Workflow's own functions in a second Worker over the same D1 and R2, so the
// stored case is planned, fetched and recorded as at receipt, without the scheduler.
const receipt = ".cloudflare/remote-image-receipt.js";
await promisify(execFile)("bun", [
  "build",
  "test/remote-image-receipt.ts",
  "--target",
  "browser",
  "--external",
  "cloudflare:workers",
  "--outfile",
  receipt,
]);
// A certificate of its own, whose key Chromium is told to trust. Chromium must not ignore
// certificate errors instead: it never writes a response from a connection with an error to
// its HTTP cache, so every later opening would miss.
const { stdout: pems } = await promisify(execFile)(
  "openssl",
  "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=synthetic -days 1 -keyout - -out -".split(
    " ",
  ),
);
const [httpsKey, httpsCert] = ["PRIVATE KEY", "CERTIFICATE"].map((label) =>
  pems
    .slice(pems.indexOf(`-----BEGIN ${label}`), pems.indexOf(`-----END ${label}`))
    .concat(`-----END ${label}-----\n`),
);
const spki = createHash("sha256")
  .update(createPublicKey(httpsKey).export({ type: "spki", format: "der" }))
  .digest("base64");
// Miniflare shares one D1 between Workers by its ID, which the build leaves out.
config.env["MAIL_CATALOG"].id = "synthetic-catalog";
const { MAIL_ARCHIVE, MAIL_CATALOG, API_ORIGIN } = config.env;
const worker = new Miniflare({
  host: "127.0.0.1",
  port,
  httpsKey,
  httpsCert,
  workers: [
    syntheticAccessFront(config, await access.token("synthetic")),
    { config, dev: { outboundService } },
    syntheticTayori(config),
    {
      config: {
        name: "synthetic-receipt",
        compatibilityDate: config.compatibilityDate,
        env: { MAIL_ARCHIVE, MAIL_CATALOG, API_ORIGIN },
        manifest: {
          mainModule: "receipt.js",
          modules: { "receipt.js": { type: "esm", contents: await readFile(receipt, "utf8") } },
        },
      },
      dev: { outboundService },
    },
  ],
});
await worker.ready;
const catalog = await worker.getD1Database("MAIL_CATALOG", config.name);
const archive = await worker.getR2Bucket("MAIL_ARCHIVE", config.name);
const receiptWorker = await worker.getWorker("synthetic-receipt");
for (const migration of await readD1Migrations("migrations"))
  // oxlint-disable-next-line no-await-in-loop -- Migrations must run in order.
  await catalog.batch(migration.queries.map((query) => catalog.prepare(query)));

/** One decided, non-spam live mail received now, with `count` image addresses of its own. */
async function insertMail(id, count) {
  const rawKey = `ingest/${id}/raw.eml`;
  const sha = "a".repeat(64);
  const images = Array.from(
    { length: count },
    (_, index) =>
      `<img src="https://${IMAGE_HOST}/${id}/${index}.png" width="120" height="28" alt="">`,
  );
  await archive.put(`synthetic/${id}/html`, `<!DOCTYPE html><body>${images.join("\n")}</body>`);
  await catalog.batch([
    catalog
      .prepare(
        `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,notify_events,observed_pass,observed_revision)
         VALUES('email_routing','ingress-v1',?1,?2,?2||'.receipt',?3,'present','missing',?4,1,0,0)`,
      )
      .bind(id, rawKey, new Date().toISOString(), sha),
    catalog
      .prepare(
        `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at)
         VALUES(?1,'mime-v1',?2,1,?3,'complete',?4,'[]',0,'synthetic/body-json',NULL,?5,?6,0)`,
      )
      .bind(
        rawKey,
        sha,
        id,
        JSON.stringify({
          subject: "Synthetic images",
          from: { name: "", address: "sender@example.invalid" },
          to: [{ name: "", address: "reader@example.invalid" }],
        }),
        `synthetic/${id}/html`,
        `synthetic/manifest/${id}`,
      ),
    catalog
      .prepare(
        `INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,spam,updated_at)
         VALUES(?,?,0,1,'complete',0,0)`,
      )
      .bind(rawKey, sha),
  ]);
  return rawKey;
}

/** Milliseconds from the navigation until every image is decoded and two frames are drawn. */
async function open(page, id, count) {
  const before = asked.length;
  const started = performance.now();
  await page.goto(`${access.origin}/m/mail_${id}`, { waitUntil: "commit" });
  const loaded = await page.evaluate(
    async ({ expected, timeout }) => {
      const images = await new Promise((resolve, reject) => {
        const look = () => {
          const mail = document.querySelector("iframe")?.contentDocument;
          const found = mail ? [...mail.images] : [];
          if (found.length === expected) resolve(found);
          else if (performance.now() > timeout) reject(new Error(`found ${found.length} images`));
          else requestAnimationFrame(look);
        };
        look();
      });
      await Promise.all(images.map((shown) => shown.decode()));
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      if (images.some((shown) => shown.naturalWidth !== 120)) throw new Error("image_not_shown");
      const entries = document
        .querySelector("iframe")
        .contentWindow.performance.getEntriesByType("resource")
        .filter((entry) => entry.name.includes("/image/"));
      return {
        cached: entries.filter((entry) => entry.transferSize === 0).length,
        protocols: [...new Set(entries.map((entry) => entry.nextHopProtocol))],
      };
    },
    { expected: count, timeout: OPEN_TIMEOUT_MS },
  );
  return { ms: performance.now() - started, ...loaded, sender: asked.length - before };
}

const executablePath = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"];
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  args: [
    "--host-resolver-rules=MAP * 127.0.0.1",
    "--no-proxy-server",
    `--ignore-certificate-errors-spki-list=${spki}`,
  ],
});
const cases = SIZES.flatMap((count) => [
  { count, stored: true },
  { count, stored: false },
]);
const results = cases.map((one) => ({ ...one, first: [], sameTab: [], newTab: [] }));
// Round 0 warms the Worker and the browser up and is discarded.
for (let round = 0; round <= ROUNDS; round++) {
  // Alternate the order, so neither case always follows the other.
  const order = round % 2 ? results : results.toReversed();
  for (const result of order) {
    const { count, stored } = result;
    const id = `images-${round}-${count}-${stored ? "stored" : "live"}`;
    /* oxlint-disable no-await-in-loop -- One opening at a time, as a person reads. */
    const rawKey = await insertMail(id, count);
    const before = asked.length;
    const answer = await receiptWorker.fetch("https://receipt.example.invalid/", {
      method: "POST",
      body: JSON.stringify({ rawKey, fetch: stored }),
    });
    const { planned, stored: kept } = await answer.json();
    assert.equal(planned, count);
    assert.equal(kept, stored ? count : 0);
    assert.equal(asked.length - before, stored ? count : 0);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const first = await open(page, id, count);
    const sameTab = await open(page, id, count);
    const fresh = await context.newPage();
    const newTab = await open(fresh, id, count);
    await context.close();
    /* oxlint-enable no-await-in-loop */
    if (round === 0) continue;
    result.first.push(first);
    result.sameTab.push(sameTab);
    result.newTab.push(newTab);
  }
}
const version = browser.version();
await browser.close();
await worker.dispose();

const ordered = (values) => values.toSorted((a, b) => a - b);
const median = (values) => {
  const sorted = ordered(values);
  const middle = sorted.length / 2;
  return Math.round((sorted[Math.ceil(middle) - 1] + sorted[Math.floor(middle)]) / 2);
};
const sum = (openings, field) => openings.reduce((total, opening) => total + opening[field], 0);
const summary = results.map((result) => ({
  images: result.count,
  stored: result.stored,
  ...Object.fromEntries(
    ["first", "sameTab", "newTab"].map((kind) => {
      const times = result[kind].map((opening) => opening.ms);
      return [
        kind,
        {
          median: median(times),
          max: Math.round(Math.max(...times)),
          browserCache: `${sum(result[kind], "cached")}/${result.count * ROUNDS}`,
          senderRequests: sum(result[kind], "sender"),
        },
      ];
    }),
  ),
}));
const protocols = [
  ...new Set(results.flatMap(({ first }) => first.flatMap((opening) => opening.protocols))),
];
const faster = SIZES.map((count) => {
  const [stored, live] = [true, false].map(
    (kept) => results.find((result) => result.count === count && result.stored === kept).first,
  );
  return { images: count, storedFaster: stored.filter((one, i) => one.ms < live[i].ms).length };
});
console.log(
  JSON.stringify(
    {
      rounds: ROUNDS,
      senderDelayMs: SENDER_DELAY_MS,
      chromium: version,
      protocols,
      summary,
      faster,
    },
    null,
    2,
  ),
);
