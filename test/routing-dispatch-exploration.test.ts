import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutingOfferService } from "../src/routing/plugin-offer.ts";
import { observeRoutingDispatch } from "../src/routing/routing-dispatch-control.ts";
import type {
  RoutingDispatchEnvironment,
  RoutingDispatchRuntime,
} from "../src/routing/routing-dispatch-transport.ts";
import { dispatchRoutingSource, repairRoutingDispatch } from "../src/routing/routing-dispatch.ts";
import { repairPluginDeliveries } from "../src/plugins/post-routing.ts";
import { tayoriNotifications } from "../src/plugins/tayori-webhook.ts";
import { clearRoutingConfiguration, storeRuleSet } from "./routing-store.ts";

/**
 * Runs the real dispatch code with one disturbance at every step it takes, and checks
 * that a notification is neither sent twice nor lost
 * (docs/routing-dispatch.md#exploration-test).
 *
 * A step is one D1 round trip, one webhook request, one owner call or one classifier
 * call. At each step of a pass the test, in turn, stops the Worker for good, makes the
 * step fail before or after it took effect, or lets something else happen first: another
 * pass, a pass after this one's leases expired, a rule change, a new destination or a
 * rewritten extraction. Then undisturbed scheduled passes run until nothing changes.
 */

const START = Date.parse("2026-12-20T00:00:00.000Z");
const CRON_MS = 5 * 60_000;
const SHA = "a".repeat(64);
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
const TABLES = [
  "plugin_deliveries",
  "routing_dispatch_outbox",
  "routing_dispatch_jobs",
  "routing_dispatch_control",
  "processing_jobs",
  "mail_extractions",
  "archive_sources",
  "catalog_scans",
];
let clock = START;

type Basis = "extracted" | "failed";
/** What the webhook receiver does: accepts, answers 503, or accepts and the answer is lost. */
type Reply = "accepts" | "answers 503" | "loses its answer";
type Rule = "classifier" | "notify" | "notify, other category" | "ignore" | "leave";
type Fault =
  | { at: number; kind: "stop" | "fail before" | "fail after" }
  | { at: number; kind: "event"; run: () => Promise<unknown> };

interface Delivery {
  id: string | null;
  body: string;
  url: string;
  accepted: boolean;
}
let deliveries: Delivery[] = [];

/** Counts the steps of one Worker invocation and disturbs one of them. */
class Steps {
  labels: string[] = [];
  readonly stopped: Promise<"stopped">;
  private stop!: (value: "stopped") => void;
  private dead = false;
  private readonly fault: Fault | undefined;
  constructor(fault?: Fault) {
    this.fault = fault;
    this.stopped = new Promise((resolve) => {
      this.stop = resolve;
    });
  }
  async take<T>(label: string, run: () => Promise<T>): Promise<T> {
    // A stopped Worker does nothing more, and nothing it awaits ever answers.
    if (this.dead) return new Promise<T>(() => {});
    const index = this.labels.push(label) - 1;
    if (this.fault?.at !== index) return run();
    if (this.fault.kind === "event") {
      await this.fault.run();
      return run();
    }
    if (this.fault.kind === "stop") {
      this.dead = true;
      this.stop("stopped");
      return new Promise<T>(() => {});
    }
    if (this.fault.kind === "fail after") await run();
    throw new Error("Synthetic step failure");
  }
}

const label = (sql: string) => sql.replaceAll(/\s+/g, " ").slice(0, 60);
class Statement {
  readonly steps: Steps;
  readonly sql: string;
  readonly inner: D1PreparedStatement;
  constructor(steps: Steps, sql: string, inner: D1PreparedStatement) {
    this.steps = steps;
    this.sql = sql;
    this.inner = inner;
  }
  bind(...values: unknown[]) {
    return new Statement(this.steps, this.sql, this.inner.bind(...values));
  }
  run() {
    return this.steps.take(label(this.sql), () => this.inner.run());
  }
  all() {
    return this.steps.take(label(this.sql), () => this.inner.all());
  }
  first(column?: string) {
    return this.steps.take(label(this.sql), () =>
      column === undefined ? this.inner.first() : this.inner.first(column),
    );
  }
}
/** The real local D1, with each round trip a step. */
class Database {
  readonly steps: Steps;
  readonly inner: D1Database | D1DatabaseSession;
  constructor(steps: Steps, inner: D1Database | D1DatabaseSession) {
    this.steps = steps;
    this.inner = inner;
  }
  withSession() {
    return new Database(this.steps, env.MAIL_CATALOG.withSession("first-primary"));
  }
  prepare(sql: string) {
    return new Statement(this.steps, sql, this.inner.prepare(sql));
  }
  batch(statements: Statement[]) {
    return this.steps.take(`batch: ${label(statements[0]?.sql ?? "")}`, () =>
      this.inner.batch(statements.map((statement) => statement.inner)),
    );
  }
}
function environment(steps: Steps): RoutingDispatchEnvironment {
  return {
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    MAIL_CATALOG: new Database(steps, env.MAIL_CATALOG) as unknown as D1Database,
  };
}

