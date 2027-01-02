import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DELIVERY_LIMITS,
  expireSignInDeliveries,
  insertDelivery,
} from "../src/plugins/deliveries.ts";
import { PLUGIN_RETRY_LIMITS } from "../src/plugins/plugin.ts";
import {
  givePostRouting,
  POST_ROUTING_LIMITS,
  repairPluginDeliveries,
} from "../src/plugins/post-routing.ts";
import { BUILTIN_PLUGINS } from "../src/plugins/registry.ts";
import { webPushPlugin } from "../src/plugins/web-push.ts";
import { tayoriNotifications } from "../src/plugins/tayori-webhook.ts";
import { BUILTIN_PLUGIN_IDS } from "../src/routing/builtin-plugins.ts";
import { dispatchDigest } from "../src/routing/plugin-offer.ts";
import type {
  OfferResult,
  PluginOfferRequest,
  RoutingOfferService,
} from "../src/routing/plugin-offer.ts";
import { lookAtMessage } from "../src/processing/message-look.ts";
import { sweepMessages } from "../src/processing/message-sweep.ts";
import type { MailTask } from "../src/shared/mail-tasks.ts";
import { activateRoutingDispatch } from "../src/routing/routing-dispatch-control.ts";
import { routingOperationId } from "../src/routing/routing-dispatch-outbox.ts";
import { dispatchRoutingSource } from "../src/routing/routing-dispatch.ts";
import type { RoutingDispatchRuntime } from "../src/routing/routing-dispatch-transport.ts";
import { routingAdminRoutes } from "../src/http/routing-admin-http.ts";
import { routingAnswersSentMail, routingSignals } from "../src/routing/routing-auth.ts";
import { recordSent } from "./sent-mail.ts";
import { mounted } from "./mounted-routes.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";
import { clearMail, insertOutcome, insertSms } from "./synthetic-live-mail.ts";

