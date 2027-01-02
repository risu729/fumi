import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_PUSH_LIMITS, pushMail } from "../src/plugins/web-push.ts";
import type { MailPushEnvironment } from "../src/push/mail-text.ts";
import { compileShadowRouter } from "../src/routing/routing.ts";
import { countTrips } from "./count-trips.ts";
import { openPush, pushDevice, vapidPair } from "./push-device.ts";
import { insertMail, insertOutcome } from "./synthetic-live-mail.ts";

// Synthetic live mail and subscriptions only.
const NOW = Date.UTC(2026, 11, 12, 8, 30);
const MINUTE = 60_000;
const OWNER = "user:synthetic-owner";
const sha256 = "a".repeat(64);

let configured: MailPushEnvironment;
const grants = (scopes: string[]) => JSON.stringify({ [OWNER]: { scopes, fromAddresses: [] } });

/** One subscription of the owner, with keys a browser would send. */
async function subscribe(principal = OWNER, path = "synthetic-phone") {
  const device = await pushDevice(path);
  const { endpoint, keys } = device.subscription;
  await env.MAIL_CATALOG.prepare(
    "INSERT INTO web_push_subscriptions(endpoint,principal_id,p256dh,auth,created_at) VALUES(?,?,?,?,0)",
  )
    .bind(endpoint, principal, keys.p256dh, keys.auth)
    .run();
  return device;
}
let phone: Awaited<ReturnType<typeof subscribe>>;

/** What a push says, read as the browser does. */
const open = async (body: Uint8Array, to: typeof phone): Promise<unknown> =>
  JSON.parse(await openPush(body, to));

/** A new live mail that may notify, received `ago` before NOW. */
async function mail(
  id: string,
  options: {
    ago?: number;
    code?: { value: string; display: string; expiresAt?: number };
    messageId?: string;
    subject?: string;
    from?: string;
  } = {},
) {
  const receivedAt = new Date(NOW - (options.ago ?? MINUTE)).toISOString();
  const rawKey = await insertMail(env.MAIL_CATALOG, id, {
    receivedAt,
    preview: "Preview",
    ...(options.code ? { code: options.code } : {}),
    metadata: {
      subject: options.subject ?? `Subject ${id}`,
      from: { name: "", address: options.from ?? "sender@example.invalid" },
      to: [{ name: "", address: "owner@example.invalid" }],
      ...(options.messageId ? { messageId: options.messageId } : {}),
    },
  });
  await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET notify_events=1 WHERE raw_key=?")
    .bind(rawKey)
    .run();
  return rawKey;
}

async function signInLink(rawKey: string, expiresAt = NOW + 9 * MINUTE) {
  await env.MAIL_CATALOG.prepare(`INSERT INTO mail_sign_in_links(raw_key,raw_sha256,link_url,link_host,
      domain,addressed,candidates_json,hosts_json,expires_at,lifetime_stated,updated_at)
    VALUES(?,?,?,?,?,1,'[]','[]',?,1,0)`)
    .bind(
      rawKey,
      sha256,
      `https://app.example.invalid/login/${"b2".repeat(10)}`,
      "app.example.invalid",
      "example.invalid",
      expiresAt,
    )
    .run();
}

async function ownerLane(rawKey: string, state: string, plugin = "synthetic-owner") {
  await env.MAIL_CATALOG.prepare(
    `INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,grant_fields_json,state,created_at,updated_at)
     VALUES(?,?,?,1,1,?,0,'synthetic/manifest',?,'{}','{}',?,'[]',?,0,0)`,
  )
    .bind(crypto.randomUUID(), rawKey, `owner:${plugin}`, sha256, plugin, sha256, state)
    .run();
}

/** A dispatch configuration: one exclusive owner of mail whose subject has "確認", an
 * ignore rule for subjects starting with "Noise", and two rules with push: one sender's
 * mail (to the classifier) and subjects starting with "Muted" (ignored). */