/** An owner whose answers never arrive, neither to an offer nor to a receipt lookup. */
const silentOwner = (steps: Steps): RoutingOfferService => ({
  offer: () => steps.take("owner offer", () => Promise.reject(new Error("No answer"))),
  receipt: () => steps.take("owner receipt", () => Promise.reject(new Error("No answer"))),
});
function runtime(steps: Steps, reply: Reply): RoutingDispatchRuntime {
  return {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    resolveFallback: () =>
      steps.take("classifier", async () => ({
        outcome: "notify",
        category: null,
        urgent: false,
        evidenceCode: "model_action_required",
      })),
    notification: tayoriNotifications,
    transport: {
      auth: { synthetic: SECRET },
      rpcServices: { silent: silentOwner(steps) },
      rpcIdentities: { silent: "synthetic-silent" },
      fetch: (input, init) =>
        steps.take("webhook", async () => {
          const request = new Request(input, init);
          deliveries.push({
            id: request.headers.get("webhook-id"),
            body: await request.text(),
            url: request.url,
            accepted: reply !== "answers 503",
          });
          if (reply === "loses its answer") throw new Error("Connection lost");
          return new Response(null, { status: reply === "accepts" ? 202 : 503 });
        }),
    },
  };
}

/** Routing and then the retries, each in its own right as the scheduled pass runs them. */
async function scheduled(...[target, run]: Parameters<typeof repairPluginDeliveries>) {
  await repairRoutingDispatch(target, run, undefined, true).catch(() => "failed");
  await repairPluginDeliveries(target, run);
}

/** One Worker invocation: the Workflow hook of one mail, or a scheduled pass. */
async function invoke(
  kind: "hook" | "scheduled",
  reply: Reply = "accepts",
  fault?: Fault,
  index = 1,
) {
  const steps = new Steps(fault);
  const [target, run] = [environment(steps), runtime(steps, reply)];
  const pass =
    kind === "hook" ? dispatchRoutingSource(target, rawKey(index), run) : scheduled(target, run);
  // A pass may throw, as when D1 fails outside a source: the next one goes on.
  await Promise.race([pass.catch(() => "failed"), steps.stopped]);
  return steps.labels;
}

let owned = false;
async function configure(revision: number, rule: Rule, generation = 1) {
  const classifier = rule === "classifier";
  await storeRuleSet({
    revision,
    generation,
    enabled: true,
    routing: {
      configJson: JSON.stringify({
        schemaVersion: 1,
        adoptions: owned
          ? [{ pluginId: "synthetic-owner", ref: "silent", priority: 1, enabled: true }]
          : [],
        rules: classifier
          ? []
          : [
              {
                id: "synthetic-rule",
                priority: 1,
                match: 'channel == "mail"',
                outcome: rule.startsWith("notify") ? "notify" : rule,
                ...(rule === "notify, other category" ? { category: "other", urgent: true } : {}),
              },
            ],
        fallback: "unresolved",
      }),
      manifests: owned
        ? [
            {
              json: JSON.stringify({
                schemaVersion: 1,
                pluginId: "synthetic-owner",
                version: "1.0.0",
                protocol: "fumi-offer-v1",
                mode: "exclusive",
                inputFields: ["subject"],
                capabilities: ["offer"],
                match: 'subject == "Synthetic 1"',
              }),
            },
          ]
        : [],
    },
    destination: {
      id: "synthetic-receiver",
      adapter: {
        kind: "webhook",
        url: `https://receiver-${generation}.example.com/in`,
        authRef: "synthetic",
        timeoutMs: 1000,
      },
    },
    notifyReceivedAfter: "2026-11-01T00:00:00.000Z",
  });
}
/** A rule change as the MCP tools make one: a new rule set, then the observation step. */
async function change(rule: Rule, generation = 1) {
  const newest = await env.MAIL_CATALOG.prepare(
    "SELECT max(id) AS id FROM routing_rule_sets",
  ).first<{ id: number }>();
  await configure(newest!.id + 1, rule, generation);
  const steps = new Steps();
  await observeRoutingDispatch(environment(steps), runtime(steps, "accepts"));
}

