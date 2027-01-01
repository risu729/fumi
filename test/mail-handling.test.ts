import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readMailHandling } from "../src/web/mail-handling.ts";
import { sha256Hex } from "../src/shared/model-request.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { webMail } from "../src/web/web-mail.ts";
import {
  classifierAnswer,
  offerState,
  reasonText,
  routingResult,
  ruleAction,
  rulesUsed,
} from "../web/handling-text.ts";
import { clearMail, insertMail, insertOutcome, insertSms } from "./synthetic-live-mail.ts";
import { policyJson } from "../src/routing/routing-config-store.ts";
import { clearRoutingConfiguration, storePolicy, storeRuleSet } from "./routing-store.ts";

// Synthetic rules only. The marker stands in for a private address in a rule body.
const SECRET = "rule-secret-marker@example.invalid";
const rules = {
  schemaVersion: 1,
  adoptions: [],
  rules: [
    {
      id: "synthetic-sign-in",
      priority: 10,
      match: `from == "${SECRET}"`,
      outcome: "review",
      category: "security",
      urgent: true,
      label: "Sign-in code",
    },
  ],
  fallback: "unresolved",
};
const owner: MailPrincipal = {
  id: "user:synthetic",
  scopes: ["mail:read", "mail:routing"],
  fromAddresses: [],
};
const reader: MailPrincipal = { ...owner, scopes: ["mail:read"] };
const now = Date.parse("2026-12-11T07:00:00.000Z");
const policy = (model: string) =>
  JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    provider: "anthropic",
    model,
    instructions: "Synthetic policy.",
    maxCallsPerDay: 10,
    minimumConfidence: 0.7,
    allowModelIgnore: true,
  });

/** The active dispatch configuration at `revision`. */
async function activate(revision: number, config: unknown = rules) {
  await storeRuleSet({
    schemaVersion: 1,
    revision,
    generation: 1,
    enabled: true,
    routing: { configJson: JSON.stringify(config), manifests: [] },
    destination: null,
  });
}

function lane(
  rawKey: string,
  name: string,
  state: string,
  payload: unknown,
  extra: { failure?: string; attempts?: number; updatedAt?: number } = {},
) {
  return env.MAIL_CATALOG.prepare(
    `INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,
    extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,grant_fields_json,
    state,failure_code,attempts,created_at,updated_at)
    VALUES(?,?,?,1,1,?,0,'synthetic/manifest','synthetic-target','{}',?,?,'[]',?,?,?,0,?)`,
  ).bind(
    `${rawKey}#${name}`,
    rawKey,
    name,
    "a".repeat(64),
    JSON.stringify(payload),
    "a".repeat(64),
    state,
    extra.failure ?? null,
    extra.attempts ?? 0,
    extra.updatedAt ?? Date.parse("2026-12-11T06:31:00.000Z"),
  );
}

function classification(rawKey: string, policySha256: string, result: unknown, state = "complete") {
  return env.MAIL_CATALOG.prepare(
    `INSERT INTO routing_classifications(raw_key,policy_sha256,source_sha256,manifest_key,state,
    result_json,failure_code,updated_at) VALUES (?,?,?,'synthetic/manifest',?,?,?,?)`,
  ).bind(
    rawKey,
    policySha256,
    "a".repeat(64),
    state,
    JSON.stringify(result),
    state === "held" ? (result as { evidenceCode: string }).evidenceCode : null,
    Date.parse("2026-12-11T06:30:30.000Z"),
  );
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
  await env.MAIL_CATALOG.exec(
    "DELETE FROM routing_classifications; DELETE FROM routing_dispatch_control;",
  );
  await clearRoutingConfiguration();
});