async function configuration(enabled = true, extra: object[] = []) {
  const manifest = JSON.stringify({
    schemaVersion: 1,
    pluginId: "synthetic-owner",
    version: "1.0.0",
    protocol: "fumi-offer-v1",
    mode: "exclusive",
    inputFields: ["subject"],
    capabilities: ["offer"],
    match: 'subject.contains("確認")',
  });
  const router = await compileShadowRouter(
    {
      schemaVersion: 1,
      adoptions: [{ pluginId: "synthetic-owner", ref: "owner", priority: 1, enabled: true }],
      rules: [
        {
          id: "synthetic-noise",
          priority: 10,
          match: 'subject.startsWith("Noise")',
          outcome: "ignore",
        },
        {
          id: "synthetic-family",
          priority: 20,
          match: 'from == "family@example.invalid"',
          outcome: "unresolved",
          push: true,
        },
        {
          id: "synthetic-muted",
          priority: 30,
          match: 'subject.startsWith("Muted")',
          outcome: "ignore",
          push: true,
        },
        // Push only: decides nothing, pushes unless an ignore rule without push decided.
        { id: "synthetic-alert", priority: 40, match: 'subject.endsWith("Alert")', push: true },
        // The owner's live rule for codes and sign-in links (ADR 0017 item 15, as amended).
        { id: "synthetic-code", priority: 1, match: "hasCode || hasSignInLink", push: true },
        ...extra,
      ],
      fallback: "unresolved",
    },
    [{ json: manifest }],
  );
  return async () => ({ stored: { enabled }, owners: [{ pluginId: "synthetic-owner" }], router });
}

/** The push service, answering every request with `status`. */
function pushService(status = 201) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(null, { status }));
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
  const vapid = await vapidPair();
  configured = {
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    API_ORIGIN: "https://mail.example.invalid",
    WEB_PUSH_VAPID: JSON.stringify(vapid),
    MAIL_GRANTS: grants(["mail:read"]),
  };
});
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    [
      "plugin_deliveries",
      "routing_auth_domains",
      "web_push_subscriptions",
      "routing_dispatch_outbox",
      "routing_dispatch_jobs",
      "mail_sign_in_links",
      "mail_previews",
      "mail_extractions",
      "archive_sources",
    ].map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
  phone = await subscribe();
});
afterEach(() => vi.restoreAllMocks());

const push = async (rawKey: string, options: { final?: boolean; enabled?: boolean } = {}) =>
  pushMail(configured, rawKey, {
    final: options.final ?? false,
    now: NOW,
    configuration: await configuration(options.enabled ?? true),
    rulePushStored: async () => true,
  });