// Synthetic mail, plugins and answers only.
type Plugin = {
  pluginId: string;
  mode: "exclusive" | "observer";
  enabled?: boolean;
  match?: string;
  inputFields?: string[];
  offerInputFields?: string[];
  retry?: "none" | "short" | "long";
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const OBSERVER: Plugin = {
  pluginId: "synthetic-observer",
  mode: "observer",
  match: 'subject.contains("Notice")',
  offerInputFields: ["from", "subject", "text", "envelope", "authenticatedDomain"],
};
const OWNER: Plugin = {
  pluginId: "synthetic-owner",
  mode: "exclusive",
  match: 'subject.contains("Notice")',
  offerInputFields: ["subject"],
};
const TEXT = "Synthetic notice text";
let clock: number;

/** Stores a rule set whose rules leave every mail in the inbox, and turns dispatch on. */
async function adopt(plugins: Plugin[], revision = 1, active = true) {
  await storeRuleSet({
    revision,
    generation: 1,
    enabled: true,
    routing: {
      configJson: JSON.stringify({
        schemaVersion: 1,
        adoptions: plugins.map(({ pluginId, enabled = true }, index) => ({
          pluginId,
          ref: pluginId,
          priority: index + 1,
          enabled,
        })),
        rules: [],
        fallback: "leave",
      }),
      manifests: plugins.map(({ pluginId, mode, match, inputFields, offerInputFields, retry }) => ({
        json: JSON.stringify({
          schemaVersion: 1,
          pluginId,
          version: "1.0.0",
          protocol: "fumi-offer-v1",
          mode,
          inputFields: inputFields ?? ["subject", "from"],
          offerInputFields,
          capabilities: ["offer"],
          match,
          retry,
        }),
      })),
    },
    notifyReceivedAfter: "2026-11-01T00:00:00.000Z",
  });
  if (active) expect(await activateRoutingDispatch(env)).toBe("active");
}

/** A new live mail, extracted, received at the test clock. */
async function mail(
  options: {
    receivedAt?: number;
    subject?: string;
    text?: string;
    historical?: boolean;
    dmarc?: string;
    withoutOriginal?: boolean;
  } = {},
) {
  const id = crypto.randomUUID();
  const receivedAt = new Date(options.receivedAt ?? clock).toISOString();
  const rawKey = `ingest/${receivedAt.slice(0, 10)}/${id}/raw.eml`;
  const raw = [
    "Received: from mail.example.com (192.0.2.1) by cloudflare-email.net (cloudflare) id x for <me@example.net>; Sat, 12 Dec 2026 00:00:00 +0000",
    `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com header.s=s1 header.b=AAAAAAAA; ${options.dmarc ?? "dmarc=pass"} header.from=example.com policy.dmarc=reject; spf=pass smtp.mailfrom=bounce@example.com`,
    "X-CF-SpamH-Score: 1",
    "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=example.com; s=s1; h=from:to:subject; bh=AAAA; b=AAAA",
    "From: Example <no-reply@example.com>",
    "To: me@example.net",
    "Subject: Synthetic",
    "",
    "Body",
    "",
  ].join("\r\n");
  const rawSha256 = await dispatchDigest(raw);
  const putOriginal = () => env.MAIL_ARCHIVE.put(rawKey, raw, { sha256: rawSha256 });
  if (!options.withoutOriginal) await putOriginal();
  const text = options.text ?? TEXT;
  const textKey = `derived/${id}/text`;
  const manifestKey = `derived/${id}/manifest`;
  await env.MAIL_ARCHIVE.put(textKey, text);
  await env.MAIL_ARCHIVE.put(
    manifestKey,
    JSON.stringify({
      rawSha256,
      body: {
        text: {
          key: textKey,
          sha256: await dispatchDigest(text),
          size: new TextEncoder().encode(text).byteLength,
        },
      },
    }),
  );
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,
      received_at,receipt_snapshot,forward_status,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision,notify_events)
      VALUES('email_routing','ingress-v1',?,?,?,?,?,'forwarded','present','valid',?,0,0,?)`).bind(
      id,
      rawKey,
      `${rawKey}.receipt`,
      receivedAt,
      JSON.stringify({
        schemaVersion: 1,
        ingestId: id,
        receivedAt,
        envelope: { from: "bounce@example.com", to: "me@example.net" },
        reportedRawSize: 100,
        archive: { status: "stored", key: rawKey, size: 100, sha256: rawSha256 },
        forward: { status: "forwarded" },
      }),
      rawSha256,
      options.historical ? 0 : 1,
    ),
    env.MAIL_CATALOG.prepare(`INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,
      metadata_json,attachments_json,body_json_key,body_text_key,manifest_key,updated_at)
      VALUES(?,'mime-v1',?,100,?,'complete',?,'[]',?,?,?,1)`).bind(
      rawKey,
      rawSha256,
      id,
      JSON.stringify({
        subject: options.subject ?? "Synthetic Notice",
        from: { address: "no-reply@example.com" },
        to: [{ address: "me@example.net" }],
      }),
      `${rawKey}.body`,
      textKey,
      manifestKey,
    ),
  ]);
  return { id, rawKey, rawSha256, receivedAt, putOriginal };
}

/** A plugin's binding that answers as told, or throws like a lost connection. */
function plugin(answer: OfferResult | "lost" | "unreadable" | "silent" = "handled") {
  const requests: PluginOfferRequest[] = [];
  const receipt = vi.fn<RoutingOfferService["receipt"]>();
  const service = {
    answer,
    requests,
    receipt,
    binding: {
      async offer(request: Parameters<RoutingOfferService["offer"]>[0]) {
        requests.push(structuredClone(request));
        if (service.answer === "lost") throw new Error("Synthetic connection loss");
        if (service.answer === "silent") return new Promise(() => undefined);
        if (service.answer === "unreadable") return { result: "handled" };
        return {
          schemaVersion: 1,
          operationId: request.operationId,
          result: service.answer,
        };
      },
      receipt,
    },
  };
  return service;
}

const runtime = (services: Record<string, ReturnType<typeof plugin>>): RoutingDispatchRuntime => ({
  now: () => clock,
  notification: tayoriNotifications,
  transport: {
    rpcServices: Object.fromEntries(
      Object.entries(services).map(([ref, service]) => [ref, service.binding]),
    ),
  },
});
const all = async (table: string) =>
  (await env.MAIL_CATALOG.prepare(`SELECT * FROM ${table}`).all()).results;
const copies = async () =>
  (
    await env.MAIL_CATALOG.prepare(
      "SELECT state,failure_code,attempts,payload_json,next_attempt_at FROM plugin_deliveries ORDER BY raw_key,plugin_id",
    ).all<{
      state: string;
      failure_code: string | null;
      attempts: number;
      payload_json: string | null;
      next_attempt_at: number;
    }>()
  ).results;
/** Runs the hourly look now, whatever the last one left. */
const due = () => env.MAIL_CATALOG.prepare("DELETE FROM catalog_scans").run();

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  // A rule set is stamped with the real time, and only mail after it is copied.
  clock = Date.now() + MINUTE;
  await clearMail(env.MAIL_CATALOG);
  await clearRoutingConfiguration();
  await env.MAIL_CATALOG.exec(
    "DELETE FROM plugin_deliveries; DELETE FROM routing_dispatch_control; DELETE FROM routing_auth_domains; DELETE FROM catalog_scans; DELETE FROM mail_states; DELETE FROM mail_state_changes;",
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a copy of a new mail for an observer (ADR 0031)", () => {
  it("gives the granted fields once, as an owner's offer has them", async () => {
    await adopt([OBSERVER]);
    const { rawKey, rawSha256, receivedAt } = await mail();
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "given" });
    expect(observer.requests).toHaveLength(1);
    const [request] = observer.requests;
    expect(request).toEqual({
      schemaVersion: 1,
      kind: "owner",
      operationId: await routingOperationId(rawKey, "observer:synthetic-observer"),
      source: {
        eventId: await dispatchDigest(JSON.stringify(["fumi-event-v1", rawKey])),
        rawSha256,
        receivedAt,
      },
      pluginId: "synthetic-observer",
      manifestVersion: "1.0.0",
      input: {
        from: "no-reply@example.com",
        subject: "Synthetic Notice",
        text: TEXT,
        envelope: { from: "bounce@example.com", to: "me@example.net", receivedAt },
        authenticatedDomain: "example.com",
      },
    });
    expect(await copies()).toEqual([
      expect.objectContaining({
        state: "handled",
        failure_code: null,
        attempts: 1,
        payload_json: null,
      }),
    ]);
    // Neither the step again nor a scheduled pass gives it twice.
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "given" });
    clock += 4 * HOUR;
    expect(await repairPluginDeliveries(env, run)).toEqual({
      status: "complete",
      expired: 0,
      retried: 0,
      given: 0,
    });
    expect(observer.requests).toHaveLength(1);
    expect(observer.receipt).not.toHaveBeenCalled();
  });

  it.each(["handled", "not_applicable", "rejected", "retryable_error", "lost"] as const)(
    "decides nothing about the mail when the observer answers %s",
    async (answer) => {
      await adopt([OBSERVER]);
      const { rawKey } = await mail();
      const observer = plugin(answer);
      const run = runtime({ [OBSERVER.pluginId]: observer });
      const tables = ["routing_dispatch_jobs", "routing_dispatch_outbox", "mail_states"];
      await dispatchRoutingSource(env, rawKey, run);
      // Routing never asks an observer.
      expect(observer.requests).toHaveLength(0);
      const before = await Promise.all(tables.map(all));
      expect(before[0]).toEqual([
        expect.objectContaining({ raw_key: rawKey, outcome: "leave", state: "ignored" }),
      ]);
      expect(before[1]).toEqual([]);
      await givePostRouting(env, rawKey, run);
      expect(observer.requests).toHaveLength(1);
      // The copy given up on, too.
      clock += 25 * HOUR;
      await repairPluginDeliveries(env, run);
      expect(await Promise.all(tables.map(all))).toEqual(before);
    },
  );

  it("routes the mail while an observer has not answered, and tries it again", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    const observer = plugin("silent");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    const copying = givePostRouting(env, rawKey, run);
    await vi.waitFor(() => expect(observer.requests).toHaveLength(1));
    await dispatchRoutingSource(env, rawKey, run);
    expect(await all("routing_dispatch_jobs")).toEqual([
      expect.objectContaining({ raw_key: rawKey, outcome: "leave" }),
    ]);
    expect(await copies()).toEqual([expect.objectContaining({ failure_code: null })]);
    // The adapter's own limit of five seconds ends the wait.
    expect(await copying).toEqual({ status: "given" });
    expect(await copies()).toEqual([
      expect.objectContaining({ state: "pending", failure_code: "outcome_uncertain" }),
    ]);
  }, 15_000);

  it("is given once by two Workers at the same moment", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    const observer = plugin("retryable_error");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    await Promise.all([givePostRouting(env, rawKey, run), givePostRouting(env, rawKey, run)]);
    expect(observer.requests).toHaveLength(1);
    clock += MINUTE;
    await Promise.all([repairPluginDeliveries(env, run), repairPluginDeliveries(env, run)]);
    expect(observer.requests).toHaveLength(2);
    expect(await copies()).toEqual([
      expect.objectContaining({ attempts: 2, next_attempt_at: clock + 5 * MINUTE }),
    ]);
  });

  it.each(["not_applicable", "rejected"] as const)(
    "does not send again after %s",
    async (answer) => {
      await adopt([OBSERVER]);
      const { rawKey } = await mail();
      const observer = plugin(answer);
      const run = runtime({ [OBSERVER.pluginId]: observer });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await givePostRouting(env, rawKey, run);
        clock += 4 * HOUR;
        await repairPluginDeliveries(env, run);
        expect(observer.requests).toHaveLength(1);
        expect(await copies()).toEqual([
          expect.objectContaining({ state: answer, attempts: 1, payload_json: null }),
        ]);
        if (answer === "rejected") {
          const logged = errors.mock.calls.map(
            (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
          );
          expect(logged).toContainEqual(
            expect.objectContaining({
              event: "plugin_delivery",
              mode: "observer",
              pluginId: OBSERVER.pluginId,
              result: "rejected",
              failureCode: "adapter_rejected",
            }),
          );
        } else {
          expect(errors).not.toHaveBeenCalled();
        }
      } finally {
        errors.mockRestore();
      }
    },
  );

  it.each([
    ["retryable_error", "retryable_error"],
    ["lost", "outcome_uncertain"],
    ["unreadable", "outcome_uncertain"],
  ] as const)("sends the same body again after %s until it is answered", async (answer, code) => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    const observer = plugin(answer);
    const run = runtime({ [OBSERVER.pluginId]: observer });
    await givePostRouting(env, rawKey, run);
    for (const [index, delay] of [...PLUGIN_RETRY_LIMITS.long, 3 * HOUR].entries()) {
      // oxlint-disable-next-line no-await-in-loop -- Tries run in order.
      expect(await copies()).toEqual([
        expect.objectContaining({
          state: "pending",
          failure_code: code,
          attempts: index + 1,
          next_attempt_at: clock + delay,
        }),
      ]);
      clock += delay - 1;
      // oxlint-disable-next-line no-await-in-loop
      expect((await repairPluginDeliveries(env, run)).retried).toBe(0);
      clock += 1;
      // oxlint-disable-next-line no-await-in-loop
      expect((await repairPluginDeliveries(env, run)).retried).toBe(1);
    }
    observer.answer = "handled";
    clock += 3 * HOUR;
    await repairPluginDeliveries(env, run);
    expect(await copies()).toEqual([
      expect.objectContaining({ state: "handled", failure_code: null, payload_json: null }),
    ]);
    expect(observer.requests).toHaveLength(8);
    // The body, operation ID included, never changes, so a receiver that saved
    // the first try can answer the next from what it saved.
    for (const request of observer.requests) expect(request).toEqual(observer.requests[0]);
    expect(observer.receipt).not.toHaveBeenCalled();
  });

  it("gives a copy up a day after it was made and drops its text", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    const observer = plugin("lost");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await givePostRouting(env, rawKey, run);
      clock += DELIVERY_LIMITS.keepMs;
      expect(await repairPluginDeliveries(env, run)).toMatchObject({ expired: 1, retried: 0 });
      expect(observer.requests).toHaveLength(1);
      expect(await copies()).toEqual([
        expect.objectContaining({
          state: "dead",
          failure_code: "retry_expired",
          payload_json: null,
        }),
      ]);
      const logged = errors.mock.calls.map(
        (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
      );
      expect(logged).toContainEqual(
        expect.objectContaining({
          event: "plugin_delivery",
          mode: "observer",
          pluginId: OBSERVER.pluginId,
          result: "retry_expired",
          failureCode: "retry_expired",
        }),
      );
    } finally {
      errors.mockRestore();
    }
  });

  it("keeps the copy while the plugin has no binding, and sends it once there is one", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    expect(await givePostRouting(env, rawKey, runtime({}))).toEqual({ status: "given" });
    expect(await copies()).toEqual([expect.objectContaining({ state: "pending", attempts: 0 })]);
    const observer = plugin();
    await repairPluginDeliveries(env, runtime({ [OBSERVER.pluginId]: observer }));
    expect(observer.requests).toHaveLength(1);
  });

  it("retries one observer's copies while another has no binding", async () => {
    const second = { ...OBSERVER, pluginId: "synthetic-second" };
    await adopt([OBSERVER, second]);
    const observer = plugin("lost");
    const run = runtime({ [second.pluginId]: observer });
    for (let index = 0; index < POST_ROUTING_LIMITS.batch; index++)
      // oxlint-disable-next-line no-await-in-loop -- Each mail on its own.
      await givePostRouting(env, (await mail()).rawKey, run);
    expect(observer.requests).toHaveLength(POST_ROUTING_LIMITS.batch);
    clock += MINUTE;
    observer.answer = "handled";
    expect(await repairPluginDeliveries(env, run)).toMatchObject({
      retried: POST_ROUTING_LIMITS.batch,
    });
  });

  it("makes a copy that never left again from the manifest that is pinned now", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    await givePostRouting(env, rawKey, runtime({}));
    await adopt([{ ...OBSERVER, offerInputFields: ["subject"] }], 2);
    const observer = plugin();
    expect(
      await repairPluginDeliveries(env, runtime({ [OBSERVER.pluginId]: observer })),
    ).toMatchObject({ given: 1 });
    expect(observer.requests[0]!.input).toEqual({ subject: "Synthetic Notice" });
  });

  it("gives each observer its own copy, whatever another answers", async () => {
    const second = { ...OBSERVER, pluginId: "synthetic-second", offerInputFields: ["subject"] };
    await adopt([OBSERVER, second]);
    const { rawKey } = await mail();
    const services = { [OBSERVER.pluginId]: plugin("lost"), [second.pluginId]: plugin() };
    await givePostRouting(env, rawKey, runtime(services));
    expect((await copies()).map((copy) => copy.state)).toEqual(["pending", "handled"]);
    expect(services[second.pluginId]!.requests[0]!.input).toEqual({ subject: "Synthetic Notice" });
  });
});

describe("an observer's retries (#809)", () => {
  it("gives a message once to an observer with retry none, whatever it answers", async () => {
    await adopt([{ ...OBSERVER, retry: "none" }]);
    const observer = plugin("retryable_error");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    const first = await mail();
    await givePostRouting(env, first.rawKey, run);
    expect(await copies()).toEqual([
      expect.objectContaining({
        state: "dead",
        failure_code: "retryable_error",
        attempts: 1,
        payload_json: null,
      }),
    ]);
    clock += HOUR;
    await due();
    await repairPluginDeliveries(env, run);
    expect(observer.requests).toHaveLength(1);
  });

  it("waits with retry none for a binding, and never repeats a try whose Worker stopped", async () => {
    await adopt([{ ...OBSERVER, retry: "none" }]);
    const { rawKey } = await mail();
    await givePostRouting(env, rawKey, runtime({}));
    clock += HOUR;
    await repairPluginDeliveries(env, runtime({}));
    expect(await copies()).toEqual([expect.objectContaining({ state: "pending", attempts: 0 })]);
    // A Worker that claimed the try and stopped.
    await env.MAIL_CATALOG.prepare("UPDATE plugin_deliveries SET attempts=1,next_attempt_at=?")
      .bind(clock + DELIVERY_LIMITS.lostMs)
      .run();
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    await repairPluginDeliveries(env, run);
    clock += DELIVERY_LIMITS.lostMs;
    await givePostRouting(env, rawKey, run);
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ expired: 1, retried: 0 });
    expect(observer.requests).toHaveLength(0);
    expect(await copies()).toEqual([
      expect.objectContaining({ state: "dead", failure_code: "outcome_uncertain" }),
    ]);
  });

  it("gives up after the fourth retry with retry short", async () => {
    await adopt([{ ...OBSERVER, retry: "short" }]);
    const { rawKey } = await mail();
    const observer = plugin("lost");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    await givePostRouting(env, rawKey, run);
    for (const delay of PLUGIN_RETRY_LIMITS.short) {
      clock += delay;
      // oxlint-disable-next-line no-await-in-loop -- Tries run in order.
      expect((await repairPluginDeliveries(env, run)).retried).toBe(1);
    }
    expect(observer.requests).toHaveLength(5);
    expect(await copies()).toEqual([
      expect.objectContaining({ state: "dead", failure_code: "retry_exhausted", attempts: 5 }),
    ]);
  });
});

describe("an observer of SMS and codes (#809)", () => {
  const CODES: Plugin = {
    ...OBSERVER,
    match: "hasCode",
    inputFields: ["hasCode", "channel"],
    offerInputFields: ["channel", "signIn", "authenticatedDomain"],
  };
  const code = { value: "482913", display: "482913" };
  const sms = async (body: string, line: string | null = "+81000000001") =>
    (await insertSms(env.MAIL_CATALOG, [{ at: new Date(clock).toISOString(), body, line }]))[0]!
      .rawKey;

  it("gives the code of a mail and of an SMS once their owners have declined", async () => {
    const owner: Plugin = {
      ...OWNER,
      match: "hasCode",
      inputFields: ["hasCode", "channel"],
      offerInputFields: ["channel", "signIn"],
    };
    await adopt([owner, CODES]);
    const observer = plugin();
    const run = runtime({
      [OWNER.pluginId]: plugin("not_applicable"),
      [CODES.pluginId]: observer,
    });
    const message = await mail({ text: "Your verification code is 482913" });
    const text = await sms("Your verification code is 482913");
    for (const rawKey of [message.rawKey, text]) {
      // oxlint-disable-next-line no-await-in-loop -- In order.
      expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "owner_pending" });
      // oxlint-disable-next-line no-await-in-loop
      await dispatchRoutingSource(env, rawKey, run);
      // oxlint-disable-next-line no-await-in-loop
      expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "given" });
    }
    expect(observer.requests.map(({ input }) => input)).toEqual([
      {
        channel: "mail",
        signIn: { codes: [code], links: [] },
        authenticatedDomain: "example.com",
      },
      { channel: "sms", signIn: { codes: [code], links: [] }, authenticatedDomain: null },
    ]);
    expect((await copies()).map(({ payload_json }) => payload_json)).toEqual([null, null]);
  });

  it("finds an SMS that its Workflow did not give, but none of an unknown line", async () => {
    await adopt([{ ...CODES, offerInputFields: ["channel", "text"] }]);
    const observer = plugin();
    const run = runtime({ [CODES.pluginId]: observer });
    await sms("Your verification code is 482913");
    await sms("Your verification code is 482913", null);
    await sms("See you at the station");
    await due();
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ status: "complete", given: 1 });
    expect(observer.requests.map(({ input }) => input)).toEqual([
      { channel: "sms", text: "Your verification code is 482913" },
    ]);
    await due();
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 0, retried: 0 });
  });

  it("drops a code 15 minutes after the copy was made, and gives none that old", async () => {
    await adopt([CODES]);
    const observer = plugin("retryable_error");
    const run = runtime({ [CODES.pluginId]: observer });
    const rawKey = await sms("Your verification code is 482913");
    await givePostRouting(env, rawKey, run);
    expect((await copies())[0]!.payload_json).toContain("482913");
    const late = await sms("Your verification code is 482913");
    clock += 15 * MINUTE;
    expect(await givePostRouting(env, late, run)).toEqual({ status: "none" });
    // Also before anything has ended the copy.
    await givePostRouting(env, rawKey, run);
    expect(observer.requests).toHaveLength(1);
    await due();
    expect(await repairPluginDeliveries(env, run)).toMatchObject({
      expired: 1,
      retried: 0,
      given: 0,
    });
    expect(await copies()).toEqual([
      expect.objectContaining({
        state: "dead",
        failure_code: "sign_in_expired",
        payload_json: null,
      }),
    ]);
  });

  it("drops a code that the sweep offered, without waiting for the next one", async () => {
    await adopt([CODES]);
    const run = runtime({ [CODES.pluginId]: plugin("retryable_error") });
    // Nothing looks at this message yet, as when dispatch was paused when it came.
    const rawKey = await sms("Your verification code is 482913");
    const made = clock;
    const send = vi.fn(async (_task: MailTask, _options?: QueueSendOptions) => ({}) as never);
    const bindings = { ...env, MAIL_TASKS: { send } } as unknown as Env;
    await sweepMessages(bindings, clock + HOUR, run);
    const looks = send.mock.calls.filter(([{ task }]) => task === "look_at_message");
    expect(looks).toEqual([
      [{ task: "look_at_message", rawKey, since: made }, { delaySeconds: 60 }],
    ]);
    let wait: number | null = MINUTE;
    while (wait !== null) {
      // oxlint-disable-next-line no-await-in-loop -- As below.
      expect((await copies())[0]!.payload_json).toContain("482913");
      clock += wait;
      // oxlint-disable-next-line no-await-in-loop -- Each look says when the next one is.
      wait = await lookAtMessage(env, rawKey, made, run);
      if (clock >= made + 15 * MINUTE) break;
    }
    expect(clock).toBe(made + 15 * MINUTE);
    expect(wait).toBeNull();
    expect((await copies())[0]!.payload_json).toBeNull();
  });

  it("records the answer to a try under way when its code turns 15 minutes old", async () => {
    await adopt([CODES]);
    const observer = plugin("retryable_error");
    const run = runtime({ [CODES.pluginId]: observer });
    const rawKey = await sms("Your verification code is 482913");
    await givePostRouting(env, rawKey, run);
    clock += 15 * MINUTE - 1;
    const db = env.MAIL_CATALOG.withSession("first-primary");
    const { offer } = observer.binding;
    observer.binding.offer = async (request) => {
      expect(await expireSignInDeliveries(db, clock + 1)).toBe(0);
      observer.answer = "handled";
      return offer(request);
    };
    await repairPluginDeliveries(env, run, rawKey);
    expect(observer.requests).toHaveLength(2);
    expect(await copies()).toEqual([
      expect.objectContaining({ state: "handled", failure_code: null, payload_json: null }),
    ]);
  });

  it("gives a code later when the original cannot be read for its sender", async () => {
    await adopt([CODES]);
    const observer = plugin();
    const run = runtime({ [CODES.pluginId]: observer });
    const { rawKey } = await mail({ text: "Your verification code is 482913" });
    const get = env.MAIL_ARCHIVE.get.bind(env.MAIL_ARCHIVE);
    // Routing has read and stored the sender, so that only the offer reads the original.
    await dispatchRoutingSource(env, rawKey, run);
    const reading = vi
      .spyOn(env.MAIL_ARCHIVE, "get")
      .mockImplementation(((key: string, options?: R2GetOptions) =>
        key === rawKey
          ? Promise.reject(new Error("Synthetic outage"))
          : get(key, options)) as never);
    await givePostRouting(env, rawKey, run).catch(() => undefined);
    expect(await copies()).toEqual([]);
    reading.mockRestore();
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "given" });
    expect(observer.requests.map(({ input }) => input["authenticatedDomain"])).toEqual([
      "example.com",
    ]);
  });

  it("records that a message has no code, unless the observer's match chose it", async () => {
    const any: Plugin = { ...CODES, match: 'channel == "sms"', inputFields: ["channel"] };
    const chosen: Plugin = {
      ...CODES,
      pluginId: "synthetic-chooser",
      match: 'channel == "sms" && !hasCode',
    };
    await adopt([any, chosen]);
    const observer = plugin(),
      chooser = plugin();
    const run = runtime({ [any.pluginId]: observer, [chosen.pluginId]: chooser });
    await givePostRouting(env, await sms("See you at the station"), run);
    await due();
    await repairPluginDeliveries(env, run);
    expect(observer.requests).toHaveLength(0);
    expect(chooser.requests.map(({ input }) => input["signIn"])).toEqual([
      { codes: [], links: [] },
    ]);
    expect(
      (await copies()).map(({ state, failure_code, attempts }) => [state, failure_code, attempts]),
    ).toEqual([
      ["handled", null, 1],
      ["not_applicable", "no_sign_in", 0],
    ]);
  });
});

describe("what an observer is not given", () => {
  it("skips mail that does not match, past mail, imported mail and SMS", async () => {
    await adopt([OBSERVER]);
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    const [sms] = await insertSms(env.MAIL_CATALOG, [
      { at: new Date(clock).toISOString(), body: "Synthetic Notice" },
    ]);
    const mails = [
      await mail({ subject: "Synthetic other" }),
      await mail({ historical: true }),
      // Before the observer was adopted.
      await mail({ receivedAt: clock - 2 * HOUR }),
    ];
    for (const { rawKey } of [...mails, sms!])
      // oxlint-disable-next-line no-await-in-loop -- Each source on its own.
      expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "none" });
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ status: "complete", given: 0 });
    const late = await mail();
    clock += DELIVERY_LIMITS.keepMs;
    expect(await givePostRouting(env, late.rawKey, run)).toEqual({ status: "none" });
    expect(observer.requests).toHaveLength(0);
    expect(await copies()).toEqual([]);
  });

  it("counts mail as past when it came while the observer was turned off", async () => {
    await adopt([OBSERVER], 1);
    await adopt([{ ...OBSERVER, enabled: false }], 2);
    await adopt([OBSERVER], 3);
    // The rule sets of one test share a moment: put them an hour apart.
    await env.MAIL_CATALOG.prepare("UPDATE routing_rule_sets SET created_at=?-(3-id)*?")
      .bind(clock, HOUR)
      .run();
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    const off = await mail({ receivedAt: clock - HOUR / 2 });
    expect(await givePostRouting(env, off.rawKey, run)).toEqual({ status: "none" });
    const { rawKey } = await mail();
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "given" });
  });

  it.each([
    ["handled", "owner_handled", 0],
    ["ready", "owner_pending", 0],
    ["revoked", "owner_pending", 0],
    ["sending", "owner_pending", 0],
    ["uncertain", "owner_pending", 0],
    ["retry", "owner_pending", 0],
    ["not_applicable", "given", 1],
    ["rejected", "given", 1],
    ["dead", "given", 1],
  ])("with the exclusive owner's lane %s: %s", async (state, status, given) => {
    await adopt([OWNER, OBSERVER]);
    const { rawKey } = await mail();
    await insertOutcome(env.MAIL_CATALOG, rawKey, {
      state: "waiting",
      owner: { id: OWNER.pluginId, state },
    });
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status });
    expect(observer.requests).toHaveLength(given);
  });

  it("gives a mail that routing decided without an owner that is no longer asked", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    await insertOutcome(env.MAIL_CATALOG, rawKey, {
      state: "complete",
      outcome: "leave",
      owner: { id: OWNER.pluginId, state: "revoked" },
    });
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "given" });
    expect(observer.requests).toHaveLength(1);
  });

  it.each([
    ["never sent", false],
    ["sent once", true],
  ])("ends a copy that was %s when an exclusive owner handles the mail", async (_, sent) => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    const observer = plugin("retryable_error");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    await givePostRouting(env, rawKey, sent ? run : runtime({}));
    // While the owner may be taking it, too.
    await insertOutcome(env.MAIL_CATALOG, rawKey, {
      state: "waiting",
      owner: { id: OWNER.pluginId, state: "sending" },
    });
    clock += HOUR;
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ retried: 0 });
    await env.MAIL_CATALOG.exec("UPDATE routing_dispatch_outbox SET state='handled'");
    clock += HOUR;
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ retried: 0, given: 0 });
    expect(observer.requests).toHaveLength(sent ? 1 : 0);
    expect(await copies()).toEqual([
      expect.objectContaining({ state: "dead", failure_code: "owner_handled", payload_json: null }),
    ]);
  });

  it("never gives a mail whose owner's answer was lost for good", async () => {
    await adopt([OWNER, OBSERVER]);
    const { rawKey } = await mail();
    await insertOutcome(env.MAIL_CATALOG, rawKey, {
      state: "complete",
      outcome: "notify",
      owner: { id: OWNER.pluginId, state: "uncertain" },
    });
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "owner_pending" });
    await env.MAIL_CATALOG.exec(
      "UPDATE routing_dispatch_outbox SET failure_code='reconciliation_exhausted'",
    );
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "owner_handled" });
    expect(observer.requests).toHaveLength(0);
  });

  it("counts mail as past when the plugin was an exclusive owner then", async () => {
    await adopt([{ ...OBSERVER, mode: "exclusive" }], 1);
    await adopt([OBSERVER], 2);
    await env.MAIL_CATALOG.prepare("UPDATE routing_rule_sets SET created_at=?-(2-id)*?")
      .bind(clock, HOUR)
      .run();
    const { rawKey } = await mail({ receivedAt: clock - HOUR / 2 });
    const run = runtime({ [OBSERVER.pluginId]: plugin() });
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "none" });
  });

  it("waits for an exclusive owner that was not asked yet, and gives the mail it declines", async () => {
    await adopt([OWNER, OBSERVER]);
    const { rawKey } = await mail();
    const services = {
      [OWNER.pluginId]: plugin("not_applicable"),
      [OBSERVER.pluginId]: plugin(),
    };
    const run = runtime(services);
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "owner_pending" });
    await dispatchRoutingSource(env, rawKey, run);
    expect(services[OWNER.pluginId]!.requests).toHaveLength(1);
    // The scheduled pass looks at once rather than after an hour.
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 1 });
    expect(services[OBSERVER.pluginId]!.requests).toHaveLength(1);
  });

  it("never gives the mail an exclusive owner handled", async () => {
    await adopt([OWNER, OBSERVER]);
    const { rawKey } = await mail();
    const services = { [OWNER.pluginId]: plugin("handled"), [OBSERVER.pluginId]: plugin() };
    const run = runtime(services);
    await dispatchRoutingSource(env, rawKey, run);
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "owner_handled" });
    await repairPluginDeliveries(env, run);
    expect(services[OBSERVER.pluginId]!.requests).toHaveLength(0);
  });

  it("ends the copy of a mail whose text it cannot be given, without a notification", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail({ text: "a".repeat(17 * 1024) });
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    expect(await givePostRouting(env, rawKey, run)).toEqual({ status: "given" });
    expect(observer.requests).toHaveLength(0);
    expect(await copies()).toEqual([
      expect.objectContaining({ state: "dead", failure_code: "input_unavailable" }),
    ]);
    expect(await all("routing_dispatch_outbox")).toEqual([]);
  });

  it("says that the sender is not authenticated only when it read so", async () => {
    await adopt([OBSERVER]);
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    const forged = await mail({ dmarc: "dmarc=fail" });
    await givePostRouting(env, forged.rawKey, run);
    expect(observer.requests[0]!.input).toMatchObject({ authenticatedDomain: null });
    // An original that cannot be read now is read again later.
    const unread = await mail({ withoutOriginal: true });
    await expect(givePostRouting(env, unread.rawKey, run)).rejects.toThrow();
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 0 });
    expect(observer.requests).toHaveLength(1);
    await unread.putOriginal();
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 1 });
    expect(observer.requests[1]!.input).toMatchObject({ authenticatedDomain: "example.com" });
  });
});

describe("looking at one message again (#775)", () => {
  const look = (rawKey: string, since: number, run: RoutingDispatchRuntime) =>
    lookAtMessage(env, rawKey, since, run);

  it("makes only its retries, until the copy is taken", async () => {
    await adopt([OBSERVER]);
    const observer = plugin("retryable_error");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    const [{ rawKey }, other] = [await mail(), await mail()];
    await givePostRouting(env, rawKey, run);
    await givePostRouting(env, other.rawKey, run);
    expect(observer.requests).toHaveLength(2);
    const since = clock;
    // It was not routed before, and its copy is due in a minute.
    expect(await look(rawKey, since, run)).toBe(MINUTE);
    clock += MINUTE;
    expect(await look(rawKey, since, run)).toBe(5 * MINUTE);
    expect(observer.requests).toHaveLength(3);
    observer.answer = "handled";
    clock += 5 * MINUTE;
    expect(await look(rawKey, since, run)).toBeNull();
    const ids = observer.requests.map(({ operationId }) => operationId);
    expect(ids.filter((id) => id === ids[0])).toHaveLength(3);
  });

  it("gives the copy once its owner has declined", async () => {
    await adopt([OBSERVER, OWNER]);
    const observer = plugin();
    const owner = plugin("retryable_error");
    const run = {
      ...runtime({ [OBSERVER.pluginId]: observer, [OWNER.pluginId]: owner }),
      sleep: async (ms: number) => {
        clock += ms;
      },
    };
    const { rawKey } = await mail();
    const since = clock;
    // The owner's last retry comes a minute after the fourth offer.
    const wait = await look(rawKey, since, run);
    expect(owner.requests).toHaveLength(4);
    expect(observer.requests).toHaveLength(0);
    expect(wait).toBe(MINUTE);
    owner.answer = "not_applicable";
    clock += MINUTE;
    expect(await look(rawKey, since, run)).toBeNull();
    expect(observer.requests).toHaveLength(1);
  });

  it("follows an operator's retry whose owner does not answer", async () => {
    await adopt([OWNER]);
    const { id, rawKey } = await mail({ receivedAt: Date.now() });
    const send = vi.fn(async (_task: MailTask, _options?: QueueSendOptions) => ({}) as never);
    const answer = await mounted("/api/admin/routing", routingAdminRoutes)(
      new Request(`https://fumi.example.invalid/api/admin/routing/retry/mail_${id}`, {
        method: "POST",
        headers: { origin: "https://fumi.example.invalid" },
      }),
      {
        ...env,
        MAIL_TASKS: { send },
        ROUTING_RPC_OWNERS: JSON.stringify([{ ref: OWNER.pluginId, identity: "synthetic" }]),
        ROUTING_OWNER_RPC_0: plugin("lost").binding,
      } as unknown as Env,
      {
        id: "service:synthetic-operator",
        scopes: ["mail:routing", "mail:import"],
        fromAddresses: [],
      },
    );
    expect(await answer.json()).toMatchObject({ status: "complete" });
    expect(send.mock.calls).toEqual([
      [{ task: "look_at_message", rawKey, since: expect.any(Number) }, expect.anything()],
    ]);
  });

  it("leaves a decided mail alone after a change of the rules", async () => {
    await adopt([OBSERVER]);
    const observer = plugin("retryable_error");
    const owner = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer, [OWNER.pluginId]: owner });
    const { rawKey } = await mail();
    await dispatchRoutingSource(env, rawKey, run);
    await givePostRouting(env, rawKey, run);
    const jobs = await all("routing_dispatch_jobs");
    expect(jobs).toMatchObject([{ state: "ignored", revision: 1 }]);
    await adopt([OBSERVER, OWNER], 2);
    clock += MINUTE;
    await look(rawKey, clock, run);
    expect(await all("routing_dispatch_jobs")).toEqual(jobs);
    expect(owner.requests).toHaveLength(0);
    expect(observer.requests).toHaveLength(2);
  });

  it("does not hold the other plugins for one that cannot be given the mail", async () => {
    const reader = { ...OBSERVER, pluginId: "synthetic-reader" };
    await adopt([{ ...OBSERVER, offerInputFields: ["subject"] }, reader]);
    const observer = plugin("retryable_error");
    const second = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer, [reader.pluginId]: second });
    const unread = await mail({ withoutOriginal: true });
    const since = clock;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await look(unread.rawKey, since, run)).toBe(MINUTE);
    clock += MINUTE;
    observer.answer = "handled";
    expect(await look(unread.rawKey, since, run)).toBe(MINUTE);
    expect(observer.requests).toHaveLength(2);
    await unread.putOriginal();
    clock += MINUTE;
    expect(await look(unread.rawKey, since, run)).toBeNull();
    expect(second.requests).toHaveLength(1);
  });

  it("is tried again when the configuration cannot be read", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    await env.MAIL_CATALOG.exec("UPDATE routing_owner_versions SET manifest_json='{}'");
    await env.MAIL_CATALOG.exec("UPDATE routing_rule_sets SET created_at=created_at+1");
    await expect(look(rawKey, clock, runtime({}))).rejects.toThrow("could not be read");
  });

  it("stops while dispatch is paused", async () => {
    await adopt([OBSERVER]);
    const observer = plugin("retryable_error");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    const { rawKey } = await mail();
    await givePostRouting(env, rawKey, run);
    await env.MAIL_CATALOG.exec("UPDATE routing_dispatch_control SET paused=1");
    clock += MINUTE;
    expect(await look(rawKey, clock, run)).toBeNull();
    expect(observer.requests).toHaveLength(1);
  });
});