describe("mail handling", () => {
  it("shows the deciding rule as configured, the notification and every owner's lane", async () => {
    await activate(1);
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-handled");
    await insertOutcome(env.MAIL_CATALOG, key, {
      state: "complete",
      action: { state: "accepted", ruleId: "synthetic-sign-in", category: "security" },
    });
    await env.MAIL_CATALOG.batch([
      env.MAIL_CATALOG.prepare(
        "UPDATE routing_dispatch_outbox SET failure_code='http_acceptance_only',attempts=1,updated_at=? WHERE lane='action'",
      ).bind(Date.parse("2026-12-11T06:31:00.000Z")),
      // An owner that took no part (fumi's own decline) and one that declined.
      lane(key, "owner:synthetic-codes", "not_applicable", {}, { failure: "no_sign_in" }),
      lane(
        key,
        "owner:synthetic-owner",
        "not_applicable",
        { pluginId: "synthetic-owner", manifestVersion: "2.1.0", input: { subject: SECRET } },
        { attempts: 2 },
      ),
    ]);
    const handling = await readMailHandling(env, owner, "mail_synthetic-handled");
    expect(handling).toEqual({
      job: {
        state: "complete",
        reason: null,
        outcome: null,
        revision: 1,
        newestRevision: 1,
        at: "1970-01-01T00:00:00.000Z",
      },
      rule: {
        id: "synthetic-sign-in",
        label: "Sign-in code",
        match: `from == "${SECRET}"`,
        outcome: "notify",
        category: "security",
        urgent: true,
        found: "configured",
        ruleSets: null,
      },
      notification: {
        state: "accepted",
        failure: "http_acceptance_only",
        attempts: 1,
        at: "2026-12-11T06:31:00.000Z",
        category: "security",
        urgent: true,
        reason: "static_rule",
      },
      owners: [
        {
          id: "synthetic-codes",
          version: null,
          state: "not_applicable",
          failure: "no_sign_in",
          attempts: 0,
          at: "2026-12-11T06:31:00.000Z",
          category: null,
          urgent: null,
          reason: null,
        },
        {
          id: "synthetic-owner",
          version: "2.1.0",
          state: "not_applicable",
          failure: null,
          attempts: 2,
          at: "2026-12-11T06:31:00.000Z",
          category: null,
          urgent: null,
          reason: null,
        },
      ],
      classifications: [],
    });
    expect(rulesUsed(handling!.job!)).toBe(
      "Last run used version 1 of the routing rules. This is the latest version.",
    );
    expect(offerState(handling!.owners[0]!, true)).toBe("Not sent");
    expect(offerState(handling!.owners[1]!, true)).toBe("Declined by owner");
    // The mail fields an owner was offered are never read.
    expect(JSON.stringify(handling)).not.toContain("subject");

    // A newer rule set may hold another version of the rule, and the line says which set
    // decided and which is newest; a rule gone from the configuration has no expression.
    await activate(2);
    const newer = await readMailHandling(env, owner, "mail_synthetic-handled");
    expect(newer?.rule).toMatchObject({
      ruleSets: { decided: 1, newest: 2 },
      match: `from == "${SECRET}"`,
    });
    expect(rulesUsed(newer!.job!)).toBe(
      "Last run used version 1 of the routing rules. The latest version is 2.",
    );
    await activate(1, { ...rules, rules: [] });
    expect((await readMailHandling(env, owner, "mail_synthetic-handled"))?.rule).toEqual({
      id: "synthetic-sign-in",
      // A removed rule has no label any more: the screens name it by its ID.
      label: null,
      match: null,
      outcome: null,
      category: null,
      urgent: false,
      found: "removed",
      ruleSets: null,
    });
    // Rules that cannot be read are not said to be gone.
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_rule_sets SET fallback='synthetic-invalid'",
    ).run();
    const unreadable = await readMailHandling(env, owner, "mail_synthetic-handled");
    expect(unreadable?.rule).toMatchObject({
      id: "synthetic-sign-in",
      match: null,
      found: "unreadable",
    });
    expect(rulesUsed(unreadable!.job!)).toBe(
      "Last run used version 1 of the routing rules. Latest version unknown.",
    );
  });

  it("distinguishes an earlier notification's rule from the last routing pass", async () => {
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-prior");
    await insertOutcome(env.MAIL_CATALOG, key, {
      state: "complete",
      action: { state: "accepted", ruleId: "synthetic-sign-in", category: "security" },
    });
    // The job retained an accepted notification from version 1 on a later run.
    await activate(2);
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_dispatch_jobs SET revision=2, failure_code='prior_routing_outcome' WHERE raw_key=?",
    )
      .bind(key)
      .run();
    const handling = await readMailHandling(env, owner, "mail_synthetic-prior");
    expect(handling?.job).toMatchObject({ revision: 2, newestRevision: 2 });
    expect(handling?.rule?.ruleSets).toEqual({ decided: 1, newest: 2 });
  });

  it("shows a rule kept on the job of a mail it decided against notifying", async () => {
    await activate(1, {
      ...rules,
      rules: [{ id: "synthetic-quiet", priority: 1, match: "true", outcome: "ignore" }],
    });
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-quiet");
    await insertOutcome(env.MAIL_CATALOG, key, {
      state: "ignored",
      failureCode: "static_rule",
      ruleId: "synthetic-quiet",
    });
    expect(await readMailHandling(env, owner, "mail_synthetic-quiet")).toMatchObject({
      job: { state: "ignored", reason: "static_rule", outcome: "ignore", revision: 1 },
      rule: { id: "synthetic-quiet", match: "true", outcome: "ignore", ruleSets: null },
      notification: null,
      owners: [],
    });
  });

  it("shows the classifier's answers with their policy, and the model of the current one only", async () => {
    const current = policyJson(
      await storePolicy(JSON.parse(policy("claude-synthetic-current")) as Record<string, unknown>),
    );
    const currentSha = await sha256Hex(new TextEncoder().encode(current));
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-classified");
    await insertOutcome(env.MAIL_CATALOG, key, {
      state: "ignored",
      failureCode: "model_policy_exclusion",
    });
    await env.MAIL_CATALOG.batch([
      classification(key, currentSha, {
        outcome: "ignore",
        category: null,
        urgent: false,
        evidenceCode: "model_policy_exclusion",
      }),
      classification(
        key,
        "b".repeat(64),
        { outcome: "hold", category: null, urgent: false, evidenceCode: "model_uncertain" },
        "held",
      ),
    ]);
    await activate(9);
    const handling = await readMailHandling(env, owner, "mail_synthetic-classified");
    // A classifier decision still carries the last routing version.
    expect(rulesUsed(handling!.job!)).toBe(
      "Last run used version 1 of the routing rules. The latest version is 9.",
    );
    expect(routingResult(handling!.job!)).toBe("Left for routine review");
    expect(classifierAnswer(handling!.classifications[0]!)).toBe("Leave for routine review");
    expect(reasonText("model_policy_exclusion")).toBe(
      "The classifier found this outside the alert policy.",
    );
    expect(classifierAnswer(handling!.classifications[1]!)).toBe("No decision yet");
    // Answers stored before ADR 0017 read by their new names.
    expect(handling?.rule).toBeNull();
    expect(handling?.classifications).toEqual([
      {
        policy: currentSha.slice(0, 8),
        current: true,
        model: "claude-synthetic-current",
        state: "complete",
        outcome: "leave",
        category: null,
        urgent: false,
        reason: "model_policy_exclusion",
        hold: null,
        at: "2026-12-11T06:30:30.000Z",
      },
      {
        policy: "bbbbbbbb",
        current: false,
        model: null,
        state: "held",
        outcome: "unknown",
        category: null,
        urgent: false,
        reason: "model_uncertain",
        hold: "model_uncertain",
        at: "2026-12-11T06:30:30.000Z",
      },
    ]);
    // Without a readable policy, whether an answer's policy is current is unknown.
    await env.MAIL_CATALOG.prepare(
      "UPDATE routing_policies SET model='other-synthetic-model'",
    ).run();
    expect(
      (await readMailHandling(env, owner, "mail_synthetic-classified"))?.classifications.map(
        (row) => [row.current, row.model],
      ),
    ).toEqual([
      [false, null],
      [false, null],
    ]);
    await clearRoutingConfiguration();
    expect(
      (await readMailHandling(env, owner, "mail_synthetic-classified"))?.classifications.map(
        (row) => row.current,
      ),
    ).toEqual([null, null]);
  });

  it("needs mail:routing, and is null for mail no routing looked at", async () => {
    await activate(1);
    const key = await insertMail(env.MAIL_CATALOG, "synthetic-scoped");
    await insertMail(env.MAIL_CATALOG, "synthetic-unrouted");
    await insertOutcome(env.MAIL_CATALOG, key, {
      state: "complete",
      action: { state: "accepted", ruleId: "synthetic-sign-in", category: "security" },
    });
    expect(await readMailHandling(env, reader, "mail_synthetic-scoped")).toBeNull();
    expect(await readMailHandling(env, owner, "mail_synthetic-unrouted")).toBeNull();
    expect(await readMailHandling(env, owner, "mail_synthetic-missing")).toBeNull();
    // The details carry it only for a principal with the scope; the rule body stays
    // behind it.
    const page = async (principal: MailPrincipal) => {
      const result = await webMail(env, principal, "UTC", () => now).details(
        "mail_synthetic-scoped",
      );
      if (result.status !== "ready") throw new Error(result.status);
      return result.handling;
    };
    expect(await page(reader)).toBeNull();
    expect(JSON.stringify(await page(reader))).not.toContain(SECRET);
    expect((await page(owner))?.rule?.match).toContain(SECRET);
  });

  it("leaves the details whole when the evidence cannot be read", async () => {
    await insertMail(env.MAIL_CATALOG, "synthetic-outage");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      MAIL_ARCHIVE: env.MAIL_ARCHIVE,
      MAIL_CATALOG: {
        prepare: (sql: string) => {
          if (sql.includes("routing_dispatch_jobs")) throw new Error("synthetic D1 outage");
          return env.MAIL_CATALOG.prepare(sql);
        },
      },
    } as unknown as typeof env;
    expect(await readMailHandling(broken, owner, "mail_synthetic-outage")).toBeNull();
    const result = await webMail(broken, owner, "UTC", () => now).details("mail_synthetic-outage");
    expect(result).toMatchObject({
      status: "ready",
      sender: { from: { address: "sender@example.invalid" } },
      handling: null,
    });
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({ event: "web_mail_handling_failed", error: "Error" }),
    );
    error.mockRestore();
  });

  it("shows the rule, the owners and the classifier of an SMS, only with sms:read", async () => {
    await activate(1);
    const stored = policyJson(
      await storePolicy(JSON.parse(policy("claude-synthetic-model")) as Record<string, unknown>),
    );
    const policySha = await sha256Hex(new TextEncoder().encode(stored));
    const [ruled, judged, waiting] = await insertSms(env.MAIL_CATALOG, [
      { at: "2026-12-11T06:30:00.000Z" },
      { at: "2026-12-11T06:31:00.000Z" },
      { at: "2026-12-11T06:32:00.000Z" },
    ]);
    await insertOutcome(env.MAIL_CATALOG, ruled!.rawKey, {
      state: "complete",
      action: { state: "accepted", ruleId: "synthetic-sign-in", category: "security" },
      owner: { id: "synthetic-owner", state: "not_applicable" },
    });
    await insertOutcome(env.MAIL_CATALOG, judged!.rawKey, {
      state: "complete",
      failureCode: "model_spam",
      outcome: "leave",
      spam: 1,
    });
    await env.MAIL_CATALOG.prepare(
      `INSERT INTO sms_routing_classifications(raw_key,policy_sha256,source_sha256,manifest_key,state,
      result_json,updated_at) VALUES (?,?,?,'sms-v1','complete',?,?)`,
    )
      .bind(
        judged!.rawKey,
        policySha,
        "a".repeat(64),
        JSON.stringify({
          outcome: "leave",
          category: null,
          urgent: false,
          evidenceCode: "model_spam",
        }),
        now,
      )
      .run();
    const smsOwner: MailPrincipal = { ...owner, scopes: ["mail:routing", "sms:read"] };
    const details = (id: string, principal = smsOwner) =>
      webMail(env, principal, "UTC", () => now).details(id);
    expect(await details(ruled!.id)).toMatchObject({
      status: "ready",
      // The page of an SMS shows its sender already.
      sender: null,
      handling: {
        rule: { id: "synthetic-sign-in", label: "Sign-in code", found: "configured" },
        notification: { state: "accepted" },
        owners: [{ id: "synthetic-owner", state: "not_applicable" }],
        classifications: [],
      },
    });
    expect(await details(judged!.id)).toMatchObject({
      status: "ready",
      handling: {
        job: { state: "complete", outcome: "leave", reason: "model_spam" },
        rule: null,
        classifications: [
          {
            current: true,
            model: "claude-synthetic-model",
            outcome: "leave",
            reason: "model_spam",
          },
        ],
      },
    });
    // Not routed yet, or a sign-in that may not see the rules.
    const nothing = { status: "ready", sender: null, handling: null, now, timeZone: "UTC" };
    expect(await details(waiting!.id)).toEqual(nothing);
    expect(await details(`sms_${crypto.randomUUID()}`)).toEqual({ status: "not_found" });
    // Evidence that cannot be read is not "nothing recorded": the page can try again.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      MAIL_CATALOG: {
        prepare: (sql: string) => {
          if (sql.includes("sms_routing_classifications")) throw new Error("synthetic D1 outage");
          return env.MAIL_CATALOG.prepare(sql);
        },
      },
    } as unknown as typeof env;
    expect(await webMail(broken, smsOwner, "UTC", () => now).details(judged!.id)).toEqual({
      status: "unavailable",
    });
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({ event: "web_mail_details_failed", error: "Error" }),
    );
    error.mockRestore();
    expect(await details(ruled!.id, { ...owner, scopes: ["sms:read"] })).toEqual(nothing);
    // No mail scope reaches an SMS.
    expect(await details(ruled!.id, owner)).toEqual({ status: "not_allowed" });
    expect(await readMailHandling(env, owner, ruled!.id)).toBeNull();
  });
});