const rawKey = (index: number) => `ingest/2026-12-20/synthetic-${index}/raw.eml`;
function extraction(index: number) {
  return env.MAIL_CATALOG.prepare(`INSERT OR REPLACE INTO mail_extractions(raw_key,extractor_version,
    raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,body_json_key,manifest_key,updated_at)
    VALUES(?,'mime-v1',?,1,?,'complete',?,'[]','body','manifest',?)`).bind(
    rawKey(index),
    SHA,
    `synthetic-${index}`,
    JSON.stringify({
      subject: `Synthetic ${index}`,
      from: { address: "from@example.invalid" },
      to: [{ address: "to@example.invalid" }],
    }),
    clock,
  );
}
async function mail(index: number, basis: Basis = "extracted") {
  await env.MAIL_CATALOG.batch([
    env.MAIL_CATALOG.prepare(`INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,
      receipt_key,received_at,receipt_snapshot,forward_status,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision,notify_events)
      VALUES('email_routing','ingress-v1',?,?,?,?,'{}','forwarded','present','valid',?,0,0,1)`).bind(
      `synthetic-${index}`,
      rawKey(index),
      `${rawKey(index)}.receipt`,
      new Date(clock).toISOString(),
      SHA,
    ),
    basis === "extracted"
      ? extraction(index)
      : env.MAIL_CATALOG.prepare(`INSERT INTO processing_jobs(raw_key,pipeline_version,attempt,instance_id,state,
          created_at,updated_at,next_check_at,failure_code) VALUES(?,'mime-v1',0,?,'failed',?,?,0,'workflow_failed')`).bind(
          rawKey(index),
          `synthetic-${index}`,
          clock,
          clock,
        ),
  ]);
}
async function reset(rule: Rule, basis: Basis) {
  clock = START;
  deliveries = [];
  await env.MAIL_CATALOG.batch(
    TABLES.map((table) => env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`)),
  );
  await clearRoutingConfiguration();
  await configure(1, rule);
  await mail(1, basis);
}

interface Settled {
  job: string | undefined;
  delivery: string | undefined;
  attempts: number;
}
async function state(index = 1): Promise<Settled> {
  const row = await env.MAIL_CATALOG.prepare(`SELECT j.state AS job,d.state AS delivery,d.attempts
    FROM routing_dispatch_jobs j LEFT JOIN plugin_deliveries d
    ON d.raw_key=j.raw_key AND d.plugin_id='tayori-webhook' WHERE j.raw_key=?`)
    .bind(rawKey(index))
    .first<{ job: string; delivery: string | null; attempts: number | null }>();
  return {
    job: row?.job,
    delivery: row?.delivery ?? undefined,
    attempts: row?.attempts ?? 0,
  };
}
/** Undisturbed scheduled passes until the mail is decided and its notification ended, at
 * most `limit`. */
async function settle(index = 1, limit = 8) {
  let now = await state(index);
  for (
    let pass = 0;
    pass < limit &&
    (now.delivery === "pending" || !["complete", "ignored"].includes(now.job ?? ""));
    pass++
  ) {
    clock += CRON_MS;
    // oxlint-disable-next-line no-await-in-loop -- Passes run one after another, as Cron's do.
    await invoke("scheduled");
    // oxlint-disable-next-line no-await-in-loop -- Read after each pass.
    now = await state(index);
  }
  return now;
}

/** What is wrong with a mail that settled after `event`, or null. */
function problem(settled: Settled, event = ""): string | null {
  const distinct = (field: "id" | "body" | "url") =>
    new Set(deliveries.map((delivery) => delivery[field])).size;
  // The receiver deduplicates by `webhook-id`, so a resend is no second notification as
  // long as it repeats the same ID and body, to the same receiver. A retry goes to the
  // destination that is configured by then, which has its own view of what is a repeat.
  if (distinct("id") > 1 || distinct("body") > 1) return "sent as two notifications";
  if (distinct("url") > 1 && event !== "a new destination") return "sent to two receivers";
  const accepted = deliveries.findIndex((delivery) => delivery.accepted);
  if (settled.job === "complete" && settled.delivery === "handled" && accepted !== -1) return null;
  // Never attempted, so the rules in force by then decide.
  if (MAY_IGNORE.has(event) && settled.job === "ignored" && !settled.attempts && !deliveries.length)
    return null;
  return `not settled: ${JSON.stringify(settled)}, ${deliveries.length} sent`;
}

/** The events after which a notification that was never attempted may be left out. */
const MAY_IGNORE = new Set(["a rule that ignores", "a rule that leaves"]);
const EVENTS: Record<string, () => Promise<unknown>> = {
  "another pass": () => invoke("scheduled"),
  "another pass after the leases expired": async () => {
    clock += 200_000;
    await invoke("scheduled");
  },
  "a rule that notifies with another category": () => change("notify, other category"),
  "a rule that ignores": () => change("ignore"),
  "a rule that leaves": () => change("leave"),
  "a new destination": () => change("notify", 2),
  "the extraction written again": async () => {
    clock += 1;
    await extraction(1).run();
  },
};

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(() => {
  owned = false;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a disturbance at every step of a dispatch pass", () => {
  /** `from`: the first step disturbed. A refused attempt runs as an accepted one until its
   * request, so only what follows is new. */
  const passes: {
    name: string;
    kind: "hook" | "scheduled";
    reply: Reply;
    before: Reply[];
    from?: string;
  }[] = [
    { name: "the first attempt, accepted", kind: "hook", reply: "accepts", before: [] },
    {
      name: "the first attempt, refused",
      kind: "hook",
      reply: "answers 503",
      before: [],
      from: "webhook",
    },
    // The receiver has the notification and fumi does not know: a retry must repeat it.
    {
      name: "a retry after a lost answer",
      kind: "scheduled",
      reply: "accepts",
      before: ["loses its answer"],
    },
  ];
  describe.each(["extracted", "failed"] as const)("of %s mail", (basis) => {
    it.each(passes)(
      "neither repeats nor loses the notification: $name",
      async ({ kind, reply, before, from }) => {
        const prepare = async () => {
          await reset("classifier", basis);
          for (const earlier of before) {
            // oxlint-disable-next-line no-await-in-loop -- Earlier attempts run in order.
            await invoke("hook", earlier);
            clock += CRON_MS;
          }
        };
        await prepare();
        const steps = await invoke(kind, reply);
        expect(steps).toContain("webhook");
        expect(problem(await settle())).toBeNull();
        const found: string[] = [];
        const first = from === undefined ? 0 : steps.indexOf(from);
        for (const [at, step] of steps.entries()) {
          if (at < first) continue;
          const faults: [string, Fault][] = [
            ...(["stop", "fail before", "fail after"] as const).map((fault): [string, Fault] => [
              fault,
              { at, kind: fault },
            ]),
            ...Object.entries(EVENTS).map(([name, run]): [string, Fault] => [
              name,
              { at, kind: "event", run },
            ]),
          ];
          for (const [name, fault] of faults) {
            // oxlint-disable-next-line no-await-in-loop -- One database and one clock.
            await prepare();
            // oxlint-disable-next-line no-await-in-loop -- As above.
            await invoke(kind, reply, fault);
            // oxlint-disable-next-line no-await-in-loop -- As above.
            const wrong = problem(await settle(), name);
            if (wrong) found.push(`${name} at step ${at} (${step}): ${wrong}`);
          }
        }
        expect(found).toEqual([]);
      },
      120_000,
    );
  });

  it("goes on with other mail after a rule change while an owner's answer is lost", async () => {
    owned = true;
    const prepare = () => reset("notify", "extracted");
    await prepare();
    const steps = await invoke("hook");
    expect(steps).toContain("owner offer");
    const found: string[] = [];
    for (const [at, step] of steps.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- One database and one clock.
      await prepare();
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await invoke("hook", "accepts", { at, kind: "event", run: () => change("notify") });
      // The offer's outcome stays unknown, so the mail goes on to the rules.
      // oxlint-disable-next-line no-await-in-loop -- As above.
      const first = problem(await settle());
      if (first) found.push(`step ${at} (${step}): ${first}`);
      deliveries = [];
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await mail(2);
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await invoke("hook", "accepts", undefined, 2);
      // oxlint-disable-next-line no-await-in-loop -- As above.
      const next = problem(await settle(2));
      if (next) found.push(`step ${at} (${step}), the next mail: ${next}`);
    }
    expect(found).toEqual([]);
  }, 60_000);
});
