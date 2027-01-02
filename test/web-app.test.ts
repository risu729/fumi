import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleHttp } from "../src/http/http.ts";
import { digest } from "../src/extraction/attachment-conversion-io.ts";
import { imageKey } from "../src/mail/mail-image.ts";
import { clearImageMaps } from "../src/mail/mail-image-map.ts";
import { MAIL_PAGE_LIMITS } from "../src/mail/mail-resources.ts";
import { indexMailContent } from "../src/search/content-search.ts";
import { sendTestPush } from "../web/push.ts";
import {
  NO_FILTERS,
  daysBefore,
  readQuery,
  smsQueryRest,
  withTyped,
  writeQuery,
} from "../web/search-query.ts";
import { getSession } from "../web/session.ts";
import { suggestionsFor } from "../web/suggestions.ts";
import { newestFirst } from "../src/web/list-order.ts";
import { clearMail, insertMail, insertOutcome, insertSms } from "./synthetic-live-mail.ts";

// Whether a mail may load its remote images by itself; the spam boolean that decides it
// in production does not exist yet (ADR 0019 decision 5).
const gate = vi.hoisted(() => ({ load: true, expired: false }));
vi.mock("../src/mail/remote-image-gate.ts", () => ({
  mayLoadRemoteImages: async () => gate.load,
  storedImagesExpired: async () => gate.expired,
}));

const origin = "https://mail.example.invalid";
const issuer = "https://synthetic.cloudflareaccess.com";
// An Access subject is not chosen by a sender, but the page must not trust it either.
const hostile = `x"'<img/src=x/onerror=alert(1)></script><script>alert(2)</script>&amp;`;
const files: Record<string, string> = {
  "/assets/app-synthetic.css": "text/css",
  "/sw.js": "text/javascript",
  "/manifest.webmanifest": "application/manifest+json",
};
const requested: string[] = [];
const settings = {
  ...env,
  API_ORIGIN: origin,
  ACCESS_ISSUER: issuer,
  ACCESS_AUDIENCE: "synthetic-app",
  MAIL_GRANTS: JSON.stringify({
    "user:reader": { scopes: ["mail:read"], fromAddresses: [] },
    "user:importer": { scopes: ["mail:import"], fromAddresses: [] },
    [`user:${hostile}`]: { scopes: ["mail:read"], fromAddresses: [] },
  }),
  ASSETS: {
    async fetch(request: Request) {
      const { pathname } = new URL(request.url);
      requested.push(pathname);
      const type = files[pathname];
      return type
        ? new Response("synthetic file", { headers: { "content-type": type } })
        : new Response(null, { status: 404 });
    },
  },
} as unknown as Env;

const tokens: Record<string, string> = {};
let jwks: { mockRestore(): void };
beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  const keys = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(keys.publicKey);
  jwk.kid = "synthetic-key";
  jwks = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url) !== `${issuer}/cdn-cgi/access/certs`) throw new Error("Unexpected network");
    return Response.json({ keys: [jwk] });
  });
  await Promise.all(
    ["reader", "importer", hostile].map(async (sub) => {
      tokens[sub] = await new SignJWT({ type: "app", sub })
        .setProtectedHeader({ alg: "RS256", kid: "synthetic-key" })
        .setIssuer(issuer)
        .setAudience("synthetic-app")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(keys.privateKey);
    }),
  );
  // Every migration and an RSA key pair: on a CI runner shared with the check, build and
  // artifact tasks that `mise run ci` runs beside the tests, this took over the default
  // 10 s once ([run](https://github.com/risu729/fumi/actions/runs/48869692359)).
}, 30_000);
afterAll(() => jwks.mockRestore());

type Sent = {
  method?: string;
  as?: string;
  headers?: Record<string, string>;
  host?: string;
  with?: Partial<Env>;
  body?: string;
};
async function send(path: string, sent: Sent = {}) {
  const headers = new Headers(sent.headers);
  if (sent.as) headers.set("cf-access-jwt-assertion", tokens[sent.as]!);
  const response = await handleHttp(
    new Request((sent.host ?? origin) + path, {
      method: sent.method ?? "GET",
      headers,
      ...(sent.body === undefined ? {} : { body: sent.body }),
    }),
    { ...settings, ...sent.with },
  );
  return { response, text: await response.text() };
}
const scriptCall = {
  "sec-fetch-site": "same-origin",
  "sec-fetch-dest": "empty",
  "x-requested-with": "XMLHttpRequest",
};

/**
 * A page's text as a screen reader gets it: the text nodes, without icons, scripts and
 * styles. Read with the runtime's HTML parser; character references stay as written.
 */
async function spoken(html: string): Promise<string> {
  const shown = await new HTMLRewriter()
    .on("svg, script, style", {
      element(element) {
        element.remove();
      },
    })
    .transform(new Response(html))
    .text();
  let text = "";
  await new HTMLRewriter()
    .onDocument({
      text(chunk) {
        text += chunk.text;
      },
    })
    .transform(new Response(shown))
    .arrayBuffer();
  return text;
}

/**
 * The level each part of a row is drawn in, so that the sender, the subject and the note or
 * the preview never look alike (ADR 0030): the classes of the sender and the subject, the
 * colour of the preview and of the note where there is one, and the state it is marked with.
 */