describe("mail push (ADR 0017 item 15)", () => {
  it("pushes a new code once, naming the sender and carrying the code", async () => {
    const fetched = pushService();
    const rawKey = await mail("code", {
      code: { value: "482913", display: "482 913", expiresAt: NOW + 4 * MINUTE },
    });
    expect(await push(rawKey)).toEqual({ status: "pushed", devices: 1, accepted: 1 });
    expect(fetched).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetched.mock.calls[0]!;
    expect(endpoint).toBe("https://fcm.googleapis.com/fcm/send/synthetic-phone");
    // Kept by the push service until the code expires.
    expect(new Headers(init?.headers).get("ttl")).toBe(String(4 * 60));
    // A retry, another round or another attempt sends nothing more.
    expect(await push(rawKey)).toEqual({ status: "already_pushed" });
    expect(await push(rawKey, { final: true })).toEqual({ status: "already_pushed" });
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT raw_key,plugin_id,state,attempts,dedupe_key,payload_json,result_json FROM plugin_deliveries",
      ).all(),
    ).toMatchObject({
      results: [
        {
          raw_key: rawKey,
          plugin_id: "web-push",
          state: "handled",
          attempts: 1,
          dedupe_key: null,
          // The code is not stored with the push.
          payload_json: null,
          result_json: '{"reason":"code","devices":1,"accepted":1}',
        },
      ],
    });
  });

  it("builds the notification from the sender, the code or the link's host", async () => {
    const fetched = pushService();
    const code = await mail("code", {
      code: { value: "482913", display: "482 913", expiresAt: NOW + 4 * MINUTE },
    });
    const link = await mail("link");
    await signInLink(link);
    // Cloudflare authenticated the sender's domain, as routing stored it for these bytes…
    const authenticated = (rawKey: string, domain: string) =>
      env.MAIL_CATALOG.prepare(
        "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at) VALUES(?,?,?,'pass',0)",
      )
        .bind(rawKey, sha256, domain)
        .run();
    await authenticated(code, "example.invalid");
    await authenticated(link, "example.invalid");
    // …whatever the case of the address (the tag is in lower case; a direction character
    // never reaches the notification)…
    const upper = await mail("upper-case", {
      code: { value: "112233", display: "112233", expiresAt: NOW + 4 * MINUTE },
      from: "Sen\u202eder@EXAMPLE.invalid",
    });
    await authenticated(upper, "example.invalid");
    // …another domain than the From address's…
    const other = await mail("other-domain", {
      code: { value: "135790", display: "135790", expiresAt: NOW + 4 * MINUTE },
      from: "Sender@Elsewhere.invalid",
    });
    await authenticated(other, "example.invalid");
    // …or nothing could be read.
    const unread = await mail("unread", {
      code: { value: "246802", display: "246802", expiresAt: NOW + 4 * MINUTE },
    });
    expect((await push(code)).status).toBe("pushed");
    expect((await push(link)).status).toBe("pushed");
    expect((await push(upper)).status).toBe("pushed");
    expect((await push(other)).status).toBe("pushed");
    expect((await push(unread)).status).toBe("pushed");
    const sent = await Promise.all(
      fetched.mock.calls.map(async ([, init]) =>
        open(new Uint8Array(await new Response(init!.body).arrayBuffer()), phone),
      ),
    );
    // A tap on a code opens the page with `copy=code`, which copies it; a newer code or
    // link from the same authenticated sender replaces the notification before it.
    expect(sent).toEqual([
      {
        title: "sender@example.invalid",
        body: "Code 482 913",
        path: "/m/mail_code?copy=code",
        tag: "from:sender@example.invalid",
        copy: "code",
      },
      {
        title: "sender@example.invalid",
        body: "Sign-in link · app.example.invalid",
        path: "/m/mail_link",
        tag: "from:sender@example.invalid",
      },
      {
        title: "Sender@EXAMPLE.invalid",
        body: "Code 112233",
        path: "/m/mail_upper-case?copy=code",
        tag: "from:sender@example.invalid",
        copy: "code",
      },
      // A sender that is not authenticated replaces nothing: its From may be forged.
      {
        title: "Sender@Elsewhere.invalid",
        body: "Code 135790",
        path: "/m/mail_other-domain?copy=code",
        copy: "code",
      },
      {
        title: "sender@example.invalid",
        body: "Code 246802",
        path: "/m/mail_unread?copy=code",
        copy: "code",
      },
    ]);
    // The URL itself never leaves fumi in a push.
    expect(JSON.stringify(sent)).not.toContain("/login/");
  });

  it("pushes nothing for old mail, expired codes, or mail without a code or link", async () => {
    const fetched = pushService();
    const old = await mail("old", {
      ago: MAIL_PUSH_LIMITS.maxAgeMs + 1,
      code: { value: "482913", display: "482913", expiresAt: NOW + MINUTE },
    });
    const expired = await mail("expired", {
      code: { value: "482913", display: "482913", expiresAt: NOW - 1 },
    });
    const expiredLink = await mail("expired-link");
    await signInLink(expiredLink, NOW - 1);
    const plain = await mail("plain");
    const notLive = await mail("not-live", {
      code: { value: "482913", display: "482913", expiresAt: NOW + MINUTE },
    });
    await env.MAIL_CATALOG.prepare("UPDATE archive_sources SET notify_events=0 WHERE raw_key=?")
      .bind(notLive)
      .run();
    for (const rawKey of [old, expired, expiredLink, plain, notLive, "ingest/missing/raw.eml"])
      // oxlint-disable-next-line no-await-in-loop -- One mail at a time.
      expect(await push(rawKey, { final: true })).toEqual({ status: "none" });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("does not push when an owner handled the mail or an ignore rule decides it", async () => {
    const fetched = pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const handled = await mail("handled", { code, subject: "確認コード" });
    await ownerLane(handled, "handled");
    // An owner the configuration no longer names, such as one at ingress, counts too.
    const handledElsewhere = await mail("handled-elsewhere", { code });
    await ownerLane(handledElsewhere, "handled", "synthetic-other");
    const ignored = await mail("ignored", { code, subject: "Noise 482913" });
    expect(await push(handled, { final: true })).toEqual({ status: "owner_handled" });
    expect(await push(handledElsewhere, { final: true })).toEqual({ status: "owner_handled" });
    expect(await push(ignored, { final: true })).toEqual({ status: "ignore_rule" });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("reads authDomain as routing does for a rule that names it (ADR 0017 item 9)", async () => {
    const fetched = pushService();
    const router = await compileShadowRouter(
      {
        schemaVersion: 1,
        adoptions: [],
        rules: [
          { id: "synthetic-code", priority: 0, match: "hasCode", push: true },
          {
            id: "synthetic-domain",
            priority: 1,
            match: 'authDomain == "example.com"',
            outcome: "ignore",
          },
        ],
        fallback: "unresolved",
      },
      [],
    );
    const load = async () => ({ stored: { enabled: true }, owners: [], router });
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const known = await mail("known-domain", { code });
    // As routing stored it for these bytes.
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at) VALUES(?,?,?,'pass',0)",
    )
      .bind(known, sha256, "example.com")
      .run();
    // No row and no original to read: routing holds it, and no rule can be read for it.
    const unreadable = await mail("unreadable", { code });
    const run = (rawKey: string) =>
      pushMail(configured, rawKey, {
        final: true,
        now: NOW,
        configuration: load,
        rulePushStored: async () => true,
      });
    expect(await run(known)).toEqual({ status: "ignore_rule" });
    expect(fetched).not.toHaveBeenCalled();
    expect(await run(unreadable)).toEqual({ status: "none" });
  });

  it("tags with the domain the rules read, without reading it again", async () => {
    const fetched = pushService();
    const router = await compileShadowRouter(
      {
        schemaVersion: 1,
        adoptions: [],
        rules: [
          { id: "synthetic-code", priority: 0, match: "hasCode", push: true },
          {
            id: "synthetic-domain",
            priority: 1,
            match: 'authDomain == "other.invalid"',
            outcome: "ignore",
            push: true,
          },
        ],
        fallback: "unresolved",
      },
      [],
    );
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    let domainReads = 0;
    const database = new Proxy(env.MAIL_CATALOG, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        if (key !== "withSession") return value.bind(target) as unknown;
        return (constraint: string) =>
          new Proxy(target.withSession(constraint), {
            get(session, name) {
              const member: unknown = Reflect.get(session, name);
              if (typeof member !== "function") return member;
              return (...args: unknown[]) => {
                if (name === "prepare" && String(args[0]).includes("FROM routing_auth_domains"))
                  domainReads++;
                return Reflect.apply(member, session, args) as unknown;
              };
            },
          });
      },
    });
    const run = async (id: string, domain: string) => {
      const rawKey = await mail(id, { code });
      await env.MAIL_CATALOG.prepare(
        "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at) VALUES(?,?,?,'pass',0)",
      )
        .bind(rawKey, sha256, domain)
        .run();
      const result = await pushMail({ ...configured, MAIL_CATALOG: database }, rawKey, {
        final: true,
        now: NOW,
        configuration: async () => ({ stored: { enabled: true }, owners: [], router }),
        rulePushStored: async () => true,
      });
      expect(result.status).toBe("pushed");
      const init = fetched.mock.calls.at(-1)![1]!;
      return open(new Uint8Array(await new Response(init.body).arrayBuffer()), phone);
    };
    expect(await run("authenticated", "example.invalid")).toMatchObject({
      tag: "from:sender@example.invalid",
    });
    expect(await run("another-domain", "other.invalid")).not.toHaveProperty("tag");
    expect(await run("no-domain", "")).not.toHaveProperty("tag");
    expect(domainReads).toBe(3);
  });

  it("waits for an owner that has not answered, then pushes anyway", async () => {
    const fetched = pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const pending = await mail("pending", { code, subject: "確認コード" });
    expect(await push(pending)).toEqual({ status: "owner_pending" });
    await ownerLane(pending, "sending");
    expect(await push(pending)).toEqual({ status: "owner_pending" });
    expect(fetched).not.toHaveBeenCalled();
    expect((await push(pending, { final: true })).status).toBe("pushed");
    // An owner that declines or fails passes the mail on to the ordinary rules, so an
    // ignore rule still vetoes a push-only rule (ADR 0014 amendment).
    const declined = await mail("declined", { code, subject: "確認 Noise" });
    await ownerLane(declined, "not_applicable");
    const declinedNoise = await mail("declined-noise", { code, subject: "Noise 確認" });
    await ownerLane(declinedNoise, "not_applicable");
    const failed = await mail("failed", { code, subject: "Noise 確認です" });
    await ownerLane(failed, "dead");
    const failedAllowed = await mail("failed-allowed", { code, subject: "確認コード 失敗" });
    await ownerLane(failedAllowed, "dead");
    expect((await push(declined)).status).toBe("pushed");
    expect(await push(declinedNoise)).toEqual({ status: "ignore_rule" });
    expect(await push(failed)).toEqual({ status: "ignore_rule" });
    expect((await push(failedAllowed)).status).toBe("pushed");
  });

  it("pushes when an owner's answer was lost for good, as routing goes on to its rules", async () => {
    pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const rawKey = await mail("lost", { code, subject: "確認コード" });
    await ownerLane(rawKey, "uncertain");
    expect(await push(rawKey)).toEqual({ status: "owner_pending" });
    await env.MAIL_CATALOG.exec(
      "UPDATE routing_dispatch_outbox SET failure_code='reconciliation_exhausted'",
    );
    expect((await push(rawKey)).status).toBe("pushed");
  });

  it("does not wait for an owner that routing decided the mail without", async () => {
    pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const rawKey = await mail("decided", { code, subject: "確認コード" });
    await ownerLane(rawKey, "revoked");
    expect(await push(rawKey)).toEqual({ status: "owner_pending" });
    await insertOutcome(env.MAIL_CATALOG, rawKey, { state: "complete", outcome: "leave" });
    expect((await push(rawKey)).status).toBe("pushed");
  });

  it("reads all but the owner's answer while the offer runs, and claims only after it", async () => {
    const fetched = pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const counted = countTrips();
    // A rule that reads the sender's domain, as the live rules do.
    const rule = {
      id: "synthetic-domain",
      priority: 50,
      match: 'authDomain == "other.invalid"',
      outcome: "ignore",
    };
    const start = async (rawKey: string, after: Promise<unknown>) => {
      await env.MAIL_CATALOG.prepare(
        "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at) VALUES(?,?,'','',0)",
      )
        .bind(rawKey, sha256)
        .run();
      return pushMail({ ...configured, MAIL_CATALOG: counted.catalog }, rawKey, {
        final: false,
        after,
        now: NOW,
        configuration: await configuration(true, [rule]),
        rulePushStored: async () => true,
      });
    };
    /** The trips once no more are made. */
    const settled = async () => {
      let last = -1;
      while (counted.trips() !== last) {
        last = counted.trips();
        // oxlint-disable-next-line no-await-in-loop -- Watches until it is quiet.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return last;
    };
    const declined = await mail("offer-declined", { code, subject: "確認コード" });
    const answer = Promise.withResolvers<void>();
    const pushing = start(declined, answer.promise);
    const before = await settled();
    expect(before).toBeGreaterThan(0);
    expect(fetched).not.toHaveBeenCalled();
    expect(await env.MAIL_CATALOG.prepare("SELECT 1 FROM plugin_deliveries").first()).toBeNull();
    // The owner's answer is recorded while the push waits, and is what it reads.
    await ownerLane(declined, "not_applicable");
    answer.resolve();
    expect(await pushing).toEqual({ status: "pushed", devices: 1, accepted: 1 });
    // The owner lanes, the claim and the delivery's record.
    expect(counted.trips() - before).toBe(3);

    const handled = await mail("offer-handled", { code, subject: "確認コード" });
    const second = Promise.withResolvers<void>();
    const held = start(handled, second.promise);
    await settled();
    await ownerLane(handled, "handled");
    second.resolve();
    expect(await held).toEqual({ status: "owner_handled" });
    expect(fetched).toHaveBeenCalledOnce();
  });

  it("pushes by the time of day the mail was received", async () => {
    const fetched = pushService();
    // NOW is 08:30 UTC, 17:30 in Japan.
    const rule = {
      id: "synthetic-evening",
      priority: 50,
      match: 'receivedAt.timeIn("Asia/Tokyo") == "17:29"',
      push: true,
    };
    const pushAt = async (id: string, ago: number) =>
      pushMail(configured, await mail(id, { ago }), {
        final: false,
        now: NOW,
        configuration: await configuration(true, [rule]),
        rulePushStored: async () => true,
      });
    expect((await pushAt("evening-before", 2 * MINUTE)).status).toBe("none");
    expect(fetched).not.toHaveBeenCalled();
    await pushAt("evening", MINUTE);
    expect(fetched).toHaveBeenCalledOnce();
  });

  it("does not push a code that expired while the owner was asked", async () => {
    const fetched = pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const rawKey = await mail("offer-outlived", { code });
    const answer = Promise.withResolvers<void>();
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    const pushing = pushMail(configured, rawKey, {
      final: false,
      after: answer.promise,
      configuration: await configuration(),
      rulePushStored: async () => true,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    clock.mockReturnValue(NOW + 5 * MINUTE);
    answer.resolve();
    expect((await pushing).status).toBe("none");
    expect(fetched).not.toHaveBeenCalled();
  });

  it("decides by the newest rules when they changed while the owner was asked", async () => {
    const fetched = pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const rawKey = await mail("rules-changed", { code });
    // Read ahead from a rule set that is not the newest: none is stored here.
    const read = await configuration();
    const outdated = async () => ({ ...(await read()), stored: { enabled: true, id: 1 } });
    const pushing = (after?: Promise<void>) =>
      pushMail(configured, rawKey, {
        final: false,
        ...(after && { after }),
        now: NOW,
        configuration: outdated,
        rulePushStored: async () => true,
      });
    expect((await pushing(Promise.resolve())).status).toBe("none");
    expect(fetched).not.toHaveBeenCalled();
    expect((await pushing()).status).toBe("pushed");
  });

  it("does not spend the push when the devices cannot be read ahead", async () => {
    const fetched = pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const rawKey = await mail("devices-unread", { code });
    const failing = new Proxy(env.MAIL_CATALOG, {
      get(target, key) {
        // Only the devices are read outside a session.
        if (key === "prepare")
          return () => {
            throw new Error("Synthetic outage");
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      },
    });
    await expect(
      pushMail({ ...configured, MAIL_CATALOG: failing }, rawKey, {
        final: false,
        after: Promise.resolve(),
        now: NOW,
        configuration: await configuration(),
        rulePushStored: async () => true,
      }),
    ).rejects.toThrow("Synthetic outage");
    expect(fetched).not.toHaveBeenCalled();
    expect((await push(rawKey)).status).toBe("pushed");
  });

  it("does not wait under an ignore rule when a failing owner still falls through to ignore", async () => {
    const fetched = pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const failing = await mail("noise-failing", { code, subject: "Noise 確認" });
    expect(await push(failing)).toEqual({ status: "none" });
    await ownerLane(failing, "dead");
    expect(await push(failing)).toEqual({ status: "ignore_rule" });
    // Still unanswered after the last wait: the ignore rule decides, so no push.
    const silent = await mail("noise-silent", { code, subject: "Noise 確認" });
    expect(await push(silent, { final: true })).toEqual({ status: "none" });
    // Nothing could push it: no wait.
    const plain = await mail("noise-plain", { subject: "Noise 確認" });
    expect(await push(plain)).toEqual({ status: "none" });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("reads lanes as routing does: revoked is offered again, accepted settles", async () => {
    const fetched = pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    // A configuration change revokes an unsent offer; routing offers it again.
    const revoked = await mail("revoked", { code, subject: "確認コード" });
    await ownerLane(revoked, "revoked");
    expect(await push(revoked)).toEqual({ status: "owner_pending" });
    const accepted = await mail("accepted", { code, subject: "確認コード" });
    await ownerLane(accepted, "accepted");
    expect(await push(accepted, { final: true })).toEqual({ status: "owner_handled" });
    // An offer in flight to an owner the configuration no longer names holds the mail.
    const inFlight = await mail("in-flight", { code, subject: "確認" });
    await ownerLane(inFlight, "uncertain");
    const removed = async () => ({ ...(await (await configuration())()), owners: [] });
    expect(
      await pushMail(configured, inFlight, {
        final: false,
        now: NOW,
        configuration: removed,
        rulePushStored: async () => true,
      }),
    ).toEqual({ status: "owner_pending" });
    // A failed lane of an owner that is no longer a candidate falls through to the rules.
    const failedElsewhere = await mail("failed-elsewhere", { code, subject: "Noise" });
    await ownerLane(failedElsewhere, "rejected", "synthetic-other");
    expect(await push(failedElsewhere)).toEqual({ status: "ignore_rule" });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("pushes by rule with dispatch off, and not without a configuration or a push rule", async () => {
    pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    // Off, no owner holds the mail, and the rules still decide what pushes.
    const disabled = await mail("disabled", { code, subject: "確認" });
    expect((await push(disabled, { enabled: false })).status).toBe("pushed");
    const disabledNoise = await mail("disabled-noise", { code, subject: "Noise 確認" });
    expect(await push(disabledNoise, { enabled: false })).toEqual({ status: "ignore_rule" });
    // No rule can be read, or none asks for a push: nothing pushes, codes included.
    const missing = await mail("missing", { code, subject: "Plain" });
    expect(
      await pushMail(configured, missing, {
        final: false,
        now: NOW,
        configuration: async () => null,
        rulePushStored: async () => true,
      }),
    ).toEqual({ status: "none" });
    expect(await pushMail(configured, missing, { final: true, now: NOW })).toEqual({
      status: "none",
    });
  });

  it("pushes mail a rule with push decides, with any outcome (ADR 0017 item 16)", async () => {
    const fetched = pushService();
    const family = await mail("family", {
      from: "family@example.invalid",
      subject: "  週末の\n予定  ",
    });
    const muted = await mail("muted", { subject: "Muted digest" });
    const mutedCode = await mail("muted-code", {
      subject: "Muted 482913",
      code: { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE },
    });
    const plain = await mail("plain-rule", { subject: "Noise only" });
    const old = await mail("old-family", {
      from: "family@example.invalid",
      ago: MAIL_PUSH_LIMITS.maxAgeMs + 1,
    });
    expect((await push(family)).status).toBe("pushed");
    expect((await push(muted)).status).toBe("pushed");
    expect((await push(mutedCode)).status).toBe("pushed");
    // Without push, a rule pushes nothing for mail with no code or link; old mail neither.
    expect(await push(plain)).toEqual({ status: "ignore_rule" });
    expect(await push(old)).toEqual({ status: "none" });
    const sent = await Promise.all(
      fetched.mock.calls.map(async ([, init]) =>
        open(new Uint8Array(await new Response(init!.body).arrayBuffer()), phone),
      ),
    );
    expect(sent).toEqual([
      { title: "family@example.invalid", body: "週末の 予定", path: "/m/mail_family" },
      { title: "sender@example.invalid", body: "Muted digest", path: "/m/mail_muted" },
      // A code goes in the text whoever asked for the push.
      {
        title: "sender@example.invalid",
        body: "Code 482913",
        path: "/m/mail_muted-code?copy=code",
        copy: "code",
      },
    ]);
    expect(new Headers(fetched.mock.calls[0]![1]?.headers).get("ttl")).toBe(
      String(MAIL_PUSH_LIMITS.subjectTtlSeconds),
    );
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT result_json->>'reason' AS reason FROM plugin_deliveries ORDER BY created_at, raw_key",
      ).all(),
    ).toMatchObject({ results: expect.arrayContaining([{ reason: "rule" }, { reason: "code" }]) });
  });

  it("pushes mail a push-only rule matches, unless an ignore rule without push decided it", async () => {
    const fetched = pushService();
    const alert = await mail("alert", { subject: "Account Alert" });
    const noise = await mail("noise-alert", { subject: "Noise Alert" });
    expect((await push(alert)).status).toBe("pushed");
    expect(await push(noise)).toEqual({ status: "ignore_rule" });
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT raw_key,result_json->>'reason' AS reason FROM plugin_deliveries",
      ).all(),
    ).toMatchObject({ results: [{ raw_key: alert, reason: "rule" }] });
  });

  it("reads no configuration for mail without a code or link unless a stored rule pushes", async () => {
    const fetched = pushService();
    const plain = await mail("plain-stored", { from: "family@example.invalid" });
    const load = vi.fn(await configuration());
    // No stored rule set has a rule with push (none is stored here at all).
    expect(
      await pushMail(configured, plain, { final: true, now: NOW, configuration: load }),
    ).toEqual({ status: "none" });
    expect(load).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
  });

  it("does not push a rule's mail an owner handled, and waits for a pending owner", async () => {
    const fetched = pushService();
    const handled = await mail("handled-family", {
      from: "family@example.invalid",
      subject: "確認",
    });
    await ownerLane(handled, "handled");
    expect(await push(handled, { final: true })).toEqual({ status: "owner_handled" });
    const pending = await mail("pending-family", {
      from: "family@example.invalid",
      subject: "確認",
    });
    expect(await push(pending)).toEqual({ status: "owner_pending" });
    expect((await push(pending, { final: true })).status).toBe("pushed");
    // An owner that failed falls through to the deciding rule, so the rule's push fires.
    const failed = await mail("failed-family", {
      from: "family@example.invalid",
      subject: "確認",
    });
    await ownerLane(failed, "dead");
    expect((await push(failed)).status).toBe("pushed");
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it("pushes a copy of the same message once", async () => {
    const fetched = pushService();
    const code = { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE };
    const first = await mail("first", { code, messageId: "<synthetic@example.invalid>" });
    const copy = await mail("copy", { code, messageId: "<synthetic@example.invalid>" });
    // Another mail reusing the Message-ID with another code is its own push.
    const other = await mail("other", {
      code: { ...code, value: "111222", display: "111222" },
      messageId: "<synthetic@example.invalid>",
    });
    expect((await push(first)).status).toBe("pushed");
    expect(await push(copy)).toEqual({ status: "already_pushed" });
    expect((await push(other)).status).toBe("pushed");
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it("sends only to principals whose grant still reads mail", async () => {
    const fetched = pushService();
    await subscribe("user:synthetic-revoked", "synthetic-revoked");
    const rawKey = await mail("code", {
      code: { value: "482913", display: "482913", expiresAt: NOW + 4 * MINUTE },
    });
    const limited = { ...configured, MAIL_GRANTS: grants(["mail:import"]) };
    expect(
      await pushMail(limited, rawKey, {
        final: false,
        now: NOW,
        configuration: await configuration(),
        rulePushStored: async () => true,
      }),
    ).toEqual({ status: "pushed", devices: 0, accepted: 0 });
    expect(fetched).not.toHaveBeenCalled();
  });
});