describe("turning an observer off", () => {
  it("sends nothing while dispatch is paused, then what it held", async () => {
    await adopt([OBSERVER]);
    const observer = plugin("retryable_error");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    const first = await mail();
    await givePostRouting(env, first.rawKey, run);
    await env.MAIL_CATALOG.exec("UPDATE routing_dispatch_control SET paused=1");
    const second = await mail();
    expect(await givePostRouting(env, second.rawKey, run)).toEqual({ status: "inactive" });
    clock += HOUR;
    observer.answer = "handled";
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ retried: 0, given: 0 });
    expect(observer.requests).toHaveLength(1);
    await env.MAIL_CATALOG.exec("UPDATE routing_dispatch_control SET paused=0");
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ retried: 1, given: 1 });
    expect((await copies()).map((copy) => copy.state)).toEqual(["handled", "handled"]);
  });

  it("sends nothing from a rule set that is no longer the newest", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    const observer = plugin();
    await adopt([OBSERVER], 2, false);
    expect(await givePostRouting(env, rawKey, runtime({ [OBSERVER.pluginId]: observer }))).toEqual({
      status: "inactive",
    });
    expect(observer.requests).toHaveLength(0);
  });

  it.each([
    ["disabled", [{ ...OBSERVER, enabled: false }]],
    ["removed", []],
  ])("ends the pending copies of an observer that is %s", async (_, plugins) => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    const observer = plugin("lost");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    await givePostRouting(env, rawKey, run);
    await adopt(plugins, 2);
    clock += HOUR;
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ status: "no_observer" });
    expect(observer.requests).toHaveLength(1);
    expect(await copies()).toEqual([
      expect.objectContaining({
        state: "dead",
        failure_code: "observer_removed",
        payload_json: null,
      }),
    ]);
  });

  it("does not send again a body with a field the plugin no longer asks for", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    const observer = plugin("lost");
    const run = runtime({ [OBSERVER.pluginId]: observer });
    await givePostRouting(env, rawKey, run);
    await adopt([{ ...OBSERVER, offerInputFields: ["subject"] }], 2);
    clock += HOUR;
    await repairPluginDeliveries(env, run);
    expect(observer.requests).toHaveLength(1);
    expect(await copies()).toEqual([
      expect.objectContaining({ state: "dead", failure_code: "grant_changed", payload_json: null }),
    ]);
  });

  it("drops text that is too old even while the configuration cannot be read", async () => {
    await adopt([OBSERVER]);
    const { rawKey } = await mail();
    await givePostRouting(env, rawKey, runtime({ [OBSERVER.pluginId]: plugin("lost") }));
    await env.MAIL_CATALOG.exec("UPDATE routing_owner_versions SET manifest_json='{}'");
    await env.MAIL_CATALOG.exec("UPDATE routing_rule_sets SET created_at=created_at+1");
    clock += DELIVERY_LIMITS.keepMs;
    expect(await repairPluginDeliveries(env, runtime({}))).toEqual({
      status: "invalid_config",
      expired: 1,
      retried: 0,
      given: 0,
    });
  });
});