function levels(html: string, id: string) {
  const row = new RegExp(`<li data-mail="mail_synthetic-${id}".*?</li>`, "s").exec(html)![0];
  const [, line, subject, preview] =
    /<span class="flex [^"]*?(text-\w+)"><span class="min-w-0 flex-1 truncate"><span class="([^"]*)">[^<]*<\/span>(<span>)?/.exec(
      row,
    )!;
  return [
    /text-\[15px\] leading-5 ([^"]*)">/.exec(row)![1]!.trim(),
    subject,
    preview ? line : null,
    /<span class="block truncate [^"]*?(text-\w+)">/.exec(row)?.[1] ?? null,
    ["Kept", "Done"].filter((mark) => row.includes(`title="${mark}"`)),
  ];
}

describe("web client", () => {
  it("requires the Access JWT for pages and files, and asks ASSETS only after it", async () => {
    const paths = ["/", "/m/x", "/assets/app-synthetic.css", "/sw.js", "/MCP", "//mcp"];
    const answers = await Promise.all(paths.map(async (path) => send(path)));
    for (const [index, { response, text }] of answers.entries()) {
      expect([paths[index], response.status, text]).toEqual([
        paths[index],
        401,
        '{"error":{"code":"authentication_required"}}',
      ]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
    const other = await send("/", { as: "reader", host: "https://other.example.invalid" });
    expect(other.response.status).toBe(403);
    const foreign = await send("/", { as: "reader", headers: { origin: "https://evil.example" } });
    expect(foreign.text).toBe('{"error":{"code":"origin_not_allowed"}}');
    expect(requested).toEqual([]);
  });

  it("renders the page on the Worker with a nonce policy and escaped text", async () => {
    const { response, text } = await send("/settings", { as: hostile });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const policy = response.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([A-Za-z0-9+/=]{24})' 'strict-dynamic';/.exec(policy)?.[1];
    expect(nonce).toBeDefined();
    expect(policy).toBe(
      [
        "default-src 'none'",
        `script-src 'nonce-${nonce}' 'strict-dynamic'`,
        "style-src 'self'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self'",
        "frame-src 'self'",
        "manifest-src 'self'",
        "worker-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
    );

    // Every script tag carries this response's nonce, and none comes from the subject.
    const scripts = [...text.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) expect(script).toContain(`nonce="${nonce}"`);
    expect(text).not.toContain("<img/src=x");
    expect(text).not.toContain("<script>alert(2)");
    expect(text).toContain("Signed in through Cloudflare Access");
    // One tag for each colour scheme.
    expect(text.match(/<meta name="theme-color"/g)).toHaveLength(2);
    expect(text).toContain("user:x&quot;&#x27;&lt;img/src=x/onerror=alert(1)&gt;");

    const again = await send("/settings", { as: "reader" });
    expect(again.response.headers.get("content-security-policy")).not.toBe(policy);
    expect(again.text).toContain("user:reader");
  });

  it("shows SMS in the list and on their page as text", async () => {
    await clearMail(env.MAIL_CATALOG);
    const markup = '"><img/src=x/onerror=alert(1)><script>alert(2)</script>';
    await insertMail(env.MAIL_CATALOG, "synthetic-beside", {
      receivedAt: "2026-12-11T05:00:00.000Z",
    });
    expect((await send("/mail?type=sms", { as: "reader" })).text).toContain("No SMS.");
    const [sms] = await insertSms(env.MAIL_CATALOG, [
      {
        // A minute ago: a code with no stated lifetime is shown for 30 minutes.
        at: new Date(Date.now() - 60_000).toISOString(),
        sender: `Bank${markup}`,
        body: `Your verification code is 482913. ${markup}`,
        line: "+817000000000",
      },
    ]);
    await insertOutcome(env.MAIL_CATALOG, sms!.rawKey, {
      state: "ignored",
      failureCode: "model_policy_exclusion",
    });
    const { response, text } = await send("/mail", { as: "reader" });
    expect(response.status).toBe(200);
    const row = new RegExp(`<li data-mail="${sms!.id}".*?</li>`, "s").exec(text)![0];
    // The row opens the SMS's page; its sender opens no sheet, and the link says it.
    expect(row).toContain(`href="/sms/${sms!.id}"`);
    // Its time (a minute ago) as the list writes it, such as "12 Dec 2026, 05:59".
    expect(row).toContain(
      '<span class="sr-only">SMS from Bank&quot;&gt;&lt;img/src=x/onerror=alert(1)&gt;&lt;script&gt;alert(2)&lt;/script&gt;, ',
    );
    expect(row).toMatch(
      /&lt;\/script&gt;, \d{1,2} \w{3} \d{4}, \d{2}:\d{2}, Not notified · policy exclusion: <\/span>/,
    );
    expect(row).toContain(">SMS</span>");
    expect(text).not.toContain("<img/src=x");
    expect(text).not.toContain("<script>alert");
    // Mail around it stays a mail's row.
    expect(text).toContain('href="/m/mail_synthetic-beside"');
    // A sign-in that may not read mail may read no SMS.
    expect((await send(`/sms/${sms!.id}`, { as: "importer" })).text).toContain(
      "This sign-in may not read SMS.",
    );
    // Each kind alone, with a cross that takes it off; any other value shows both.
    const smsOnly = await send("/mail?type=sms", { as: "reader" });
    expect(smsOnly.text).toContain(sms!.id);
    expect(smsOnly.text).not.toContain("mail_synthetic-beside");
    expect(smsOnly.text).toContain('aria-label="Take off SMS"');
    const mailAlone = await send("/mail?type=mail", { as: "reader" });
    expect(mailAlone.text).not.toContain(sms!.id);
    expect(mailAlone.text).toContain("mail_synthetic-beside");
    expect(mailAlone.text).toContain('aria-label="Take off Mail"');
    const both = await send("/mail?type=synthetic", { as: "reader" });
    expect(both.text).toContain(sms!.id);
    expect(both.text).not.toContain('aria-label="Take off ');
    // With "Not notified" too, both are in force, and nothing else stands there.
    const twice = await send(`/mail?q=${encodeURIComponent("-outcome:notified")}&type=sms`, {
      as: "reader",
    });
    expect(twice.text).toContain(sms!.id);
    const inForce = /<ul aria-label="Conditions"[^]*?<\/ul>/.exec(twice.text)![0];
    expect([...inForce.matchAll(/aria-label="([^"]*)"/g)].map(([, label]) => label)).toEqual([
      "Conditions",
      "Change SMS",
      "Take off SMS",
      "Change Not notified",
      "Take off Not notified",
    ]);
    // The list's address from before it and the search became one screen leads there.
    const legacy = await send("/?show=not-notified&type=sms", { as: "reader" });
    expect(legacy.response.status).toBe(307);
    expect(legacy.response.headers.get("location")).toBe("/mail?type=sms&q=-outcome%3Anotified");
    // Words with SMS alone: the search finds mail alone.
    expect((await send("/mail?q=needle&type=sms", { as: "reader" })).text).toContain(
      "SMS are found by State and Handling alone.",
    );
    // The page: the sender, the line, the outcome, the code and the whole text, as text.
    const page = await send(`/sms/${sms!.id}`, { as: "reader" });
    expect(page.response.status).toBe(200);
    expect(page.text).toContain('<span class="sr-only">SMS from </span>Bank&quot;&gt;&lt;img');
    expect(page.text).toContain('<span class="text-faint">To </span>+817000000000');
    expect(page.text).toContain("Your verification code is 482913. &quot;&gt;&lt;img");
    expect(page.text).toContain('aria-label="Copy code 482913"');
    // Its ID stands behind More, which only a script opens.
    expect(page.text).toContain('aria-label="More"');
    expect(page.text).not.toContain("<img/src=x");
    expect(page.text).not.toContain("<script>alert");
    expect((await send(`/sms/sms_${crypto.randomUUID()}`, { as: "reader" })).text).toContain(
      "There is no such SMS.",
    );
  });

  it("renders the mail list on the Worker, a mail's own text only as text", async () => {
    await clearMail(env.MAIL_CATALOG);
    const markup = '"><img/src=x/onerror=alert(1)><script>alert(2)</script>';
    await insertMail(env.MAIL_CATALOG, "synthetic-hostile", {
      receivedAt: "2026-12-11T06:30:00.000Z",
      metadata: {
        subject: `Subject ${markup}`,
        from: { name: `Sender ${markup}`, address: "sender@example.invalid" },
        to: [{ name: "", address: `to${markup}@example.invalid` }],
      },
      preview: `Preview ${markup} </script><script>alert(3)</script>`,
      // The extractor writes letters and digits; the page does not rely on it.
      code: {
        value: `482913${markup}`,
        display: `482913${markup}`,
        expiresAt: Date.now() + 60 * 60_000,
      },
    });
    const plain = await insertMail(env.MAIL_CATALOG, "synthetic-plain", {
      receivedAt: "2026-12-11T06:00:00.000Z",
      metadata: {
        subject: "Synthetic subject",
        from: { name: "", address: "plain@example.invalid" },
        to: [{ name: "", address: "service@example.invalid" }],
      },
      preview: "Your sign-in code is L-236213.",
      code: { value: "236213", display: "L-236213", expiresAt: Date.now() + 60 * 60_000 },
    });
    await insertOutcome(env.MAIL_CATALOG, plain, {
      state: "complete",
      notification: {
        state: "handled",
        ruleId: "synthetic-alerts",
        category: "security",
        evidence: "static_rule",
      },
    });
    // One mail for each other wording of the outcome line.
    const outcomes: Parameters<typeof insertOutcome>[2][] = [
      { state: "complete", owner: { id: "synthetic-owner", state: "handled" } },
      { state: "held", failureCode: "body_not_supported" },
      { state: "ignored", failureCode: "static_rule" },
      { state: "ignored", failureCode: "model_policy_exclusion" },
      { state: "waiting", failureCode: "notification_pending" },
      { state: "dead", failureCode: "notification_pending" },
      // Marked as spam (ADR 0021 decision 4): by the classifier, and by a rule.
      { state: "ignored", failureCode: "model_spam", outcome: "ignore", spam: 1 },
      {
        state: "ignored",
        failureCode: "static_rule",
        ruleId: "synthetic-spam",
        outcome: "ignore",
        spam: 1,
      },
    ];
    for (const [index, outcome] of outcomes.entries())
      // oxlint-disable-next-line no-await-in-loop -- A handful of rows in a fixed order.
      await insertOutcome(
        env.MAIL_CATALOG,
        // oxlint-disable-next-line no-await-in-loop -- As above.
        await insertMail(env.MAIL_CATALOG, `synthetic-outcome-${index}`, {
          receivedAt: `2026-12-11T05:0${index}:00.000Z`,
        }),
        outcome,
      );
    const { response, text } = await send("/mail", { as: "reader" });
    expect(response.status).toBe(200);
    const nonce = /'nonce-([^']+)'/.exec(response.headers.get("content-security-policy")!)![1];
    // The mail's text is in the HTML and in the data React reads, never as markup.
    expect(text).not.toContain("<img/src=x");
    expect(text).not.toContain("<script>alert(");
    for (const script of text.matchAll(/<script\b[^>]*>/gi))
      expect(script[0]).toContain(`nonce="${nonce}"`);
    expect(text).toContain("Sender &quot;&gt;&lt;img/src=x/onerror=alert(1)&gt;");
    // No state is kept yet, so nothing is owed on a mail and nothing marks it.
    expect(levels(text, "plain")).toEqual(["", "text-muted", "text-faint", null, []]);
    // Newest first, with each field.
    expect(text.indexOf("Sender &quot;")).toBeLessThan(text.indexOf("plain@example.invalid"));
    for (const shown of ["Synthetic subject", "Your sign-in code is L-236213."])
      expect(text).toContain(shown);
    // The top of the list is the search box, a form that works without the page's
    // script; its heading is for a screen reader.
    expect(text).toContain('action="/mail" method="get"');
    expect(text).toContain('aria-label="Search mail"');
    expect(text).toContain("data-pull");
    expect(text).toContain('<h1 class="sr-only">All mail</h1>');
    // Each day of the list has its heading.
    expect(text).toMatch(/<h2 [^>]*>11 Dec(?: 2026)?<\/h2>/);
    // How fumi handled each mail: one icon, whose words, with why, are its tooltip and part
    // of what the link says.
    const row = (id: string) =>
      new RegExp(`<li data-mail="mail_synthetic-${id}".*?</li>`, "s").exec(text)![0];
    for (const [id, words, tone, icon] of [
      ["plain", "Notified · security", "text-text", "bell"],
      ["outcome-0", "Handled by · synthetic-owner", "text-text", "user-check"],
      ["outcome-1", "Undecided · body not supported", "text-warn", "circle-pause"],
      // Left alone or ignored: nobody was told. A rule whose ID was not kept.
      ["outcome-2", "Not notified · Rule", "text-faint", "bell-off"],
      ["outcome-3", "Not notified · policy exclusion", "text-faint", "bell-off"],
      ["outcome-4", "Pending · notification pending", "text-faint", "clock"],
      ["outcome-5", "Failed", "text-warn", "triangle-alert"],
      ["outcome-6", "Spam", "text-warn", "shield-alert"],
      ["outcome-7", "Spam · synthetic spam", "text-warn", "shield-alert"],
    ] as const) {
      const html = row(id);
      const [, title, colour, names] =
        /<span aria-hidden="true" title="([^"]+)" class="shrink-0 ([^"]+)"><svg\b[^>]*\bclass="lucide ([^"]*)"/.exec(
          html,
        )!;
      expect([title, colour]).toEqual([words, tone]);
      expect(names!.split(" ")).toContain(`lucide-${icon}`);
      expect(html).toContain(`, ${words}: </span>`);
      // One link, and nothing else to press.
      expect(html.match(/<a\b/g)).toHaveLength(1);
      expect(html).not.toContain("<button");
    }
    // The mail's page tells left from ignored.
    const pages = await Promise.all(
      ["outcome-2", "outcome-3"].map((id) => send(`/m/mail_synthetic-${id}`, { as: "reader" })),
    );
    for (const [index, word, icon] of [
      [0, "Ignored", "eye-off"],
      [1, "Left", "bell-off"],
    ] as const)
      expect(pages[index]!.text).toMatch(
        new RegExp(`class="lucide [^"]*lucide-${icon} [^>]*>.*?</svg>.*?>${word}</span>`, "s"),
      );
    // The recipient is on the mail's page, not on the row.
    expect(await spoken(row("plain"))).not.toContain("service@example.invalid");
    // The request carries no time zone here, so times are UTC. The day is the heading's.
    expect(row("plain")).toMatch(
      /<time dateTime="2026-12-11T06:00:00.000Z" title="11 Dec 2026, 06:00"[^>]*>06:00<\/time>/,
    );
    // The link says whose mail it is and when it came, as the line below it shows them.
    expect(row("plain")).toContain(
      '<span class="sr-only">plain@example.invalid, 11 Dec 2026, 06:00, Notified · security: </span>',
    );

    // The list narrowed to what was not notified (-outcome:notified, which the list reads
    // itself) shows it with a cross, which takes the narrowing off; the whole list shows none.
    const cross = 'aria-label="Take off Not notified"';
    expect(text).not.toContain(cross);
    const narrowed = await send(`/mail?q=${encodeURIComponent("-outcome:notified")}`, {
      as: "reader",
    });
    expect(narrowed.response.status).toBe(200);
    expect(narrowed.text).toContain(cross);
    expect(await spoken(narrowed.text)).toContain("body not supported");
    expect(narrowed.text).not.toContain('title="Notified');
    // The address of the list from before keeps working, and any other value of it shows
    // all of the list.
    expect((await send("/?show=not-notified", { as: "reader" })).response.status).toBe(307);
    expect((await send("/?show=synthetic", { as: "reader" })).text).not.toContain(cross);
    const inherited = await Promise.all(
      ["constructor", "toString", "__proto__"].map((name) =>
        send(`/?show=${name}`, { as: "reader" }),
      ),
    );
    expect(inherited.map((each) => each.response.status)).toEqual([200, 200, 200]);

    // A position this list did not give out, and a sign-in that cannot read mail.
    const gone = await send("/mail?before=synthetic", { as: "reader" });
    expect(gone.response.status).toBe(200);
    expect(gone.text).toContain("This part of the list is no longer available.");
    expect(gone.text).not.toContain("Synthetic subject");
    const limited = await send("/mail", { as: "importer" });
    expect(limited.text).toContain("This sign-in may not read mail.");
    expect(limited.text).not.toContain("Synthetic subject");

    // When the catalog cannot be read, the screen says so and the page still renders.
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failed = await send("/mail", {
      as: "reader",
      with: {
        MAIL_CATALOG: {
          prepare() {
            throw new Error("Synthetic D1 failure");
          },
        } as unknown as D1Database,
      },
    });
    expect(logged.mock.calls).toContainEqual([
      JSON.stringify({ event: "web_mail_list_failed", error: "Error" }),
    ]);
    logged.mockRestore();
    expect(failed.response.status).toBe(200);
    expect(failed.text).toContain("Mail could not be loaded.");
    expect(failed.text).toContain(
      '<a href="/mail" class="inline-flex min-h-11 items-center font-semibold text-text">Try again</a>',
    );
    expect(failed.text).not.toContain("data-pull");
    expect(failed.text).toContain('href="/settings"');
    // The error's message can quote what the catalog held: none of it is sent.
    expect(failed.text).not.toContain("Synthetic D1 failure");
    expect(failed.text).not.toContain("Synthetic subject");
    await clearMail(env.MAIL_CATALOG);
  });

  it("opens on what is to do: live codes, then kept mail with its note, then new mail", async () => {
    await clearMail(env.MAIL_CATALOG);
    await env.MAIL_CATALOG.exec("DELETE FROM mail_state_start");
    // Nothing to do, also before the start time is set.
    const nothing = await send("/", { as: "reader" });
    expect(nothing.response.status).toBe(200);
    expect(nothing.text).toContain("Nothing to do");
    await env.MAIL_CATALOG.prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind("2026-12-01T00:00:00.000Z")
      .run();
    const markup = '"><img/src=x/onerror=alert(1)>';
    const add = (id: string, day: string, code?: string) =>
      insertMail(env.MAIL_CATALOG, `synthetic-${id}`, {
        receivedAt: `2026-12-${day}T06:00:00.000Z`,
        metadata: { subject: `Subject ${id}`, from: { name: `From ${id}`, address: null } },
        ...(code === undefined
          ? {}
          : {
              preview: "Your code.",
              code: {
                value: code.replace("L-", ""),
                display: code,
                expiresAt: Date.now() + 60 * 60_000,
              },
            }),
      });
    const kept = await add("kept", "02");
    const done = await add("done", "03", "111111");
    await add("new", "04");
    await add("code", "05", `L-236213${markup}`);
    for (const [key, state, note] of [
      [kept, "kept", `Reply by Friday ${markup}`],
      [done, "done", "No note is shown for done mail"],
    ])
      // oxlint-disable-next-line no-await-in-loop -- Two rows, in order.
      await env.MAIL_CATALOG.prepare(
        `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
         VALUES(?,'mail',?,'2026-12-02T06:00:00.000Z','2026-12-06T00:00:00.000Z','web','user:reader',?)`,
      )
        .bind(key, state, note)
        .run();
    const { text } = await send("/", { as: "reader" });
    expect(text).not.toContain("<img/src=x");
    const at = (part: string) => {
      expect(text).toContain(part);
      return text.indexOf(part);
    };
    // The code that still works comes first, with what its button copies in its name.
    const order = [
      at('<section aria-label="Codes and links">'),
      at('aria-label="Copy code 236213&quot;&gt;&lt;img/src=x/onerror=alert(1)&gt;"'),
      at('<section data-section="kept" aria-label="Kept">'),
      at('<li data-mail="mail_synthetic-kept"'),
      at("Reply by Friday &quot;&gt;&lt;img/src=x/onerror=alert(1)&gt;</span>"),
      at('<section data-section="new" aria-label="New">'),
      at('<li data-mail="mail_synthetic-code"'),
      at('<li data-mail="mail_synthetic-new"'),
      at("See done mail"),
    ];
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    // The heading of To do names the state, so its rows do not mark it.
    expect(levels(text, "kept")).toEqual(["font-semibold", "text-muted", null, "text-owed", []]);
    expect(levels(text, "code")).toEqual(["font-semibold", "text-text", "text-faint", null, []]);
    // Done mail is not here, its code neither.
    expect(text).not.toContain("mail_synthetic-done");
    expect(text).not.toContain("111111");
    // All mail has them all, each marked.
    const all = await send("/mail", { as: "reader" });
    expect(all.text).toContain("mail_synthetic-done");
    expect(all.text).not.toContain("No note is shown for done mail</span>");
    expect(levels(all.text, "kept")).toEqual([
      "font-semibold",
      "text-muted",
      null,
      "text-owed",
      ["Kept"],
    ]);
    expect(levels(all.text, "done")).toEqual([
      "text-muted",
      "text-faint",
      "text-faint",
      null,
      ["Done"],
    ]);
    // The list was at this address before: what an old link asks for is on All mail.
    for (const [from, to] of [
      ["/?q=is%3Adone", "/mail?q=is%3Adone"],
      ["/?q=needle&type=mail", "/mail?type=mail&q=needle"],
      ["/?before=synthetic", "/mail?before=synthetic"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- One render at a time.
      const { response } = await send(from, { as: "reader" });
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(to);
    }
    // `?show=todo` was To do, and an unknown value is no filter.
    expect(
      (await send("/?show=todo&type=mail", { as: "reader" })).response.headers.get("location"),
    ).toBe("/mail?type=mail&q=is%3Atodo");
    expect((await send("/?show=todo", { as: "reader" })).response.status).toBe(200);
    await env.MAIL_CATALOG.exec("DELETE FROM mail_states; DELETE FROM mail_state_start;");
    await clearMail(env.MAIL_CATALOG);
  });

  it("renders search results on the Worker, the mail's text and the words only as text", async () => {
    await clearMail(env.MAIL_CATALOG);
    await env.MAIL_CATALOG.exec(
      "DELETE FROM mail_search_chunks; DELETE FROM mail_search_documents;",
    );
    // Quotes only group words in a search, so this markup has none.
    const markup = "<img/src=x/onerror=alert(1)><script>alert(2)</script>";
    const body = new TextEncoder().encode(`Before the needle ${markup} after.`);
    const sha256 = await digest(body);
    await env.MAIL_ARCHIVE.put(`synthetic/web-app/${sha256}`, body, { sha256 });
    const rawKey = await insertMail(env.MAIL_CATALOG, "synthetic-found", {
      receivedAt: "2026-12-11T06:30:00.000Z",
      metadata: { subject: `Subject ${markup}`, from: { name: "", address: "a@example.invalid" } },
      bodyTextKey: `synthetic/web-app/${sha256}`,
    });
    expect(
      await indexMailContent(env, {
        raw_key: rawKey,
        received_at: "2026-12-11T06:30:00.000Z",
        manifest_key: `synthetic/manifest/${rawKey}`,
        body_text_key: `synthetic/web-app/${sha256}`,
        body_html_key: null,
        attachments_json: "[]",
      }),
    ).toBe(true);
    const words = `needle ${markup}`;
    const { response, text } = await send(`/mail?q=${encodeURIComponent(words)}`, {
      as: "reader",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const nonce = /'nonce-([^']+)'/.exec(response.headers.get("content-security-policy")!)![1];
    expect(text).not.toContain("<img/src=x");
    expect(text).not.toContain("<script>alert(");
    for (const script of text.matchAll(/<script\b[^>]*>/gi))
      expect(script[0]).toContain(`nonce="${nonce}"`);
    // The row links to the mail, with the place it was found marked.
    expect(text).toContain('href="/m/mail_synthetic-found"');
    expect(text).toContain(
      '<mark class="rounded-sm bg-hover font-semibold text-text">needle &lt;img/src=x/onerror=alert(1)&gt;&lt;script&gt;alert(2)&lt;/script&gt;</mark>',
    );
    // The box holds the search, and the place of the app is the mail list's.
    expect(text).toMatch(/<input type="search"[^>]*name="q" value="needle &lt;img/);
    expect(
      await Promise.all(
        [...text.matchAll(/<a\b[^>]*aria-current="[^"]+"[^>]*>(.*?)<\/a>/gs)].map((match) =>
          spoken(match[1]!),
        ),
      ),
    ).toEqual(["All mail"]);
    // The search's own address from before the list and the search became one screen
    // leads to the same search, or to the list with nothing searched.
    const old = await send(`/search?q=${encodeURIComponent(words)}&page=synthetic`, {
      as: "reader",
    });
    expect(old.response.status).toBe(307);
    expect(old.response.headers.get("location")).toBe(`/mail?q=${encodeURIComponent(words)}`);
    expect(
      (await send("/search?q=is:done&type=sms", { as: "reader" })).response.headers.get("location"),
    ).toBe("/mail?type=sms&q=is%3Adone");
    expect((await send("/search", { as: "reader" })).response.headers.get("location")).toBe(
      "/mail",
    );
    expect((await send("/search?q=%20", { as: "reader" })).response.headers.get("location")).toBe(
      "/mail",
    );
    // A search that cannot run says why.
    expect((await send("/mail?q=ab", { as: "reader" })).text).toContain(
      "Search for at least 3 characters.",
    );
    // The address holds the search as typed, also where it would read as JSON, as a
    // form sent before the page's script ran writes it.
    for (const [address, value] of [
      ["4821", "4821"],
      ["12345678901234567890", "12345678901234567890"],
      ["1.50", "1.50"],
      ["null", "null"],
      ["%22subject%3Ax+y%22", "&quot;subject:x y&quot;"],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- One render at a time.
      const typed = await send(`/mail?q=${address}`, { as: "reader" });
      expect(typed.response.status, address).toBe(200);
      expect(typed.text).toContain(`name="q" value="${value}"`);
      expect(typed.text).toContain("Nothing found.");
    }
    // Conditions in the query show under the box, which keeps the words.
    const filtered = await send(
      `/mail?q=${encodeURIComponent('needle to:"Owner Name" has:attachment')}`,
      { as: "reader" },
    );
    expect(filtered.text).toContain('name="q" value="needle"');
    expect(filtered.text).toContain('aria-label="Take off To Owner Name"');
    expect(filtered.text).toContain('aria-label="Take off With files"');
    // The top is a form that sends its words to the same screen.
    expect((await send("/mail", { as: "reader" })).text).toContain('action="/mail" method="get"');
  });

  it("suggests addresses that start with what is typed before those that hold it", () => {
    const rows = [
      { address: "billing@cloud.example.invalid", name: "Example Cloud", mails: 9 },
      { address: "news@example.invalid", name: "Cloud News", mails: 5 },
      { address: "mycloud@example.invalid", name: null, mails: 4 },
      { address: "cloud@example.invalid", name: null, mails: 1 },
    ];
    expect(suggestionsFor(rows, " Cloud").map((row) => row.address)).toEqual([
      "billing@cloud.example.invalid",
      "news@example.invalid",
      "cloud@example.invalid",
      "mycloud@example.invalid",
    ]);
    // Nothing typed suggests the ones with the most mails, six at most; the address already
    // typed is not suggested.
    expect(suggestionsFor(rows, " ")).toEqual(rows);
    expect(suggestionsFor([...rows, ...rows], "")).toHaveLength(6);
    expect(suggestionsFor(rows, "cloud@example.invalid").map((row) => row.address)).toEqual([
      "mycloud@example.invalid",
    ]);
  });

  it("round-trips several choices per filter without changing repeated operators", () => {
    const selected = readQuery('invoice is:Done,new outcome:"ignored,none"');
    expect(selected).toEqual({
      filters: { ...NO_FILTERS, state: ["new", "done"], outcome: ["ignored", "none"] },
      rest: "invoice",
    });
    expect(writeQuery(selected.rest, selected.filters)).toBe(
      "invoice is:new,done outcome:ignored,none",
    );
    expect(withTyped("receipt is:kept,new", selected.filters)).toBe(
      "receipt is:todo outcome:ignored,none",
    );
    expect(readQuery("is:new,kept is:done").rest).toBe("is:new,kept is:done");
    expect(readQuery("outcome:left,failed outcome:owner").rest).toBe(
      "outcome:left,failed outcome:owner",
    );
    expect(readQuery("is:done,spam outcome:left,")).toEqual({
      filters: NO_FILTERS,
      rest: "is:done,spam outcome:left,",
    });
  });

  it("keeps SMS-compatible operators left in the search box when applying a filter", () => {
    const { rest } = readQuery(
      'invoice subject:"test mail" -outcome:failed is:new is:kept -is:spam',
    );
    expect(smsQueryRest(rest)).toBe("-outcome:failed is:new is:kept");
    expect(smsQueryRest('from:one from:two -outcome:"left,ignored"')).toBe(
      '-outcome:"left,ignored"',
    );
  });

  it("reads the filters of a search and writes them back as its operators", () => {
    expect(readQuery('invoice from:"Example Cloud" after:2026-12-04 has:attachment')).toEqual({
      filters: {
        from: "Example Cloud",
        to: null,
        subject: null,
        after: "2026-12-04",
        before: null,
        attachment: true,
        state: null,
        outcome: null,
        spam: null,
      },
      rest: "invoice",
    });
    expect(readQuery('subject:"your order" x').filters.subject).toBe("your order");
    expect(readQuery("subject:a subject:b").rest).toBe("subject:a subject:b");
    expect(withTyped("subject:b", { ...NO_FILTERS, subject: "a" })).toBe("subject:b");
    // The state of live mail reads from `is:`; other `is:` words, and two states,
    // stay in the box.
    expect(readQuery("is:todo invoice is:starred")).toEqual({
      filters: { ...NO_FILTERS, state: ["new", "kept"] },
      rest: "invoice is:starred",
    });
    expect(readQuery("is:todo is:done")).toEqual({
      filters: NO_FILTERS,
      rest: "is:todo is:done",
    });
    // The value in any case, as the search reads it; not the operator.
    expect(readQuery("is:Kept").filters.state).toEqual(["kept"]);
    expect(readQuery("IS:kept")).toEqual({ filters: NO_FILTERS, rest: "IS:kept" });
    expect(writeQuery("invoice", { ...NO_FILTERS, state: ["kept"] })).toBe("invoice is:kept");
    expect(withTyped("is:new", { ...NO_FILTERS, state: ["done"], from: "a" })).toBe(
      "from:a is:new",
    );
    // The routing result reads from `outcome:` the same way, beside the state.
    expect(readQuery("outcome:Ignored is:done x")).toEqual({
      filters: { ...NO_FILTERS, state: ["done"], outcome: ["ignored"] },
      rest: "x",
    });
    expect(readQuery("outcome:review")).toEqual({ filters: NO_FILTERS, rest: "outcome:review" });
    expect(writeQuery("x", { ...NO_FILTERS, outcome: ["left"] })).toBe("x outcome:left");
    expect(withTyped("outcome:owner", { ...NO_FILTERS, outcome: ["failed"] })).toBe(
      "outcome:owner",
    );
    // "Not notified" is -outcome:notified: every live mail fumi did not notify. Another
    // negated outcome stays in the box as typed.
    expect(readQuery("-outcome:Notified x")).toEqual({
      filters: {
        ...NO_FILTERS,
        outcome: ["left", "ignored", "owner", "unknown", "pending", "failed", "none"],
      },
      rest: "x",
    });
    expect(readQuery("-outcome:left").rest).toBe("-outcome:left");
    expect(readQuery("-OUTCOME:notified").rest).toBe("-OUTCOME:notified");
    expect(
      writeQuery("x", {
        ...NO_FILTERS,
        outcome: ["left", "ignored", "owner", "unknown", "pending", "failed", "none"],
      }),
    ).toBe("x -outcome:notified");
    expect(readQuery("outcome:left -outcome:notified")).toEqual({
      filters: NO_FILTERS,
      rest: "outcome:left -outcome:notified",
    });
    // The spam flag reads from `is:spam` and `-is:spam`, the value in any case or quoted.
    expect(readQuery("is:Spam is:todo x")).toEqual({
      filters: { ...NO_FILTERS, state: ["new", "kept"], spam: true },
      rest: "x",
    });
    expect(readQuery('-is:"spam"').filters.spam).toBe(false);
    expect(readQuery("-is:todo")).toEqual({ filters: NO_FILTERS, rest: "-is:todo" });
    expect(readQuery("is:spam -is:spam")).toEqual({
      filters: NO_FILTERS,
      rest: "is:spam -is:spam",
    });
    expect(writeQuery("x", { ...NO_FILTERS, outcome: ["left"], spam: false })).toBe(
      "x outcome:left -is:spam",
    );
    expect(withTyped("is:spam", { ...NO_FILTERS, spam: false })).toBe("is:spam");
    // Every copy of an operator given twice, a date no condition can show and other
    // operators stay in the box as typed.
    expect(
      readQuery(
        "to:a to:b after:2026-1-4 rfc822msgid:x in:sent has:attachment has:attachment from:c",
      ),
    ).toEqual({
      filters: { ...NO_FILTERS, from: "c" },
      rest: "to:a to:b after:2026-1-4 rfc822msgid:x in:sent has:attachment has:attachment",
    });
    // So a condition set beside them keeps them as they are.
    const twice = readQuery("from:bob from:carol");
    expect(writeQuery(twice.rest, { ...twice.filters, attachment: true })).toBe(
      "from:bob from:carol has:attachment",
    );
    expect(withTyped("from:bob from:carol", twice.filters)).toBe("from:bob from:carol");
    expect(
      writeQuery("words", {
        from: 'Ex "ample"  Cloud',
        to: "b@example.invalid",
        subject: "your order",
        after: "2026-12-04",
        before: "not a day",
        attachment: true,
        state: null,
        outcome: null,
        spam: null,
      }),
    ).toBe(
      'words from:"Ex ample Cloud" to:b@example.invalid subject:"your order" after:2026-12-04 has:attachment',
    );
    expect(writeQuery("", { ...NO_FILTERS, from: "  " })).toBe("");
    // A day that is not on the calendar, and a value quoted in part, stay as typed.
    expect(readQuery('after:2026-02-30 from:"a b"c')).toEqual({
      filters: NO_FILTERS,
      rest: 'after:2026-02-30 from:"a b"c',
    });
    // A filter typed in the box takes the place of the one set; the rest are kept.
    expect(
      withTyped("x from:bob", { ...NO_FILTERS, from: "alice", to: "c", after: "2026-12-01" }),
    ).toBe("x from:bob to:c after:2026-12-01");
    expect(withTyped("before:2026-12-02", { ...NO_FILTERS, after: "2026-12-01" })).toBe(
      "before:2026-12-02",
    );
    // What is written reads back the same.
    const filters = { ...NO_FILTERS, from: "Example Cloud", before: "2026-12-11" };
    expect(readQuery(writeQuery("a b", filters))).toEqual({ filters, rest: "a b" });
    expect(daysBefore(Date.parse("2026-12-11T03:00:00Z"), 7)).toBe("2026-12-04");
  });

  it("renders a mail's page on the Worker, and links each row of the list to it", async () => {
    await clearMail(env.MAIL_CATALOG);
    const markup = '"><img/src=x/onerror=alert(1)><script>alert(2)</script>';
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/text",
      `First line.\n  An indented line ${markup}\n</p></main><script>alert(3)</script>\nhttps://example.invalid/a?b=1&c=2`,
    );
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-page", {
      receivedAt: "2026-12-11T06:30:00.000Z",
      metadata: {
        subject: `Subject ${markup}`,
        from: { name: `Sender ${markup}`, address: `from${markup}@example.invalid` },
        to: [
          { name: "", address: `to${markup}@example.invalid` },
          { name: "", address: "second@example.invalid" },
        ],
        cc: [{ name: "", address: "copy@example.invalid" }],
        bcc: [{ name: "", address: "blind@example.invalid" }],
      },
      preview: "First line.",
      code: { value: "236213", display: "L-236213", expiresAt: Date.now() + 60 * 60_000 },
      bodyTextKey: "synthetic/web-app/text",
      attachments: [
        {
          index: 0,
          filename: `file ${markup}.pdf`,
          mimeType: "application/pdf",
          key: "synthetic/web-app/attachment",
          size: 48_213,
          sha256: "b".repeat(64),
        },
      ],
    });
    await insertOutcome(env.MAIL_CATALOG, key, {
      state: "ignored",
      failureCode: "model_policy_exclusion",
    });
    const { response, text } = await send("/m/mail_synthetic-page", { as: "reader" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const nonce = /'nonce-([^']+)'/.exec(response.headers.get("content-security-policy")!)![1];
    // The mail's text is in the HTML and in the data React reads, never as markup.
    expect(text).not.toContain("<img/src=x");
    expect(text).not.toContain("<script>alert(");
    for (const script of text.matchAll(/<script\b[^>]*>/gi))
      expect(script[0]).toContain(`nonce="${nonce}"`);
    const said = await spoken(text);
    for (const shown of [
      // Character references stay as the page wrote them.
      "Subject &quot;&gt;&lt;img/src=x/onerror=alert(1)&gt;",
      "Sender &quot;&gt;&lt;img/src=x/onerror=alert(1)&gt;&lt;script&gt;alert(2)&lt;/script&gt;11 Dec 2026, 06:30",
      "L-236213",
      "First line.\n  An indented line &quot;&gt;&lt;img",
      "https://example.invalid/a?b=1&amp;c=2",
      ".pdf48 kB",
    ])
      expect(said).toContain(shown);
    // The addresses and the outcome line as the list shows it are on the page (the owner,
    // 2026-12-12 03:15 UTC); how fumi handled it in detail is behind that line.
    expect(said).toContain(
      `Fromfrom${"&quot;&gt;&lt;img/src=x/onerror=alert(1)&gt;&lt;script&gt;alert(2)&lt;/script&gt;"}@example.invalid`,
    );
    expect(said).toContain("Cccopy@example.invalidBccblind@example.invalid");
    expect(said).toContain("Left by the classifier · policy exclusion");
    expect(said).not.toContain("Envelope from");
    expect(text).toMatch(/<button type="button" aria-haspopup="dialog"[^>]*>.*?Left<\/span>/s);
    expect(text).toContain('<button type="button" aria-label="Copy code 236213"');
    expect(text).toContain('aria-label="Back to the list"');
    // The place of the app a mail belongs to stays marked, and only it.
    expect(
      await Promise.all(
        [...text.matchAll(/<a\b[^>]*aria-current="[^"]+"[^>]*>(.*?)<\/a>/gs)].map((match) =>
          spoken(match[1]!),
        ),
      ),
    ).toEqual(["All mail"]);
    // The list's row is the link to this page.
    const list = await send("/mail", { as: "reader" });
    expect(list.text).toContain('href="/m/mail_synthetic-page"');

    // A sender without a name shows its address once, and a field of many addresses its
    // first ten until "and N more" is tapped.
    await insertMail(env.MAIL_CATALOG, "synthetic-many", {
      metadata: {
        subject: "To many",
        from: { name: "", address: "nameless@example.invalid" },
        to: Array.from({ length: 12 }, (_, index) => ({
          name: "",
          address: `to${index}@example.invalid`,
        })),
      },
    });
    const many = await spoken((await send("/m/mail_synthetic-many", { as: "reader" })).text);
    expect(many).toContain("nameless@example.invalid");
    expect(many).not.toContain("From");
    expect(many).toContain("to9@example.invalid and 2 more");
    expect(many).not.toContain("to10@example.invalid");

    // A mail with HTML shows it in a frame that runs no scripts; its text is behind More.
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/html",
      "<p>Your order <b>shipped</b>.</p><img src=https://example.invalid/pixel.png>",
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-html", { bodyHtmlKey: "synthetic/web-app/html" });
    const html = await send("/m/mail_synthetic-html", { as: "reader" });
    const frames = [...html.text.matchAll(/<iframe\b[^>]*>/g)].map((match) => match[0]);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain('src="/api/web/mail/mail_synthetic-html/html"');
    expect(frames[0]).toContain(
      'sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"',
    );
    // The page's HTML has the mail's HTML in no form; the frame loads it on its own.
    expect(html.text).not.toContain("pixel.png");
    expect(html.text).not.toContain("<b>shipped");
    expect(text).not.toMatch(/<iframe\b/);
    expect(text).not.toContain("too large to show");

    // A text part too large for the body: a note instead of "no text" and an attachment.
    await insertMail(env.MAIL_CATALOG, "synthetic-text-part", {
      attachments: [
        {
          index: 0,
          filename: null,
          mimeType: "text/plain",
          key: "synthetic/web-app/text-part",
          size: 3_000_000,
          sha256: "c".repeat(64),
          representation: "mime-body-text-part",
        },
      ],
    });
    const large = await send("/m/mail_synthetic-text-part", { as: "reader" });
    expect(large.text).toContain("The text of this mail is too large to show here.");
    expect(large.text).not.toContain("This mail has no text.");
    expect(large.text).not.toContain("(no name)");

    // No such mail, an ID that is none, and a sign-in that cannot read mail.
    for (const path of ["/m/mail_synthetic-absent", "/m/synthetic", "/m/mail_%3Cb%3E"]) {
      // oxlint-disable-next-line no-await-in-loop -- Three requests in a fixed order.
      const absent = await send(path, { as: "reader" });
      expect([path, absent.response.status]).toEqual([path, 200]);
      expect(absent.text).toContain("There is no such mail.");
    }
    const limited = await send("/m/mail_synthetic-page", { as: "importer" });
    expect(limited.text).toContain("This sign-in may not read mail.");
    expect(limited.text).not.toContain("First line.");

    // When the catalog cannot be read, the page says so and sends none of the error.
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failed = await send("/m/mail_synthetic-page", {
      as: "reader",
      with: {
        MAIL_CATALOG: {
          prepare() {
            throw new Error("Synthetic D1 failure");
          },
        } as unknown as D1Database,
      },
    });
    expect(logged.mock.calls).toContainEqual([
      JSON.stringify({ event: "web_mail_read_failed", error: "Error" }),
    ]);
    logged.mockRestore();
    expect(failed.response.status).toBe(200);
    expect(failed.text).toContain("This mail could not be loaded.");
    expect(failed.text).toContain("Try again");
    expect(failed.text).not.toContain("Synthetic D1 failure");
    await clearMail(env.MAIL_CATALOG);
  });

  it("serves a mail's cleaned HTML only to the frame of its page", async () => {
    await clearMail(env.MAIL_CATALOG);
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/frame-html",
      '<p onclick="x()">Your <b>order</b></p><script>alert(1)</script><a href="https://mail.example.invalid/settings">Own</a><a href="https://shop.example.invalid/">Shop</a>',
    );
    await env.MAIL_ARCHIVE.put("synthetic/web-app/frame-text", "Your order, as text <b>");
    await insertMail(env.MAIL_CATALOG, "synthetic-frame", {
      bodyHtmlKey: "synthetic/web-app/frame-html",
      bodyTextKey: "synthetic/web-app/frame-text",
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-plain", {
      bodyTextKey: "synthetic/web-app/frame-text",
    });
    const frame = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };
    const path = "/api/web/mail/mail_synthetic-frame/html";

    const { response, text } = await send(path, { as: "reader", headers: frame });
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; img-src data: https://mail.example.invalid/api/web/mail/mail_synthetic-frame/image/ https://mail.example.invalid/api/web/mail/mail_synthetic-frame/inline/; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    expect(text).toContain("<p>Your <b>order</b></p>");
    expect(text).not.toContain("<script");
    expect(text).not.toContain("onclick");
    // A link to fumi's own host loses its target; another host's opens in a new window.
    expect(text).toContain('<a target="_blank" rel="noopener noreferrer">Own</a>');
    expect(text).toContain(
      '<a href="https://shop.example.invalid/" target="_blank" rel="noopener noreferrer">Shop</a>',
    );
    const head = await send(path, { method: "HEAD", as: "reader", headers: frame });
    expect([head.response.status, head.text]).toEqual([200, ""]);

    // Only a frame of this origin gets it: not a page, a script, an image or another site.
    for (const headers of [
      {},
      { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin" },
      scriptCall,
      { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" },
      { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
      { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const refused = await send(path, { as: "reader", headers });
      expect([headers, refused.response.status]).toEqual([headers, 403]);
      expect(refused.text).not.toContain("order");
    }
    expect(
      (await send(path, { method: "POST", as: "reader", headers: frame })).response.status,
    ).toBe(405);
    // A sign-in without mail:read, and no sign-in at all.
    const limited = await send(path, { as: "importer", headers: frame });
    expect([limited.response.status, limited.text]).toEqual([
      403,
      JSON.stringify({ error: { code: "forbidden" } }),
    ]);
    expect((await send(path, { headers: frame })).response.status).toBe(401);
    // No such mail, a mail without HTML, an ID that is none, and encoded spellings.
    for (const other of [
      "/api/web/mail/mail_synthetic-absent/html",
      "/api/web/mail/mail_synthetic-plain/html",
      "/api/web/mail/synthetic-frame/html",
      "/api/web/mail/mail_synthetic-frame/%68tml",
      "/api/web/mail/mail_synthetic%2Dframe/html",
      "/api/web/mail/mail_synthetic-frame/html/",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const absent = await send(other, { as: "reader", headers: frame });
      expect([other, absent.response.status]).toEqual([other, 404]);
      expect(absent.text).not.toContain("order");
    }

    // When the cleaner cannot parse the HTML, the frame shows the mail's text as text.
    vi.stubGlobal(
      "HTMLRewriter",
      class {
        on() {
          return this;
        }
        onDocument() {
          return this;
        }
        transform(): Response {
          throw new Error("synthetic parser failure");
        }
      },
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fallback = await send(path, { as: "reader", headers: frame });
      expect(fallback.response.status).toBe(200);
      expect(fallback.response.headers.get("content-security-policy")).toContain("sandbox");
      expect(fallback.text).toContain("Your order, as text &lt;b&gt;</pre>");
      expect(fallback.text).not.toContain("<b>order");
      expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { event: "web_mail_html_unclean", error: "Error" },
      ]);
    } finally {
      vi.unstubAllGlobals();
      logged.mockRestore();
    }
  });

  it("serves a mail's remote images only to its frame, fetched by the Worker", async () => {
    await clearMail(env.MAIL_CATALOG);
    const image = "https://img.example.com/logo.png";
    const other = "https://img.example.com/other.png";
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/image-html",
      `<p>Logo <img src="${image}" alt="Logo"><img src="https://img.example.com/t.png" width="1" height="1"></p>`,
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-image", {
      bodyHtmlKey: "synthetic/web-app/image-html",
    });
    const frame = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };
    const document = await send("/api/web/mail/mail_synthetic-image/html", {
      as: "reader",
      headers: frame,
    });
    const key = await imageKey(image);
    const path = `/api/web/mail/mail_synthetic-image/image/${key}`;
    // The frame names the image by its key, never by its address; the tracker is gone.
    expect(document.text).toContain(`<img src="${path}" alt="Logo" loading="lazy">`);
    expect(document.text).not.toContain("img.example.com");

    const asImage = { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" };
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const fetched = vi.mocked(globalThis.fetch);
    const certs = fetched.getMockImplementation()!;
    const asked: string[] = [];
    fetched.mockImplementation(async (url, init) => {
      if (!String(url).startsWith("https://img.example.com/")) return certs(url, init);
      asked.push(String(url));
      return new Response(png, { headers: { "Content-Type": "image/png" } });
    });
    try {
      const { response } = await send(path, { as: "reader", headers: asImage });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("cache-control")).toBe("private, max-age=86400");
      expect(asked).toEqual([image]);
      const head = await send(path, { method: "HEAD", as: "reader", headers: asImage });
      expect([head.response.status, head.text]).toEqual([200, ""]);
      asked.length = 0;
      // Only an image of this origin's pages, under mail:read, after sign-in.
      for (const headers of [
        {},
        { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin" },
        frame,
        scriptCall,
        { "sec-fetch-dest": "image", "sec-fetch-site": "cross-site" },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
        const refused = await send(path, { as: "reader", headers });
        expect([headers, refused.response.status]).toEqual([headers, 403]);
      }
      expect(
        (await send(path, { as: "reader", method: "POST", headers: asImage })).response.status,
      ).toBe(405);
      expect((await send(path, { as: "importer", headers: asImage })).response.status).toBe(403);
      expect((await send(path, { headers: asImage })).response.status).toBe(401);
      // Only an image this mail names: not the tracker, another address, another mail,
      // or an encoded spelling.
      for (const absent of [
        `/api/web/mail/mail_synthetic-image/image/${await imageKey("https://img.example.com/t.png")}`,
        `/api/web/mail/mail_synthetic-image/image/${await imageKey(other)}`,
        `/api/web/mail/mail_synthetic-absent/image/${key}`,
        `/api/web/mail/mail_synthetic-image/image/${key.toUpperCase()}`,
        `/api/web/mail/mail_synthetic-image/%69mage/${key}`,
        `/api/web/image?url=${encodeURIComponent(image)}`,
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
        const refused = await send(absent, { as: "reader", headers: asImage });
        expect([absent, refused.response.status]).toEqual([absent, 404]);
      }
      expect(asked).toEqual([]);
    } finally {
      fetched.mockImplementation(certs);
    }
  });

  it("cleans a mail once for the image requests of one opening (ADR 0019)", async () => {
    await clearMail(env.MAIL_CATALOG);
    const first = "https://img.example.com/a.png";
    const second = "https://img.example.com/b.png";
    const later = "https://img.example.com/c.png";
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/map-html",
      `<p><img src="${first}" alt="A"><img src="${second}" alt="B"></p>`,
    );
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/map-html-2",
      `<p><img src="${later}" alt="C"></p>`,
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-map", {
      bodyHtmlKey: "synthetic/web-app/map-html",
    });
    const asImage = { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" };
    const frame = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };
    const path = async (address: string) =>
      `/api/web/mail/mail_synthetic-map/image/${await imageKey(address)}`;
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const fetched = vi.mocked(globalThis.fetch);
    const certs = fetched.getMockImplementation()!;
    fetched.mockImplementation(async (url, init) =>
      String(url).startsWith("https://img.example.com/")
        ? new Response(png, { headers: { "Content-Type": "image/png" } })
        : certs(url, init),
    );
    const reads = vi.spyOn(env.MAIL_ARCHIVE, "get");
    const htmlReads = () =>
      reads.mock.calls.filter(([key]) => String(key).startsWith("synthetic/web-app/map-html"))
        .length;
    try {
      // Requests that arrive together, with no frame served in this isolate, share one clean.
      const together = await Promise.all(
        [first, second, first, second].map(async (address) =>
          send(await path(address), { as: "reader", headers: asImage }),
        ),
      );
      expect(together.map(({ response }) => response.status)).toEqual([200, 200, 200, 200]);
      expect(htmlReads()).toBe(1);

      // The frame's clean is kept for the requests that follow it.
      await clearMail(env.MAIL_CATALOG);
      await insertMail(env.MAIL_CATALOG, "synthetic-map", {
        bodyHtmlKey: "synthetic/web-app/map-html",
      });
      reads.mockClear();
      expect(
        (await send("/api/web/mail/mail_synthetic-map/html", { as: "reader", headers: frame }))
          .response.status,
      ).toBe(200);
      expect(htmlReads()).toBe(1);
      expect(
        (await send(await path(first), { as: "reader", headers: asImage })).response.status,
      ).toBe(200);
      expect(htmlReads()).toBe(1);

      // A new extraction is a new HTML part: its own map, not the kept one.
      await env.MAIL_CATALOG.prepare(
        "UPDATE mail_extractions SET body_html_key='synthetic/web-app/map-html-2'",
      ).run();
      expect(
        (await send(await path(first), { as: "reader", headers: asImage })).response.status,
      ).toBe(404);
      expect(
        (await send(await path(later), { as: "reader", headers: asImage })).response.status,
      ).toBe(200);

      // A stored HTML part that cannot be read is not remembered as naming no image.
      await clearMail(env.MAIL_CATALOG);
      await insertMail(env.MAIL_CATALOG, "synthetic-map", {
        bodyHtmlKey: "synthetic/web-app/map-html-3",
      });
      expect(
        (await send(await path(later), { as: "reader", headers: asImage })).response.status,
      ).toBe(404);
      await env.MAIL_ARCHIVE.put("synthetic/web-app/map-html-3", `<p><img src="${later}"></p>`);
      expect(
        (await send(await path(later), { as: "reader", headers: asImage })).response.status,
      ).toBe(200);

      // A mail that is no longer readable serves nothing, kept map or not.
      await env.MAIL_CATALOG.prepare("DELETE FROM mail_extractions").run();
      expect(
        (await send(await path(later), { as: "reader", headers: asImage })).response.status,
      ).toBe(404);
    } finally {
      reads.mockRestore();
      fetched.mockImplementation(certs);
    }
  });

  it("serves images fetched at receipt from R2, and asks no sender for a failed one", async () => {
    await clearMail(env.MAIL_CATALOG);
    await env.MAIL_CATALOG.exec("DELETE FROM mail_remote_images");
    const kept = "https://img.example.com/kept.png";
    const failed = "https://img.example.com/failed.png";
    const fresh = "https://img.example.com/fresh.png";
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/receipt-html",
      `<p><img src="${kept}"><img src="${failed}"><img src="${fresh}"></p>`,
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-receipt", {
      bodyHtmlKey: "synthetic/web-app/receipt-html",
    });
    const rawKey = "ingest/2026-12-11/synthetic-receipt/raw.eml";
    const gif = new TextEncoder().encode("GIF89a synthetic");
    const keptKey = await imageKey(kept);
    await env.MAIL_ARCHIVE.put(`mail-images/${rawKey}/${keptKey}`, gif);
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO mail_remote_images(raw_key,image_key,outcome,type,size,fetched_at) VALUES(?,?,'stored','image/gif',16,0),(?,?,'http_404',NULL,NULL,0)",
    )
      .bind(rawKey, keptKey, rawKey, await imageKey(failed))
      .run();
    const asImage = { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" };
    const path = async (address: string) =>
      `/api/web/mail/mail_synthetic-receipt/image/${await imageKey(address)}`;
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const fetched = vi.mocked(globalThis.fetch);
    const certs = fetched.getMockImplementation()!;
    const asked: string[] = [];
    fetched.mockImplementation(async (url, init) => {
      if (!String(url).startsWith("https://img.example.com/")) return certs(url, init);
      asked.push(String(url));
      return new Response(png, { headers: { "Content-Type": "image/png" } });
    });
    try {
      const stored = await send(await path(kept), { as: "reader", headers: asImage });
      expect([stored.response.status, stored.response.headers.get("content-type")]).toEqual([
        200,
        "image/gif",
      ]);
      expect(stored.response.headers.get("cache-control")).toBe("private, max-age=86400");
      expect(
        (await send(await path(failed), { as: "reader", headers: asImage })).response.status,
      ).toBe(502);
      expect(asked).toEqual([]);
      // Nothing fetched at receipt: fetched now, as before.
      expect(
        (await send(await path(fresh), { as: "reader", headers: asImage })).response.status,
      ).toBe(200);
      expect(asked).toEqual([fresh]);
    } finally {
      fetched.mockImplementation(certs);
      await env.MAIL_ARCHIVE.delete(`mail-images/${rawKey}/${keptKey}`);
    }
  });

  it("lets the frame load an image whose sender refused fumi (ADR 0016)", async () => {
    await clearMail(env.MAIL_CATALOG);
    await env.MAIL_CATALOG.exec("DELETE FROM mail_remote_images");
    const refused = "https://img.example.com/mail/refused.png";
    const missing = "https://img.example.com/mail/missing.png";
    const personal = "https://img.example.com/mail/refused.png?u=1";
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/refused-html",
      `<p><img src="${refused}"><img src="${missing}"><img src="${personal}"></p>`,
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-refused", {
      bodyHtmlKey: "synthetic/web-app/refused-html",
    });
    const asImage = { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" };
    const asFrame = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };
    const path = async (address: string) =>
      `/api/web/mail/mail_synthetic-refused/image/${await imageKey(address)}`;
    const frame = () =>
      send("/api/web/mail/mail_synthetic-refused/html", { as: "reader", headers: asFrame });
    const fetched = vi.mocked(globalThis.fetch);
    const certs = fetched.getMockImplementation()!;
    const asked: string[] = [];
    fetched.mockImplementation(async (url, init) => {
      if (!String(url).startsWith("https://img.example.com/")) return certs(url, init);
      asked.push(String(url));
      return new Response(null, { status: String(url) === missing ? 404 : 403 });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const first = await frame();
      expect(first.text).not.toContain("https://img.example.com");
      for (const address of [refused, missing, personal])
        expect(
          // oxlint-disable-next-line no-await-in-loop -- One after the other.
          (await send(await path(address), { as: "reader", headers: asImage })).response.status,
        ).toBe(502);
      expect(asked).toEqual([refused, missing, personal]);
      // Only a refusal the frame can act on is kept: the next opening names that address.
      const rows = await env.MAIL_CATALOG.prepare(
        "SELECT image_key,outcome FROM mail_remote_images",
      ).all();
      expect(rows.results).toEqual([{ image_key: await imageKey(refused), outcome: "http_403" }]);
      const next = await frame();
      expect(next.text).toContain(`<img src="${refused}" loading="lazy">`);
      expect(next.text).not.toContain(missing);
      const policy = next.response.headers.get("content-security-policy");
      expect(policy).toContain(` ${refused};`);
      expect(policy).not.toContain(missing);
      expect(policy).not.toContain("u=1");
      // Spam names none, also once the owner asked for its images.
      gate.load = false;
      for (const query of ["", "?images=shown"]) {
        // oxlint-disable-next-line no-await-in-loop -- One after the other.
        const spam = await send(`/api/web/mail/mail_synthetic-refused/html${query}`, {
          as: "reader",
          headers: asFrame,
        });
        expect(spam.text).not.toContain("https://img.example.com");
        expect(spam.response.headers.get("content-security-policy")).not.toContain(
          "img.example.com",
        );
      }
    } finally {
      gate.load = true;
      warn.mockRestore();
      fetched.mockImplementation(certs);
      await env.MAIL_CATALOG.exec("DELETE FROM mail_remote_images");
    }
  });

  it("asks a sender for images that R2 has deleted only when the owner does", async () => {
    await clearMail(env.MAIL_CATALOG);
    await env.MAIL_CATALOG.exec("DELETE FROM mail_remote_images");
    const kept = "https://img.example.com/mail/kept.png";
    const refused = "https://img.example.com/mail/refused.png";
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/expired-html",
      `<p><img src="${kept}"><img src="${refused}"></p>`,
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-expired", {
      bodyHtmlKey: "synthetic/web-app/expired-html",
    });
    // Both were stored at receipt, and neither object is there any more.
    const rawKey = "ingest/2026-12-11/synthetic-expired/raw.eml";
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO mail_remote_images(raw_key,image_key,outcome,type,size,fetched_at)
        VALUES(?,?,'stored','image/png',16,0),(?,?,'stored','image/png',16,0)`,
    )
      .bind(rawKey, await imageKey(kept), rawKey, await imageKey(refused))
      .run();
    const asImage = { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" };
    const asFrame = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };
    const path = async (address: string) =>
      `/api/web/mail/mail_synthetic-expired/image/${await imageKey(address)}`;
    const image = async (address: string, query = "") =>
      (await send(`${await path(address)}${query}`, { as: "reader", headers: asImage })).response
        .status;
    const frame = async (query = "") =>
      send(`/api/web/mail/mail_synthetic-expired/html${query}`, { as: "reader", headers: asFrame });
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const fetched = vi.mocked(globalThis.fetch);
    const certs = fetched.getMockImplementation()!;
    const asked: string[] = [];
    fetched.mockImplementation(async (url, init) => {
      if (!String(url).startsWith("https://img.example.com/")) return certs(url, init);
      asked.push(String(url));
      return String(url) === refused
        ? new Response(null, { status: 403 })
        : new Response(png, { headers: { "Content-Type": "image/png" } });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    gate.expired = true;
    try {
      // Opening it asks nobody: the frame names no image, and the route refuses its path.
      const held = await frame();
      expect(held.text).not.toContain("/image/");
      expect(held.response.headers.get("content-security-policy")).not.toContain("/image/");
      expect(await image(kept)).toBe(502);
      expect(asked).toEqual([]);
      const page = await send("/m/mail_synthetic-expired", { as: "reader" });
      expect(page.text).toContain("Images are no longer stored.");
      expect(page.text).toContain("Load from sender");

      // The button loads the frame again, whose images are fetched now.
      const shown = await frame("?images=shown");
      expect(shown.text).toContain(`<img src="${await path(kept)}?shown" loading="lazy">`);
      expect(await image(kept, "?shown")).toBe(200);
      expect(await image(refused, "?shown")).toBe(502);
      expect(asked).toEqual([kept, refused]);
      // A sender that refuses fumi now is remembered: the owner's browser asks it next.
      const next = await frame("?images=shown");
      expect(next.text).toContain(`<img src="${refused}" loading="lazy">`);
      expect(next.response.headers.get("content-security-policy")).toContain(` ${refused};`);
    } finally {
      gate.expired = false;
      warn.mockRestore();
      fetched.mockImplementation(certs);
      await env.MAIL_CATALOG.exec("DELETE FROM mail_remote_images");
    }
  });

  it("holds a spam mail's remote images until the owner asks (ADR 0019)", async () => {
    await clearMail(env.MAIL_CATALOG);
    const image = "https://img.example.com/spam.png";
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/held-html",
      `<p style="background:url(${image})">Offer <img src="${image}" alt="Offer"><img src="data:image/png;base64,iVBORw0KGgo=" alt="Written"></p>`,
    );
    await insertMail(env.MAIL_CATALOG, "synthetic-held", {
      bodyHtmlKey: "synthetic/web-app/held-html",
    });
    const frame = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };
    const asImage = { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" };
    const key = await imageKey(image);
    const path = `/api/web/mail/mail_synthetic-held/image/${key}`;
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const fetched = vi.mocked(globalThis.fetch);
    const certs = fetched.getMockImplementation()!;
    const asked: string[] = [];
    fetched.mockImplementation(async (url, init) => {
      if (!String(url).startsWith("https://img.example.com/")) return certs(url, init);
      asked.push(String(url));
      return new Response(png, { headers: { "Content-Type": "image/png" } });
    });
    gate.load = false;
    try {
      // The frame names no remote image and its policy allows none.
      const held = await send("/api/web/mail/mail_synthetic-held/html", {
        as: "reader",
        headers: frame,
      });
      expect(held.response.status).toBe(200);
      expect(held.text).not.toContain("/image/");
      expect(held.text).toContain('src="data:image/png;base64,iVBORw0KGgo="');
      expect(held.response.headers.get("content-security-policy")).toContain(
        `img-src data: ${origin}/api/web/mail/mail_synthetic-held/inline/;`,
      );
      // The route refuses its images, also one a sender computed the key of.
      expect((await send(path, { as: "reader", headers: asImage })).response.status).toBe(403);
      expect(asked).toEqual([]);

      // "Show images" loads the frame again with marked paths, which the route serves.
      const shown = await send("/api/web/mail/mail_synthetic-held/html?images=shown", {
        as: "reader",
        headers: frame,
      });
      expect(shown.text).toContain(`<img src="${path}?shown" alt="Offer" loading="lazy">`);
      expect(shown.text).toContain(`url(&quot;${path}?shown&quot;)`);
      expect(shown.response.headers.get("content-security-policy")).toContain(
        `img-src data: ${origin}/api/web/mail/mail_synthetic-held/image/ `,
      );
      const served = await send(`${path}?shown`, { as: "reader", headers: asImage });
      expect(served.response.status).toBe(200);
      expect(asked).toEqual([image]);
      // Also from an isolate that did not serve the frame: it cleans for the addresses.
      clearImageMaps();
      const again = await send(`${path}?shown`, { as: "reader", headers: asImage });
      expect(again.response.status).toBe(200);

      // The mail page offers the button.
      const page = await send("/m/mail_synthetic-held", { as: "reader" });
      expect(page.text).toContain("Show images");

      // A mail that may load names its images as ADR 0016 does.
      gate.load = true;
      const loads = await send("/api/web/mail/mail_synthetic-held/html", {
        as: "reader",
        headers: frame,
      });
      expect(loads.text).toContain(`<img src="${path}" alt="Offer" loading="lazy">`);
    } finally {
      gate.load = true;
      fetched.mockImplementation(certs);
    }
  });

  it("serves a mail's own image parts (cid:) only to its frame", async () => {
    await clearMail(env.MAIL_CATALOG);
    await env.MAIL_ARCHIVE.put(
      "synthetic/web-app/inline-html",
      '<p>Stamp <img src="cid:stamp@example.invalid" alt="Stamp"></p>',
    );
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    await env.MAIL_ARCHIVE.put("synthetic/web-app/inline-png", png);
    const hash = await digest(png);
    const text = new TextEncoder().encode("Not an image.");
    await env.MAIL_ARCHIVE.put("synthetic/web-app/inline-text", text);
    const part = (index: number, entry: Record<string, unknown>) => ({
      index,
      filename: null,
      mimeType: "image/png",
      key: "synthetic/web-app/inline-png",
      size: png.byteLength,
      sha256: hash,
      contentId: `<part-${index}@example.invalid>`,
      representation: "mime-decoded-attachment",
      ...entry,
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-inline", {
      bodyHtmlKey: "synthetic/web-app/inline-html",
      attachments: [
        part(0, { contentId: "<stamp@example.invalid>" }),
        // Declared as an image, but its bytes are not one.
        part(1, {
          key: "synthetic/web-app/inline-text",
          size: text.byteLength,
          sha256: await digest(text),
        }),
        // Declared as another image type: served as the type its bytes are.
        part(2, { mimeType: "image/jpeg" }),
        // Without a Content-ID: no image of the frame, but an attachment's picture.
        part(3, { contentId: null }),
        // Not an image fumi shows.
        part(4, { mimeType: "image/svg+xml" }),
      ],
    });
    const frame = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };
    const document = await send("/api/web/mail/mail_synthetic-inline/html", {
      as: "reader",
      headers: frame,
    });
    const path = "/api/web/mail/mail_synthetic-inline/inline/0";
    expect(document.text).toContain(`<img src="${path}" alt="Stamp" loading="lazy">`);
    expect(document.text).not.toContain("cid:");

    const asImage = { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" };
    const { response, text: served } = await send(path, { as: "reader", headers: asImage });
    expect(response.status).toBe(200);
    expect(served.length).toBeGreaterThan(0);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/png",
      "content-length": String(png.byteLength),
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    const head = await send(path, { method: "HEAD", as: "reader", headers: asImage });
    expect([head.response.status, head.text]).toEqual([200, ""]);
    const typed = await send("/api/web/mail/mail_synthetic-inline/inline/2", {
      method: "HEAD",
      as: "reader",
      headers: asImage,
    });
    expect([typed.response.status, typed.response.headers.get("content-type")]).toEqual([
      200,
      "image/png",
    ]);
    const picture = await send("/api/web/mail/mail_synthetic-inline/inline/3", {
      method: "HEAD",
      as: "reader",
      headers: asImage,
    });
    expect(picture.response.status).toBe(200);
    // Only an image of this origin's pages, under mail:read, after sign-in.
    for (const headers of [
      {},
      frame,
      scriptCall,
      { "sec-fetch-dest": "image", "sec-fetch-site": "cross-site" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const refused = await send(path, { as: "reader", headers });
      expect([headers, refused.response.status]).toEqual([headers, 403]);
    }
    expect(
      (await send(path, { as: "reader", method: "POST", headers: asImage })).response.status,
    ).toBe(405);
    expect((await send(path, { as: "importer", headers: asImage })).response.status).toBe(403);
    expect((await send(path, { headers: asImage })).response.status).toBe(401);
    for (const absent of [
      "/api/web/mail/mail_synthetic-inline/inline/1",
      "/api/web/mail/mail_synthetic-inline/inline/4",
      "/api/web/mail/mail_synthetic-inline/inline/5",
      "/api/web/mail/mail_synthetic-inline/inline/00",
      "/api/web/mail/mail_synthetic-absent/inline/0",
      "/api/web/mail/mail_synthetic-inline/%69nline/0",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const refused = await send(absent, { as: "reader", headers: asImage });
      expect([absent, refused.response.status]).toEqual([absent, 404]);
    }
  });

  it("serves a mail's attachments only as files saved from its page", async () => {
    await clearMail(env.MAIL_CATALOG);
    const pdf = new TextEncoder().encode("%PDF-1.4 synthetic");
    await env.MAIL_ARCHIVE.put("synthetic/web-app/attachment", pdf);
    const part = (index: number, entry: Record<string, unknown>) => ({
      index,
      filename: `取引報告書 "${index}".pdf`,
      mimeType: "application/pdf",
      key: "synthetic/web-app/attachment",
      size: pdf.byteLength,
      sha256: "a".repeat(64),
      representation: "mime-decoded-attachment",
      ...entry,
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-attachment", {
      attachments: [
        part(0, {}),
        // A sender's HTML is saved like any file; a body text part is no attachment.
        part(1, { filename: null, mimeType: "text/html" }),
        part(2, { representation: "mime-body-text-part" }),
      ],
    });
    // The page links each attachment to its download.
    const page = await send("/m/mail_synthetic-attachment", { as: "reader" });
    expect(page.text).toContain('href="/api/web/mail/mail_synthetic-attachment/attachment/0"');
    expect(page.text).toContain('href="/api/web/mail/mail_synthetic-attachment/attachment/1"');
    expect(page.text).not.toContain("attachment/2");

    const link = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" };
    const asDownload = { ...link, "sec-fetch-dest": "empty" };
    const path = "/api/web/mail/mail_synthetic-attachment/attachment/0";
    const { response, text } = await send(path, { as: "reader", headers: asDownload });
    expect(response.status).toBe(200);
    expect(text).toBe("%PDF-1.4 synthetic");
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-length": String(pdf.byteLength),
      "content-disposition": `attachment; filename="_____ _0_.pdf"; filename*=UTF-8''%E5%8F%96%E5%BC%95%E5%A0%B1%E5%91%8A%E6%9B%B8%20%220%22.pdf`,
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    const named = await send("/api/web/mail/mail_synthetic-attachment/attachment/1", {
      as: "reader",
      headers: { ...link, "sec-fetch-dest": "document" },
    });
    expect([named.response.status, named.response.headers.get("content-type")]).toEqual([
      200,
      "application/octet-stream",
    ]);
    expect(named.response.headers.get("content-disposition")).toContain('filename="attachment-1"');
    const head = await send(path, { method: "HEAD", as: "reader", headers: asDownload });
    expect([head.response.status, head.text, head.response.headers.get("content-length")]).toEqual([
      200,
      "",
      String(pdf.byteLength),
    ]);
    // Only a link on fumi's own pages, under mail:read, after sign-in.
    for (const headers of [
      {},
      scriptCall,
      { ...link, "sec-fetch-dest": "iframe" },
      { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors" },
      { ...link, "sec-fetch-site": "cross-site", "sec-fetch-dest": "empty" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const refused = await send(path, { as: "reader", headers });
      expect([headers, refused.response.status]).toEqual([headers, 403]);
    }
    // A followed link from elsewhere (pasted, or back from a sign-in) gets the mail's page.
    for (const site of ["cross-site", "none"]) {
      // oxlint-disable-next-line no-await-in-loop -- Two requests in a fixed order.
      const elsewhere = await send(path, {
        as: "reader",
        headers: { ...link, "sec-fetch-site": site, "sec-fetch-dest": "document" },
      });
      expect([elsewhere.response.status, elsewhere.response.headers.get("location")]).toEqual([
        303,
        "/m/mail_synthetic-attachment",
      ]);
    }
    expect(
      (await send(path, { as: "reader", method: "POST", headers: asDownload })).response.status,
    ).toBe(405);
    expect((await send(path, { as: "importer", headers: asDownload })).response.status).toBe(403);
    expect((await send(path, { headers: asDownload })).response.status).toBe(401);
    for (const absent of [
      "/api/web/mail/mail_synthetic-attachment/attachment/2",
      "/api/web/mail/mail_synthetic-attachment/attachment/3",
      "/api/web/mail/mail_synthetic-attachment/attachment/00",
      "/api/web/mail/mail_synthetic-attachment/attachment/01",
      "/api/web/mail/mail_synthetic-attachment/attachment/10000",
      "/api/web/mail/mail_synthetic-attachment/attachment/-1",
      "/api/web/mail/mail_synthetic-attachment/attachment/part_0",
      "/api/web/mail/mail_synthetic-attachment/attachment/0/",
      "/api/web/mail/mail_synthetic%2Dattachment/attachment/0",
      "/api/web/mail/synthetic-attachment/attachment/0",
      "/api/web/mail/mail_synthetic-absent/attachment/0",
      "/api/web/mail/mail_synthetic-attachment/%61ttachment/0",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const refused = await send(absent, { as: "reader", headers: asDownload });
      expect([absent, refused.response.status]).toEqual([absent, 404]);
    }
  });

  it("serves a PDF attachment's bytes only to a script of fumi's pages", async () => {
    await clearMail(env.MAIL_CATALOG);
    const pdf = new TextEncoder().encode("%PDF-1.4 synthetic");
    await env.MAIL_ARCHIVE.put("synthetic/web-app/pdf", pdf);
    const part = (index: number, entry: Record<string, unknown>) => ({
      index,
      filename: "statement.pdf",
      mimeType: "application/pdf",
      key: "synthetic/web-app/pdf",
      size: pdf.byteLength,
      sha256: "a".repeat(64),
      representation: "mime-decoded-attachment",
      ...entry,
    });
    await insertMail(env.MAIL_CATALOG, "synthetic-pdf", {
      attachments: [
        part(0, {}),
        // A file of no declared type, named as a PDF.
        part(1, { mimeType: "application/octet-stream", filename: "scan.PDF" }),
        // Not drawn as a PDF: another type, a body text part, recorded too large.
        part(2, { mimeType: "text/html", filename: "statement.pdf" }),
        part(3, { representation: "mime-body-text-part" }),
        part(4, { size: MAIL_PAGE_LIMITS.pdfBytes + 1 }),
        // The older name of the type.
        part(5, { mimeType: "application/x-pdf" }),
      ],
    });
    const path = "/api/web/mail/mail_synthetic-pdf/pdf/0";
    const { response, text } = await send(path, { as: "reader", headers: scriptCall });
    expect(response.status).toBe(200);
    expect(text).toBe("%PDF-1.4 synthetic");
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "application/pdf",
      "content-length": String(pdf.byteLength),
      "content-disposition": "attachment",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    const named = await send("/api/web/mail/mail_synthetic-pdf/pdf/1", {
      as: "reader",
      headers: scriptCall,
    });
    expect(named.response.status).toBe(200);
    const older = await send("/api/web/mail/mail_synthetic-pdf/pdf/5", {
      as: "reader",
      headers: scriptCall,
    });
    expect(older.response.status).toBe(200);
    // Only a script's same-origin request, under mail:read, after sign-in.
    const link = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" };
    for (const headers of [
      {},
      { ...link, "sec-fetch-dest": "document" },
      { ...link, "sec-fetch-dest": "empty" },
      { ...link, "sec-fetch-dest": "iframe" },
      { "sec-fetch-dest": "embed", "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors" },
      { ...scriptCall, "x-requested-with": "fetch" },
      { ...scriptCall, "sec-fetch-site": "cross-site" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const refused = await send(path, { as: "reader", headers });
      expect([headers, refused.response.status]).toEqual([headers, 403]);
    }
    for (const method of ["HEAD", "POST"])
      expect(
        // oxlint-disable-next-line no-await-in-loop -- Two requests in a fixed order.
        (await send(path, { as: "reader", method, headers: scriptCall })).response.status,
      ).toBe(405);
    expect((await send(path, { as: "importer", headers: scriptCall })).response.status).toBe(403);
    expect((await send(path, { headers: scriptCall })).response.status).toBe(401);
    for (const absent of [
      "/api/web/mail/mail_synthetic-pdf/pdf/2",
      "/api/web/mail/mail_synthetic-pdf/pdf/3",
      "/api/web/mail/mail_synthetic-pdf/pdf/4",
      "/api/web/mail/mail_synthetic-pdf/pdf/6",
      "/api/web/mail/mail_synthetic-pdf/pdf/00",
      "/api/web/mail/mail_synthetic-absent/pdf/0",
      "/api/web/mail/mail_synthetic-pdf/%70df/0",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const refused = await send(absent, { as: "reader", headers: scriptCall });
      expect([absent, refused.response.status]).toEqual([absent, 404]);
    }
    // Not from an extraction that is no longer current.
    await env.MAIL_CATALOG.prepare(
      "UPDATE archive_sources SET raw_state='missing' WHERE external_id='synthetic-pdf'",
    ).run();
    expect((await send(path, { as: "reader", headers: scriptCall })).response.status).toBe(404);
  });

  it("serves files with cache headers that fit their names", async () => {
    const hashed = await send("/assets/app-synthetic.css", { as: "reader" });
    expect(hashed.response.status).toBe(200);
    expect(hashed.response.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(hashed.response.headers.get("x-content-type-options")).toBe("nosniff");
    // A worker among the files runs under this policy, not the page's.
    expect(hashed.response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'",
    );
    const named = await Promise.all(
      ["/sw.js", "/manifest.webmanifest"].map(async (path) => send(path, { as: "reader" })),
    );
    expect(
      named.map(({ response }) => [response.status, response.headers.get("cache-control")]),
    ).toEqual([
      [200, "no-cache"],
      [200, "no-cache"],
    ]);
    expect(named.map(({ response }) => response.headers.get("content-security-policy"))).toEqual([
      null,
      null,
    ]);
    expect((await send("/sw.js", { as: "reader", method: "POST" })).text).toBe(
      '{"error":{"code":"method_not_allowed"}}',
    );
  });

  it("answers a server function only for a script's same-origin call", async () => {
    expect(getSession.url.startsWith("/api/web/fn/")).toBe(true);
    const called = await send(getSession.url, { as: "reader", headers: scriptCall });
    expect(called.response.status).toBe(200);
    expect(called.response.headers.get("cache-control")).toBe("no-store");
    expect(called.response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(called.text).toContain("user:reader");
    expect(called.text).toContain("mail:read");

    expect((await send(getSession.url, { headers: scriptCall })).response.status).toBe(401);
    const refused = '{"error":{"code":"cross_site_request"}}';
    const call = async (headers: Record<string, string>, method = "GET") =>
      (await send(getSession.url, { as: "reader", headers, method })).text;
    // Each of the three headers is required.
    expect(
      await Promise.all(
        Object.keys(scriptCall).map(async (drop) =>
          call(Object.fromEntries(Object.entries(scriptCall).filter(([name]) => name !== drop))),
        ),
      ),
    ).toEqual([refused, refused, refused]);
    // A frame, a navigation or an image from fumi's own origin is not a script's call,
    // and neither is a request from a sibling site.
    expect(
      await Promise.all(
        [
          { "sec-fetch-dest": "document" },
          { "sec-fetch-dest": "iframe" },
          { "sec-fetch-dest": "image" },
          { "sec-fetch-site": "same-site" },
          { "sec-fetch-site": "none" },
        ].map(async (changed) => call({ ...scriptCall, ...changed })),
      ),
    ).toEqual([refused, refused, refused, refused, refused]);
    // A call that changes state must also name this origin.
    expect(await call(scriptCall, "POST")).toBe(refused);
    expect(
      await Promise.all(
        ["PUT", "DELETE", "PATCH"].map(async (method) => call({ ...scriptCall, origin }, method)),
      ),
    ).toEqual(Array.from({ length: 3 }, () => '{"error":{"code":"method_not_allowed"}}'));
    expect((await send("/api/web/other", { as: "reader" })).text).toBe(
      '{"error":{"code":"not_found"}}',
    );
  });

  it("holds a server function to the same headers under an encoded path", async () => {
    // Start decodes the path before it looks for a server function, so these spellings
    // are page paths to src/http/http.ts and src/web/web-app.ts and a server function to Start.
    const id = getSession.url.slice("/api/web/fn/".length);
    const spellings = [`/%61pi/web/fn/${id}`, `/a%70i/web/fn/${id}`, `/%61%70%69/web/fn/${id}`];
    const notScriptCalls: Record<string, string>[] = [
      { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" },
      { "sec-fetch-site": "same-origin", "sec-fetch-dest": "document" },
      { "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" },
      { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" },
      { ...scriptCall, "sec-fetch-site": "same-site" },
      {},
    ];
    const answers = await Promise.all(
      spellings.flatMap((path) =>
        notScriptCalls.map(async (headers) => {
          const { response, text } = await send(path, { as: "reader", headers });
          return [path, response.status, text.includes("user:reader")];
        }),
      ),
    );
    expect(answers).toEqual(
      spellings.flatMap((path) => notScriptCalls.map(() => [path, 403, false])),
    );
    // An encoded spelling that still begins with /api/ is an API path: not found.
    expect((await send(`/api/%77eb/fn/${id}`, { as: "reader", headers: scriptCall })).text).toBe(
      '{"error":{"code":"not_found"}}',
    );
    // HEAD passes the page's method check; Start does not run a function for it.
    const head = await send(spellings[0]!, { as: "reader", headers: scriptCall, method: "HEAD" });
    expect(head.response.status).toBe(405);
  });

  it("shows the notification controls once the key pair is set", async () => {
    expect((await send("/settings", { as: "reader" })).text).toContain(
      "Notifications are not set up on the server.",
    );
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
    ])) as CryptoKeyPair;
    const base64url = (value: string) =>
      value.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    const point = new Uint8Array(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    );
    const keys = {
      WEB_PUSH_VAPID: JSON.stringify({
        publicKey: base64url(btoa(String.fromCharCode(...point))),
        privateKey: ((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d,
      }),
    };
    // A sign-in that cannot read mail gets no notification controls and no key.
    const limited = await send("/settings", { as: "importer", with: keys });
    expect(limited.text).toContain("This sign-in may not use notifications.");
    expect(limited.text).not.toContain(JSON.parse(keys.WEB_PUSH_VAPID).publicKey);
    // A failed read of the devices costs that section, not the page.
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failing = {
      prepare() {
        throw new Error("Synthetic D1 failure");
      },
    } as unknown as D1Database;
    const failed = await send("/settings", {
      as: "reader",
      with: { ...keys, MAIL_CATALOG: failing },
    });
    expect(failed.response.status).toBe(200);
    expect(failed.text).toContain("user:reader");
    expect(failed.text).toContain("Notifications could not be loaded.");
    expect(logged.mock.calls).toContainEqual([
      JSON.stringify({ event: "web_push_state_failed", error: "Error" }),
    ]);
    logged.mockRestore();

    const page = await send("/settings", { as: "reader", with: keys });
    expect(page.response.status).toBe(200);
    expect(page.text).toContain('aria-label="Notify this device"');
    expect(page.text).not.toContain("Notifications are not set up");
    // The private key stays on the Worker.
    expect(page.text).not.toContain(JSON.parse(keys.WEB_PUSH_VAPID).privateKey);

    // Sending is a POST: it also has to name this origin.
    const object = (key: string, value: unknown) => ({
      t: 10,
      i: 0,
      p: { k: [key], v: [value] },
      o: 0,
    });
    const call = {
      as: "reader",
      with: keys,
      method: "POST",
      // Start's own encoding of { data: { device: "none" } }.
      body: JSON.stringify({
        t: object("data", { ...object("device", { t: 1, s: "none" }), i: 1 }),
        f: 127,
        m: [],
      }),
    };
    const unnamed = await send(sendTestPush.url, { ...call, headers: scriptCall });
    expect(unnamed.text).toBe('{"error":{"code":"cross_site_request"}}');
    const sent = await send(sendTestPush.url, {
      ...call,
      headers: {
        ...scriptCall,
        origin,
        "content-type": "application/json",
        "x-tsr-serverfn": "true",
      },
    });
    expect(sent.response.status).toBe(200);
    // There is no such device.
    expect(sent.text).toContain('"gone"');
  });

  it("serves a BIMI logo only as an image of fumi's own pages, cached by its hash", async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const sha = "b".repeat(64);
    await env.MAIL_ARCHIVE.put(`derived/bimi-v1/logo/${sha}.png`, png);
    const path = `/api/web/bimi/${sha}.png`;
    const asImage = { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" };
    const { response } = await send(path, { as: "reader", headers: asImage });
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/png",
      "content-length": String(png.byteLength),
      "content-disposition": "attachment",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=31536000, immutable",
    });
    const head = await send(path, { method: "HEAD", as: "reader", headers: asImage });
    expect([head.response.status, head.text]).toEqual([200, ""]);
    expect(head.response.headers.get("content-length")).toBe(String(png.byteLength));
    for (const method of ["GET", "HEAD"]) {
      const missing = `/api/web/bimi/${"c".repeat(64)}.png`;
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const { response: none } = await send(missing, { method, as: "reader", headers: asImage });
      expect([method, none.status]).toEqual([method, 404]);
    }
    for (const headers of [
      {},
      { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin" },
      scriptCall,
      { "sec-fetch-dest": "image", "sec-fetch-site": "cross-site" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const refused = await send(path, { as: "reader", headers });
      expect([headers, refused.response.status]).toEqual([headers, 403]);
    }
    expect((await send(path, { as: "importer", headers: asImage })).response.status).toBe(403);
    expect((await send(path, { headers: asImage })).response.status).toBe(401);
    for (const absent of [
      `/api/web/bimi/${"c".repeat(64)}.png`,
      `/api/web/bimi/${sha.toUpperCase()}.png`,
      `/api/web/bimi/${sha}`,
      `/api/web/%62imi/${sha}.png`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- A fixed list in order.
      const missing = await send(absent, { as: "reader", headers: asImage });
      expect([absent, missing.response.status === 200]).toEqual([absent, false]);
    }
  });

  it("does not redirect to another host", async () => {
    const paths = ["//evil.example/", "//evil.example", "/\\evil.example", "/%2F%2Fevil.example"];
    const answers = await Promise.all(paths.map(async (path) => send(path, { as: "reader" })));
    expect(
      answers.map(({ response }) => {
        const location = response.headers.get("location");
        return location === null || new URL(location, origin).origin === origin;
      }),
    ).toEqual([true, true, true, true]);
  });
});

describe("list order", () => {
  it("puts a mail before an SMS of the same time, on the Worker and in the browser alike", () => {
    const rows = [
      { time: "2026-12-11T06:00:00.000Z", id: "sms_00000000-0000-4000-8000-000000000001" },
      { time: null, id: "mail_none" },
      { time: "2026-12-11T06:00:00.000Z", id: "mail_a" },
      { time: "2026-12-11T07:00:00.000Z", id: "sms_00000000-0000-4000-8000-000000000002" },
      { time: "2026-12-11T06:00:00.000Z", id: "mail_b" },
      { time: "2026-12-11T06:00:00.000Z", id: "sms_00000000-0000-4000-8000-000000000003" },
    ];
    expect(rows.toSorted(newestFirst).map((row) => row.id)).toEqual([
      "sms_00000000-0000-4000-8000-000000000002",
      "mail_b",
      "mail_a",
      "sms_00000000-0000-4000-8000-000000000003",
      "sms_00000000-0000-4000-8000-000000000001",
      "mail_none",
    ]);
  });
});