describe("mail handling descriptions", () => {
  it("distinguishes an unsuccessful alert from a finished run and the mail's own state", () => {
    const job = {
      state: "complete",
      outcome: "notify",
      reason: null,
      revision: 9,
      newestRevision: 9,
      at: "",
    } as const;
    expect(routingResult(job)).toBe("Routing finished");
    expect(routingResult({ ...job, state: "held" })).toBe("Routing on hold");
    expect(routingResult({ ...job, state: "dead" })).toBe("Routing stopped after a failure");
    expect(routingResult({ ...job, state: "ignored", outcome: "ignore" })).toBe(
      "Skipped routine review",
    );
    expect(ruleAction(null)).toBe("Request Web Push only");
    expect(ruleAction("unresolved")).toBe("Ask the classifier");
  });

  it("explains reasons without guessing at a new code or a retry", () => {
    expect(reasonText("model_budget_exhausted")).toContain("daily limit");
    expect(reasonText("policy_unavailable")).toContain("policy could not be read");
    expect(reasonText("notification_pending")).toContain("no confirmation");
    expect(reasonText("model_note_monthly_report")).toBe(
      'A sender note allowed skipping review for "monthly report".',
    );
    expect(reasonText("model_uncertain")).toBe("The classifier was unsure.");
    expect(reasonText("body_exceeds_bound")).toContain("or could not be read");
    expect(reasonText("input_unavailable")).toContain("input this plugin needs");
    expect(reasonText("synthetic_new_code")).toBe('Recorded reason code "synthetic_new_code".');
    expect(reasonText("constructor")).toBe('Recorded reason code "constructor".');
    expect(reasonText(null)).toBeNull();
  });
});
