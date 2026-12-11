import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { Miniflare } from "miniflare";
import { chromium } from "playwright";
import {
  readBuiltWorker,
  syntheticAccess,
  syntheticAccessFront,
  syntheticVapid,
} from "./built-worker.mjs";

// Opens the built web client in Chromium at phone and laptop size, light and dark, with a
// synthetic Access identity. Chromium resolves the synthetic host name to Miniflare over
// local HTTPS, where a stand-in for Access adds the identity header in front of the built
// Worker. The browser sends its real Sec-Fetch-* and Origin headers, also for the service
// worker's script, and no other host is reachable. Fails on a script error, a Content
// Security Policy violation, a failed request or sideways scrolling, and writes the
// screenshots for a person to look at.
const screens = ".cloudflare/screens";
const sizes = {
  phone: { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true },
  laptop: { viewport: { width: 1440, height: 900 } },
};

const port = await new Promise((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});
const config = await readBuiltWorker();
const access = await syntheticAccess(
  config,
  { "user:synthetic": { scopes: ["mail:read", "mail:draft", "mail:send"], fromAddresses: [] } },
  `https://mail.example.invalid:${port}`,
);
// With the key pair the page shows its notification controls, which read D1.
config.env["WEB_PUSH_VAPID"] = { type: "text", value: await syntheticVapid() };
const worker = new Miniflare({
  host: "127.0.0.1",
  port,
  https: true,
  workers: [
    syntheticAccessFront(config, await access.token("synthetic")),
    { config, dev: { outboundService: access.outboundService } },
  ],
});
await worker.ready;
const catalog = await worker.getD1Database("MAIL_CATALOG", config.name);
for (const migration of await readD1Migrations("migrations"))
  // oxlint-disable-next-line no-await-in-loop -- Migrations must run in order.
  await catalog.batch(migration.queries.map((query) => catalog.prepare(query)));
// PLAYWRIGHT_CHROMIUM_EXECUTABLE names a Chromium that Playwright did not install itself.
const executablePath = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"];
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  args: [
    // Every host name resolves to this machine: the synthetic one reaches Miniflare, and
    // nothing else answers.
    "--host-resolver-rules=MAP * 127.0.0.1",
    "--no-proxy-server",
    // Miniflare's certificate is self-signed.
    "--ignore-certificate-errors",
  ],
});
async function visit(size, colorScheme) {
  const name = `home-${size}-${colorScheme}`;
  const context = await browser.newContext({ ...sizes[size], colorScheme, deviceScaleFactor: 2 });
  const problems = [];
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => problems.push(`error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("requestfailed", (request) => problems.push(`failed: ${request.url()}`));
  page.on("response", (response) => {
    if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`);
  });
  await page.goto(`${access.origin}/`);
  await page.getByText("user:synthetic").waitFor();
  // The button works only after React has taken over the server's HTML, and its click
  // calls a server function from the browser.
  const [called] = await Promise.all([
    page.waitForResponse((response) => response.url().includes("/api/web/fn/")),
    page.getByRole("button", { name: "Refresh" }).click(),
  ]);
  assert.equal(called.status(), 200, name);
  const registered = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return new URL(registration.active.scriptURL).pathname;
  });
  assert.equal(registered, "/sw.js", name);
  // The worker opens only pages of this origin, whatever path a push names.
  const [serviceWorker] = context.serviceWorkers();
  const pages = await serviceWorker.evaluate(() =>
    [
      "/m/1",
      "//evil.example/x",
      "/\\evil.example",
      "https://evil.example/",
      "javascript:alert(1)",
      `blob:${self.location.origin}/synthetic`,
      undefined,
    ].map((path) => new URL(pageOnThisOrigin(path)).pathname),
  );
  assert.deepEqual(pages, ["/m/1", "/", "/", "/", "/", "/", "/"], name);
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  assert.equal(sideways, false, `${name} scrolls sideways`);
  // Move the pointer away so the screenshot shows no hover state.
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${screens}/${name}.png` });
  // No device is registered, so there is nothing to test yet; this Chromium refuses the
  // permission, and the page says so instead of failing.
  assert.equal(
    await page.getByRole("button", { name: "Send a test notification" }).isDisabled(),
    true,
    name,
  );
  await page.getByRole("button", { name: "Allow notifications on this device" }).click();
  await page.getByText("Notifications are blocked for this site").waitFor();
  // A device registered elsewhere shows after "Refresh", and the test then reaches the
  // push service, which is the stand-in here and refuses.
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  await catalog
    .prepare(
      "INSERT INTO web_push_subscriptions (endpoint, principal_id, p256dh, auth, created_at) VALUES (?, 'user:synthetic', ?, ?, 1)",
    )
    .bind(
      "https://fcm.googleapis.com/fcm/send/synthetic",
      Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url"),
      Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"),
    )
    .run();
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByText("1 device registered.").waitFor();
  await page.getByRole("button", { name: "Send a test notification" }).click();
  await page.getByText("Sent to 0 of 1 devices.").waitFor();
  // An action reads the count again by itself.
  await catalog.prepare("DELETE FROM web_push_subscriptions").run();
  await page.getByRole("button", { name: "Send a test notification" }).click();
  await page.getByText("Sent to 0 of 0 devices.").waitFor();
  await page.getByText("0 devices registered.").waitFor();
  assert.deepEqual(problems, [], name);
  // When the page's data cannot be read again, the page says so and offers another try.
  await page.route("**/api/web/fn/**", (route) => route.abort());
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByText("The page could not be loaded.").waitFor();
  await page.unroute("**/api/web/fn/**");
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("user:synthetic").waitFor();
  problems.length = 0;
  await context.close();
  assert.deepEqual(problems, [], name);
  console.log(`${screens}/${name}.png`);
}

try {
  await mkdir(screens, { recursive: true });
  for (const size of Object.keys(sizes))
    for (const colorScheme of ["light", "dark"])
      // oxlint-disable-next-line no-await-in-loop -- One browser context at a time.
      await visit(size, colorScheme);
} finally {
  await browser.close();
  await worker.dispose();
}