describe("the scheduled look for mail without a copy", () => {
  it("finds mail by what fumi read in it, and reads what it never did", async () => {
    await adopt([
      {
        ...OBSERVER,
        inputFields: ["hasCode", "authDomain", "recipient", "answersSentMail"],
        match:
          'hasCode && authDomain == "example.com" && recipient == "me@example.net" && !answersSentMail',
        offerInputFields: ["hasCode", "authDomain", "recipient", "answersSentMail"],
      },
    ]);
    await mail({ text: "Synthetic notice." });
    await mail({ text: "Your verification code is 482913." });
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 1 });
    expect(observer.requests.map(({ input }) => input)).toEqual([
      {
        hasCode: true,
        authDomain: "example.com",
        recipient: "me@example.net",
        answersSentMail: false,
      },
    ]);
    // Both were read once and stored, so the next look reads neither again.
    await due();
    const reads = vi.spyOn(env.MAIL_ARCHIVE, "get");
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 0 });
    expect(reads).not.toHaveBeenCalled();
  });

  it("finds mail that answers sent mail, asked before or not (#815)", async () => {
    await adopt([
      {
        ...OBSERVER,
        inputFields: ["answersSentMail"],
        match: "answersSentMail",
        offerInputFields: ["answersSentMail"],
      },
    ]);
    await recordSent("<sent@owner.invalid>", "support@example.com");
    await mail();
    const answers = [await mail(), await mail()];
    await env.MAIL_CATALOG.prepare(
      "UPDATE mail_extractions SET metadata_json=json_set(metadata_json,'$.inReplyTo',?) WHERE raw_key IN (?,?)",
    )
      .bind("<sent@owner.invalid>", ...answers.map(({ rawKey }) => rawKey))
      .run();
    // Both senders were read by an earlier pass, which asked this of the first alone.
    for (const { rawKey, rawSha256 } of answers)
      // oxlint-disable-next-line no-await-in-loop -- One mail after another.
      await routingSignals(env, rawKey, rawSha256, clock);
    const { rawKey, rawSha256 } = answers[0]!;
    expect(
      await routingAnswersSentMail(env, rawKey, rawSha256, ["<sent@owner.invalid>"], clock),
    ).toBe(true);
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 2 });
    expect(observer.requests.map(({ input }) => input)).toEqual([
      { answersSentMail: true },
      { answersSentMail: true },
    ]);
  });

  it("gives a few mails each pass, the newest first, until none is left", async () => {
    await adopt([OBSERVER]);
    const made = [];
    for (let index = 0; index < POST_ROUTING_LIMITS.batch + 2; index++)
      // oxlint-disable-next-line no-await-in-loop -- Each mail on its own.
      made.push(await mail());
    const observer = plugin();
    const run = runtime({ [OBSERVER.pluginId]: observer });
    expect(await repairPluginDeliveries(env, run)).toMatchObject({
      given: POST_ROUTING_LIMITS.batch,
    });
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 2 });
    expect(new Set(observer.requests.map((request) => request.source.rawSha256)).size).toBe(1);
    expect(new Set(observer.requests.map((request) => request.operationId)).size).toBe(made.length);
    // Then only once an hour.
    await mail();
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 0 });
    await due();
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ given: 1 });
  });

  it("records a push whose Worker stopped as lost, and repeats nothing", async () => {
    await adopt([OBSERVER]);
    const db = env.MAIL_CATALOG.withSession("first-primary");
    const { rawKey, rawSha256 } = await mail();
    await insertDelivery(db, webPushPlugin, {
      operationId: "synthetic-push",
      rawKey,
      rawSha256,
      ruleSetId: 1,
      facts: { reason: "rule" },
      claimed: true,
      now: clock,
    }).run();
    const run = runtime({ [OBSERVER.pluginId]: plugin() });
    clock += DELIVERY_LIMITS.lostMs - 1;
    await repairPluginDeliveries(env, run);
    const state = () =>
      env.MAIL_CATALOG.prepare(
        "SELECT state,failure_code,attempts FROM plugin_deliveries WHERE plugin_id='web-push'",
      ).first();
    expect(await state()).toEqual({ state: "pending", failure_code: null, attempts: 1 });
    clock += 1;
    expect(await repairPluginDeliveries(env, run)).toMatchObject({ expired: 1, retried: 0 });
    expect(await state()).toEqual({
      state: "dead",
      failure_code: "outcome_uncertain",
      attempts: 1,
    });
  });

  it("does not adopt a plugin with the ID of a built-in one", async () => {
    for (const { id } of BUILTIN_PLUGINS) {
      expect(BUILTIN_PLUGIN_IDS).toContain(id);
      // oxlint-disable-next-line no-await-in-loop -- Each on its own.
      await expect(adopt([{ ...OBSERVER, pluginId: id }])).rejects.toThrow();
    }
  });

  it("does nothing without an adopted observer", async () => {
    expect(await repairPluginDeliveries(env, runtime({}))).toMatchObject({ status: "disabled" });
    await adopt([OWNER]);
    const { rawKey } = await mail();
    expect(await givePostRouting(env, rawKey, runtime({}))).toEqual({ status: "none" });
    expect(await repairPluginDeliveries(env, runtime({}))).toMatchObject({ status: "no_observer" });
  });
});
