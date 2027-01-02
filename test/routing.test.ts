import { describe, expect, it, vi } from "vitest";
import {
  compileShadowRouter,
  isValidRoutingRuleMatch,
  ROUTING_LIMITS,
  RoutingConfigError,
  shadowClaimState,
} from "../src/routing/routing.ts";
import { MATCH_FIELDS } from "../src/routing/routing-fields.ts";

const mail = {
  subject: "お支払い確認 12345",
  from: "sender@example.invalid",
  to: "recipient@example.invalid",
  hasAttachments: true,
};
const manifest = {
  schemaVersion: 1,
  pluginId: "synthetic-owner",
  version: "1.0.0",
  protocol: "fumi-offer-v1",
  mode: "exclusive",
  inputFields: ["subject"],
  capabilities: ["offer"],
  match: 'subject.contains("確認")',
};
const baseConfig = {
  schemaVersion: 1,
  adoptions: [] as Record<string, unknown>[],
  rules: [
    {
      id: "synthetic-review",
      priority: 10,
      match: 'hasAttachments && subject.startsWith("お支払い") && from.endsWith(".invalid")',
      outcome: "notify",
    },
  ],
  fallback: "unresolved",
};

async function hash(json: string) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function adopted(
  overrides: Record<string, unknown> = {},
  ownerOverrides: Record<string, unknown> = {},
) {
  const json = JSON.stringify({ ...manifest, ...ownerOverrides });
  const adoption = {
    pluginId: manifest.pluginId,
    ref: "owner",
    priority: 1,
    enabled: true,
    ...overrides,
  };
  const config = { ...baseConfig, adoptions: [adoption] };
  const published = [{ json }];
  return {
    config,
    published,
    router: () => compileShadowRouter(config, published),
  };
}

describe("bounded shadow CEL routing in workerd", () => {
  it("evaluates an SMS only against manifests that read channel (ADR 0014)", async () => {
    const sms = { subject: "", from: "+81000000009", to: "+817000000001", hasAttachments: false };
    const reading = await adopted(
      {},
      {
        inputFields: ["subject", "channel"],
        match: 'channel == "sms" || subject.contains("確認")',
      },
    );
    const router = await reading.router();
    expect(router.evaluate({ ...sms, channel: "sms" }, "live", null).candidates).toHaveLength(1);
    // Mail leaves `channel` out and reads as "mail".
    expect(router.evaluate(mail, "live", null).candidates).toHaveLength(1);
    expect(
      router.evaluate({ ...mail, subject: "合成", channel: "mail" }, "live", null).candidates,
    ).toHaveLength(0);
    const mailOnly = await (await adopted({}, { match: "true" })).router();
    expect(mailOnly.evaluate({ ...sms, channel: "sms" }, "live", null).candidates).toHaveLength(0);
    expect(mailOnly.evaluate(sms, "live", null).candidates).toHaveLength(1);
    expect(mailOnly.evaluate({ ...sms, channel: "fax" }, "live", null).status).toBe(
      "invalid_metadata",
    );
    // A manifest that reads `channel` must also be offered it, so an SMS is always marked.
    await expect(
      (
        await adopted(
          {},
          {
            inputFields: ["subject", "channel"],
            offerInputFields: ["subject", "envelope"],
          },
        )
      ).router(),
    ).rejects.toThrow(RoutingConfigError);
    // Ordinary rules may read `channel` too (ADR 0017 item 9).
    await expect(
      compileShadowRouter(
        {
          ...baseConfig,
          rules: [{ ...baseConfig.rules[0], match: 'channel == "sms"' }],
        },
        [],
      ),
    ).resolves.toBeDefined();
  });
  it("lets rules read authDomain and channel, and evaluates only channel rules for an SMS (ADR 0017 item 9)", async () => {
    const sms = {
      subject: "",
      from: "+81000000009",
      to: "+817000000001",
      hasAttachments: false,
      channel: "sms",
    };
    const router = await compileShadowRouter(
      {
        ...baseConfig,
        rules: [
          { id: "by-domain", priority: 1, match: 'authDomain == "example.com"', outcome: "ignore" },
          { id: "catch-all", priority: 2, match: "true", outcome: "leave" },
          {
            id: "sms-sender",
            priority: 3,
            match: 'channel == "sms" && from == "+81000000009"',
            outcome: "notify",
          },
        ],
      },
      [],
    );
    expect(router.needs.rules.sender).toBe(true);
    // Without a value, authDomain is empty and a domain rule does not match.
    expect(router.evaluate(mail, "live", null).fallback.ruleId).toBe("catch-all");
    expect(router.evaluate({ ...mail, authDomain: "example.com" }, "live", null).fallback).toEqual({
      outcome: "ignore",
      ruleId: "by-domain",
    });
    // A mail rule, even a catch-all, never decides an SMS.
    expect(router.evaluate(sms, "live", null).fallback.ruleId).toBe("sms-sender");
    expect(router.evaluate({ ...sms, from: "+81000000008" }, "live", null).fallback).toEqual({
      outcome: "unresolved",
      ruleId: null,
    });
    expect(
      router.evaluate(
        { ...mail, authDomain: "x".repeat(ROUTING_LIMITS.fieldBytes + 1) },
        "live",
        null,
      ).status,
    ).toBe("invalid_metadata");
    expect((await compileShadowRouter(baseConfig, [])).needs.rules.sender).toBe(false);
    expect(await isValidRoutingRuleMatch('authDomain.endsWith(".example.com")')).toBe(true);
    // A manifest's match reads only what its inputFields name.
    await expect(
      (await adopted({}, { inputFields: ["subject"], match: 'authDomain == "x"' })).router(),
    ).rejects.toBeInstanceOf(RoutingConfigError);
  });
  it("lets rules read recipient and dmarc (ADR 0021 decision 2)", async () => {
    const router = await compileShadowRouter(
      {
        ...baseConfig,
        rules: [
          {
            id: "service-spam",
            priority: 1,
            match: 'recipient == "service@example.test" && dmarc != "pass"',
            outcome: "ignore",
          },
        ],
      },
      [],
    );
    expect(router.needs.rules.sender).toBe(true);
    const sent = { ...mail, recipient: "service@example.test" };
    expect(router.evaluate({ ...sent, dmarc: "fail" }, "live", null).fallback.ruleId).toBe(
      "service-spam",
    );
    expect(router.evaluate({ ...sent, dmarc: "pass" }, "live", null).fallback.ruleId).toBe(null);
    // Without values both are empty.
    expect(router.evaluate(mail, "live", null).fallback.ruleId).toBe(null);
    // recipient alone needs no read of the original.
    expect(
      (
        await compileShadowRouter(
          {
            ...baseConfig,
            rules: [{ id: "r", priority: 1, match: 'recipient.startsWith("a")', outcome: "leave" }],
          },
          [],
        )
      ).needs.rules,
    ).toEqual({ sender: false, signIn: false, recipient: true });
    expect(await isValidRoutingRuleMatch('dmarc == "none"')).toBe(true);
    expect(
      router.evaluate(
        { ...mail, recipient: "x".repeat(ROUTING_LIMITS.fieldBytes + 1) },
        "live",
        null,
      ).status,
    ).toBe("invalid_metadata");
  });
  it("pushes for push-only rules without letting them decide the outcome", async () => {
    const config = {
      ...baseConfig,
      rules: [
        // Push only: first, but the next rule still decides.
        { id: "code-push", priority: 1, match: "hasCode || hasSignInLink", push: true },
        { id: "noise", priority: 2, match: 'from == "noise@example.invalid"', outcome: "ignore" },
        {
          id: "noise-pushed",
          priority: 3,
          match: 'from == "loud@example.invalid"',
          outcome: "ignore",
          push: true,
        },
        { id: "kept", priority: 4, match: 'subject.contains("kept")', outcome: "leave" },
      ],
    };
    const router = await compileShadowRouter(config, []);
    const plain = { ...mail, subject: "kept" };
    expect(router.evaluate({ ...plain, hasCode: true }, "live", null).fallback).toEqual({
      outcome: "leave",
      ruleId: "kept",
      push: true,
    });
    expect(router.evaluate({ ...plain, hasSignInLink: true }, "live", null).fallback.push).toBe(
      true,
    );
    // Routing has neither input: the push-only rule does not match and decides nothing.
    expect(router.evaluate(plain, "live", null).fallback).toEqual({
      outcome: "leave",
      ruleId: "kept",
    });
    // No rule decides: the fallback, still pushed.
    expect(router.evaluate({ ...mail, hasCode: true }, "live", null).fallback).toEqual({
      outcome: "unresolved",
      ruleId: null,
      push: true,
    });
    // An ignore rule without push stops it; one with push pushes.
    expect(
      router.evaluate({ ...mail, from: "noise@example.invalid", hasCode: true }, "live", null)
        .fallback,
    ).toEqual({ outcome: "ignore", ruleId: "noise" });
    expect(
      router.evaluate({ ...mail, from: "loud@example.invalid" }, "live", null).fallback,
    ).toEqual({
      outcome: "ignore",
      ruleId: "noise-pushed",
      push: true,
    });
    // Never for an SMS.
    expect(
      router.evaluate({ ...mail, channel: "sms", hasCode: true }, "live", null).fallback.push,
    ).toBeUndefined();
    // An ignore fallback stops it too.
    const ignoring = await compileShadowRouter(
      { ...config, rules: [config.rules[0]], fallback: "ignore" },
      [],
    );
    expect(ignoring.evaluate({ ...mail, hasCode: true }, "live", null).fallback).toEqual({
      outcome: "ignore",
      ruleId: null,
    });
    // A rule without an outcome must push and say nothing else.
    const refused = [
      [{ id: "bare", priority: 1, match: "hasCode" }],
      [{ id: "bare", priority: 1, match: "hasCode", push: false }],
      [{ id: "bare", priority: 1, match: "hasCode", push: true, urgent: true }],
    ];
    await Promise.all(
      refused.map((rules) =>
        expect(compileShadowRouter({ ...baseConfig, rules }, [])).rejects.toBeInstanceOf(
          RoutingConfigError,
        ),
      ),
    );
    expect(await isValidRoutingRuleMatch("hasCode && !hasSignInLink")).toBe(true);
  });
  it("lets every rule read what fumi found in the message, and a push rule what the list shows", async () => {
    const router = await compileShadowRouter(
      {
        ...baseConfig,
        rules: [
          {
            id: "link",
            priority: 1,
            match: 'hasSignInLink && signInLinkHost == "app.example.com"',
            outcome: "leave",
          },
          { id: "code", priority: 2, match: "hasCode", outcome: "ignore", push: true },
          { id: "push", priority: 3, match: "hasCode || hasSignInLink", push: true },
        ],
      },
      [],
    );
    expect(router.needs.rules).toEqual({ sender: false, signIn: true, recipient: false });
    const link = { hasCode: false, hasSignInLink: true, signInLinkHost: "app.example.com" };
    const none = { hasCode: false, hasSignInLink: false, signInLinkHost: "" };
    expect(router.evaluate({ ...mail, ...link }, "live", null, none).fallback).toEqual({
      outcome: "leave",
      ruleId: "link",
    });
    expect(router.evaluate({ ...mail, ...link }, "live", null, link).fallback.push).toBe(true);
    // What the list shows decides nothing but the push.
    expect(router.evaluate(mail, "live", null, { ...none, hasCode: true }).fallback).toEqual({
      outcome: "unresolved",
      ruleId: null,
      push: true,
    });
    expect(
      router.evaluate(
        { ...mail, signInLinkHost: "x".repeat(ROUTING_LIMITS.fieldBytes + 1) },
        "live",
        null,
      ).status,
    ).toBe("invalid_metadata");
    // A push-only rule alone needs nothing read: the push step has it.
    const pushOnly = { id: "push", priority: 1, match: "hasCode", push: true };
    expect(
      (await compileShadowRouter({ ...baseConfig, rules: [pushOnly] }, [])).needs.rules.signIn,
    ).toBe(false);
  });
  it("lets a manifest of either mode read and ask for any field of the catalog", async () => {
    await Promise.all(
      (["exclusive", "observer"] as const).map(async (mode) => {
        const fields = MATCH_FIELDS.filter((field) => mode === "exclusive" || field !== "channel");
        const setup = await adopted(
          {},
          {
            mode,
            inputFields: fields,
            offerInputFields: fields,
            match: 'hasCode && authDomain == "example.com" && recipient == "a@example.com"',
          },
        );
        const router = await setup.router();
        expect(router.needs[mode]).toEqual({ sender: true, signIn: true, recipient: true });
        const metadata = { ...mail, authDomain: "example.com", recipient: "a@example.com" };
        expect(router.evaluate(metadata, "live", null).candidates).toEqual([]);
        expect(
          router.evaluate({ ...metadata, hasCode: true }, "live", null).candidates,
        ).toHaveLength(1);
      }),
    );
  });
  it("marks spam only by an ignore rule (ADR 0021 decisions 2 and 4)", async () => {
    const router = await compileShadowRouter(
      {
        ...baseConfig,
        rules: [
          {
            id: "service-spam",
            priority: 1,
            match: 'recipient == "service@example.test" && dmarc != "pass"',
            outcome: "ignore",
            spam: true,
          },
          { id: "plain-ignore", priority: 2, match: 'subject == "noise"', outcome: "ignore" },
        ],
      },
      [],
    );
    expect(
      router.evaluate({ ...mail, recipient: "service@example.test" }, "live", null).fallback,
    ).toEqual({ outcome: "ignore", ruleId: "service-spam", spam: true });
    expect(router.evaluate({ ...mail, subject: "noise" }, "live", null).fallback).toEqual({
      outcome: "ignore",
      ruleId: "plain-ignore",
    });
    const refused = [
      [{ id: "s", priority: 1, match: "hasAttachments", outcome: "leave", spam: true }],
      [{ id: "s", priority: 1, match: "hasAttachments", outcome: "notify", spam: true }],
      [{ id: "s", priority: 1, match: "hasAttachments", outcome: "unresolved", spam: true }],
      [{ id: "s", priority: 1, match: "hasCode", push: true, spam: true }],
    ];
    await Promise.all(
      refused.map((rules) =>
        expect(compileShadowRouter({ ...baseConfig, rules }, [])).rejects.toBeInstanceOf(
          RoutingConfigError,
        ),
      ),
    );
  });
  it("applies an expiring rule only to mail received before its expiry (fumi#500)", async () => {
    const expiresAt = "2027-02-01T00:00:00.000Z";
    const deadline = Date.parse(expiresAt);
    const router = await compileShadowRouter(
      {
        ...baseConfig,
        rules: [
          {
            id: "campaign-ignore",
            priority: 1,
            match: 'subject == "campaign"',
            outcome: "ignore",
            expiresAt,
          },
          {
            id: "campaign-push",
            priority: 2,
            match: 'subject == "campaign"',
            push: true,
            expiresAt,
          },
          { id: "campaign-notify", priority: 3, match: 'subject == "campaign"', outcome: "notify" },
        ],
      },
      [],
    );
    const campaign = { ...mail, subject: "campaign" };
    // One millisecond before the deadline the rule decides.
    expect(router.evaluate(campaign, "live", deadline - 1).fallback).toEqual({
      outcome: "ignore",
      ruleId: "campaign-ignore",
    });
    // At the deadline and after it, the mail is routed as if the rules were not there:
    // the next rule decides and the expired push-only rule pushes nothing. No cleanup ran.
    for (const receivedAt of [deadline, deadline + 1, deadline + 86_400_000]) {
      const decision = router.evaluate(campaign, "live", receivedAt);
      expect(decision.fallback).toEqual({ outcome: "notify", ruleId: "campaign-notify" });
    }
    // An unknown receive time cannot be shown to be before the expiry.
    expect(router.evaluate(campaign, "live", null).fallback.ruleId).toBe("campaign-notify");
    // Before the deadline the push-only rule pushes what the notify rule decides.
    const noIgnore = await compileShadowRouter(
      {
        ...baseConfig,
        rules: [
          {
            id: "campaign-push",
            priority: 2,
            match: 'subject == "campaign"',
            push: true,
            expiresAt,
          },
          { id: "campaign-notify", priority: 3, match: 'subject == "campaign"', outcome: "notify" },
        ],
      },
      [],
    );
    expect(noIgnore.evaluate(campaign, "live", deadline - 1).fallback.push).toBe(true);
    expect(noIgnore.evaluate(campaign, "live", deadline).fallback.push).toBeUndefined();
    // Only a toISOString instant is an expiry.
    await Promise.all(
      ["2027-02-01T00:00:00Z", "2027-02-01", "2027-02-30T00:00:00.000Z", "tomorrow"].map((value) =>
        expect(
          compileShadowRouter(
            {
              ...baseConfig,
              rules: [{ id: "x", priority: 1, match: "true", outcome: "ignore", expiresAt: value }],
            },
            [],
          ),
        ).rejects.toBeInstanceOf(RoutingConfigError),
      ),
    );
  });
  it("lets rules read the time of day fumi received the mail", async () => {
    const compile = (match: string, more: Record<string, unknown> = {}) =>
      compileShadowRouter(
        {
          ...baseConfig,
          rules: [{ id: "timed", priority: 1, match, outcome: "ignore", ...more }],
        },
        [],
      );
    const decides = (router: Awaited<ReturnType<typeof compile>>, time: string | null) =>
      router.evaluate(mail, "live", time === null ? null : Date.parse(time)).fallback.ruleId ===
      "timed";
    const jst = 'receivedAt.timeIn("Asia/Tokyo")';

    const reboot = await compile(`hasAttachments && ${jst} >= "01:54" && ${jst} < "02:00"`);
    expect(reboot.needs.rules.sender).toBe(false);
    for (const [time, expected] of [
      ["2026-12-31T16:53:59.999Z", false],
      ["2026-12-31T16:54:00.000Z", true],
      ["2026-12-31T16:55:23.779Z", true],
      ["2026-12-31T16:59:59.999Z", true],
      ["2026-12-31T17:00:00.000Z", false],
      // 01:55 in UTC is not 01:55 in Japan.
      ["2026-12-31T01:55:00.000Z", false],
    ] as const)
      expect([time, decides(reboot, time)]).toEqual([time, expected]);

    // Over midnight, and midnight itself is 00:00, never 24:00.
    const midnight = await compile(`${jst} >= "23:50" || ${jst} < "00:10"`);
    for (const [time, expected] of [
      ["2026-12-31T14:49:59.999Z", false],
      ["2026-12-31T14:50:00.000Z", true],
      ["2026-12-31T15:00:00.000Z", true],
      ["2026-12-31T15:10:00.000Z", false],
    ] as const)
      expect([time, decides(midnight, time)]).toEqual([time, expected]);
    expect(decides(await compile(`${jst} == "00:00"`), "2026-12-31T15:00:30.000Z")).toBe(true);

    // Daylight saving time moves the same wall clock: UTC+11 in January, UTC+10 in July.
    const sydney = await compile('"09:00" == receivedAt.timeIn("Australia/Sydney")');
    expect(decides(sydney, "2027-01-15T22:00:00.000Z")).toBe(true);
    expect(decides(sydney, "2027-07-15T22:00:00.000Z")).toBe(false);
    expect(decides(sydney, "2027-07-15T23:00:00.000Z")).toBe(true);
    const utc = await compile('receivedAt.timeIn("UTC") == "16:55"');
    expect(decides(utc, "2026-12-31T16:55:23.779Z")).toBe(true);

    // An unknown receive time matches no such rule, a negated or push-only one included.
    for (const match of [`${jst} < "23:59"`, `!(${jst} == "01:55")`, `true || ${jst} == "01:55"`]) {
      // oxlint-disable-next-line no-await-in-loop
      const router = await compile(match);
      expect(decides(router, null)).toBe(false);
      expect(decides(router, "2026-12-31T03:00:00.000Z")).toBe(true);
    }
    const push = await compile(`${jst} < "12:00"`, { outcome: undefined, push: true });
    expect(push.evaluate(mail, "live", null).fallback.push).toBeUndefined();
    expect(push.evaluate(mail, "live", Date.parse("2026-12-31T16:00:00Z")).fallback.push).toBe(
      true,
    );

    // An SMS too, for a rule that names channel.
    const sms = await compile(`channel == "sms" && ${jst} < "06:00"`);
    expect(
      sms.evaluate({ ...mail, channel: "sms" }, "live", Date.parse("2026-12-31T16:00:00Z")).fallback
        .ruleId,
    ).toBe("timed");

    // The metadata cannot supply it.
    expect(reboot.evaluate({ ...mail, receivedAt: 0 }, "live", 0).status).toBe("invalid_metadata");
  });
  it.each([
    'receivedAt.timeIn("Asia/Tokyo")',
    "receivedAt == receivedAt",
    'receivedAt > "01:54"',
    'receivedAt.timeIn("Mars/Olympus") < "01:54"',
    'receivedAt.timeIn("") < "01:54"',
    'receivedAt.timeIn("JST") < "01:54"',
    'receivedAt.timeIn("BST") < "01:54"',
    'receivedAt.timeIn("+09:00") < "01:54"',
    'receivedAt.timeIn("Etc/GMT+9") < "01:54"',
    'receivedAt.timeIn(subject) < "01:54"',
    'receivedAt.timeIn("Asia/Tokyo", "UTC") < "01:54"',
    'receivedAt.timeIn() < "01:54"',
    'subject.timeIn("Asia/Tokyo") < "01:54"',
    'timeIn("Asia/Tokyo") < "01:54"',
    'receivedAt.timeIn("Asia/Tokyo") < "1:54"',
    'receivedAt.timeIn("Asia/Tokyo") < "24:00"',
    'receivedAt.timeIn("Asia/Tokyo") < "01:54:00"',
    'receivedAt.timeIn("Asia/Tokyo") < subject',
    'receivedAt.timeIn("Asia/Tokyo") == receivedAt.timeIn("UTC")',
    'receivedAt.timeIn("Asia/Tokyo").startsWith("01")',
    'receivedAt.contains("01")',
    'subject < "b"',
    "hasAttachments >= false",
  ])("rejects a time of day outside its one form: %s", async (match) => {
    expect(await isValidRoutingRuleMatch(match)).toBe(false);
  });
  it("does not let an owner manifest read the receive time", async () => {
    const match = 'receivedAt.timeIn("Asia/Tokyo") < "06:00"';
    await expect((await adopted({}, { match })).router()).rejects.toBeInstanceOf(
      RoutingConfigError,
    );
    await expect(
      (await adopted({}, { match, inputFields: ["subject", "receivedAt"] })).router(),
    ).rejects.toBeInstanceOf(RoutingConfigError);
  });
  it("reads a legacy review rule as notify and supports explicit generic categories and urgency", async () => {
    const legacy = await compileShadowRouter(baseConfig, []);
    expect(legacy.evaluate(mail, "live", null).fallback).toEqual({
      outcome: "notify",
      ruleId: "synthetic-review",
    });
    const router = await compileShadowRouter(
      {
        ...baseConfig,
        rules: [{ ...baseConfig.rules[0], category: "security", urgent: true }],
      },
      [],
    );
    expect(router.evaluate(mail, "live", null).fallback).toEqual({
      outcome: "notify",
      ruleId: "synthetic-review",
      category: "security",
      urgent: true,
    });
  });
  it("decides leave and notify rules by their own names", async () => {
    const router = await compileShadowRouter(
      {
        ...baseConfig,
        rules: [
          { id: "synthetic-leave", priority: 1, match: "hasAttachments", outcome: "leave" },
          { id: "synthetic-notify", priority: 2, match: "true", outcome: "notify" },
        ],
        fallback: "leave",
      },
      [],
    );
    expect(router.evaluate(mail, "live", null).fallback).toEqual({
      outcome: "leave",
      ruleId: "synthetic-leave",
    });
    expect(router.evaluate({ ...mail, hasAttachments: false }, "live", null).fallback).toEqual({
      outcome: "notify",
      ruleId: "synthetic-notify",
    });
  });
  it.each([
    { outcome: "ignore", category: "action_required" },
    { outcome: "unresolved", urgent: true },
    { outcome: "ignore", urgent: false },
    { outcome: "leave", category: "notice" },
  ])("rejects notification category/urgency on non-notify rules %#", async (overrides) => {
    await expect(
      compileShadowRouter({ ...baseConfig, rules: [{ ...baseConfig.rules[0], ...overrides }] }, []),
    ).rejects.toThrow();
  });
  it.each([
    { category: "https://notification.example.com/offer" },
    { category: "a".repeat(65) },
    { target: "desk" },
  ])(
    "rejects destinations and legacy bot targets as classification evidence %#",
    async (overrides) => {
      await expect(
        compileShadowRouter(
          { ...baseConfig, rules: [{ ...baseConfig.rules[0], ...overrides }] },
          [],
        ),
      ).rejects.toThrow();
    },
  );
  it.each([
    'subject == "お支払い確認 12345"',
    'subject != "unrelated" && hasAttachments == true',
    "!(hasAttachments == false) && (false || true)",
    '"確認".contains("確") && subject.endsWith("12345")',
    // Accepted escapes keep their JSON meaning in the CEL parser.
    'subject.contains("\\u78ba\\u8a8d") && "\\"\\\\\\t" == "\\u0022\\u005c\\u0009"',
    '"\\b\\f\\n\\r" == "\\u0008\\u000C\\u000a\\u000d"',
  ])("supports the declared boolean/string CEL subset %#", async (match) => {
    const router = await compileShadowRouter(
      {
        ...baseConfig,
        rules: [{ id: "synthetic-subset", priority: 1, match, outcome: "notify" }],
      },
      [],
    );
    expect(router.evaluate(mail, "live", null).fallback).toEqual({
      outcome: "notify",
      ruleId: "synthetic-subset",
    });
  });

  it("evaluates Japanese predicates and explicit pinned owner adoption without IO", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("No routing network access"));
    try {
      const setup = await adopted();
      const router = await setup.router();
      const decision = router.evaluate(mail, "live", null);
      expect(decision).toMatchObject({
        status: "shadow",
        dispatchAllowed: false,
        candidates: [{ pluginId: manifest.pluginId, manifestVersion: "1.0.0" }],
        fallback: { outcome: "notify", ruleId: "synthetic-review" },
      });
      expect(decision.configurationSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(shadowClaimState(decision, [])).toEqual({
        state: "awaiting_claim",
        pluginId: manifest.pluginId,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("keeps the fingerprint of one configuration and changes it with the configuration", async () => {
    const first = await compileShadowRouter(baseConfig, []);
    const second = await compileShadowRouter(structuredClone(baseConfig), []);
    expect(first.configurationSha256).toBe(second.configurationSha256);
    const changed = await compileShadowRouter({ ...baseConfig, fallback: "ignore" }, []);
    expect(changed.configurationSha256).not.toBe(first.configurationSha256);
  });

  it("honors priority and binary ID ties independently of input ordering", async () => {
    const rules = [
      { id: "z-last", priority: 2, match: "true", outcome: "ignore" },
      { id: "b-second", priority: 1, match: "true", outcome: "unresolved" },
      { id: "a-first", priority: 1, match: "true", outcome: "notify" },
    ];
    const router = await compileShadowRouter({ ...baseConfig, rules }, []);
    expect(router.evaluate(mail, "live", null).fallback).toEqual({
      outcome: "notify",
      ruleId: "a-first",
    });
  });

  it("never treats a static match as a durable owner claim or ambiguous failure as fallback", async () => {
    const router = await (await adopted()).router();
    const decision = router.evaluate(mail, "live", null);
    for (const result of [
      "handled",
      "not_applicable",
      "retryable_error",
      "rejected",
      "uncertain",
    ] as const) {
      expect(shadowClaimState(decision, [{ pluginId: manifest.pluginId, result }]).state).toBe(
        {
          handled: "handled",
          not_applicable: "fallback",
          retryable_error: "held",
          rejected: "held",
          uncertain: "uncertain",
        }[result],
      );
    }
    expect(
      shadowClaimState(decision, [{ pluginId: "untrusted-owner", result: "handled" }]).state,
    ).toBe("held");
  });

  it("observes owner order and lets only not_applicable advance the exclusive lane", async () => {
    const first = await adopted();
    const secondJson = JSON.stringify({ ...manifest, pluginId: "second-owner", mode: "exclusive" });
    first.config.adoptions.push({
      ...first.config.adoptions[0]!,
      pluginId: "second-owner",
      ref: "second",
      priority: 2,
    });
    first.published.push({ json: secondJson });
    const router = await first.router();
    const decision = router.evaluate(mail, "live", null);
    expect(decision.candidates.map((candidate) => candidate.pluginId)).toEqual([
      manifest.pluginId,
      "second-owner",
    ]);
    expect(
      shadowClaimState(decision, [{ pluginId: manifest.pluginId, result: "not_applicable" }]),
    ).toEqual({ state: "awaiting_claim", pluginId: "second-owner" });
  });

  it("adopts an observer, which may ask for whatever an owner may (ADR 0031)", async () => {
    const router = await (await adopted({}, { mode: "observer" })).router();
    expect(router.adoptions[0]?.mode).toBe("observer");
    const decision = router.evaluate(mail, "live", null);
    expect(decision.candidates).toEqual([
      expect.objectContaining({ pluginId: manifest.pluginId, mode: "observer" }),
    ]);
    // It has no claim on the mail: the rules decide.
    expect(shadowClaimState(decision, []).state).not.toBe("awaiting_claim");
    const reads = { inputFields: ["subject", "channel"] };
    const all = await adopted(
      {},
      { mode: "observer", ...reads, offerInputFields: ["subject", "channel", "signIn"] },
    );
    expect((await all.router()).adoptions[0]?.offerInputFields).toContain("signIn");
    // As for an owner: a plugin that is given SMS is told which channel each is from.
    const untold = await adopted(
      {},
      { mode: "observer", ...reads, offerInputFields: ["subject", "signIn"] },
    );
    await expect(untold.router()).rejects.toThrow(RoutingConfigError);
  });

  it("takes the retries from the manifest, or the usual ones of its mode (#809)", async () => {
    const retryOf = async (changes: Record<string, unknown>) =>
      (await (await adopted({}, changes)).router()).adoptions[0]?.retry;
    expect(await retryOf({})).toBe("short");
    expect(await retryOf({ mode: "observer" })).toBe("long");
    expect(await retryOf({ retry: "none" })).toBe("none");
    expect(await retryOf({ mode: "observer", retry: "short" })).toBe("short");
    await expect(retryOf({ retry: "forever" })).rejects.toThrow(RoutingConfigError);
  });

  it("suppresses historical mail before exposing candidates or fallback rules", async () => {
    const router = await (await adopted()).router();
    const decision = router.evaluate(mail, "historical", null);
    expect(decision).toMatchObject({
      status: "historical_suppressed",
      dispatchAllowed: false,
      candidates: [],
      fallback: { outcome: "unresolved", ruleId: null },
    });
    expect(shadowClaimState(decision, []).state).toBe("suppressed");
  });

  it("treats message text as data and rejects injected configuration fields", async () => {
    const router = await (await adopted()).router();
    expect(
      router.evaluate({ ...mail, subject: 'true; fetch("https://evil.invalid")' }, "live", null)
        .candidates,
    ).toEqual([]);
    expect(
      router.evaluate({ ...mail, handlerRef: "attacker", source: "live" }, "live", null).status,
    ).toBe("invalid_metadata");
    expect(
      router.evaluate({ ...mail, subject: "あ".repeat(ROUTING_LIMITS.fieldBytes) }, "live", null)
        .status,
    ).toBe("invalid_metadata");
  });

  it.each([
    // An adoption names the owner only: pins and grants come from its manifest.
    { version: "2.0.0" },
    { manifestSha256: "0".repeat(64) },
    { origin: "https://plugin.example.invalid" },
    { inputFields: [] },
    { capabilities: ["send"] },
    { timeoutMs: 5000 },
    { handlerRef: "synthetic-binding" },
    { endpoint: "https://evil.invalid" },
    { ref: "Default" },
    { ref: "a".repeat(33) },
    { pluginId: "other-owner" },
  ])("rejects anything but a named owner with its manifest %#", async (overrides) => {
    await expect((await adopted(overrides)).router()).rejects.toBeInstanceOf(RoutingConfigError);
  });

  it("needs the adopted owner's manifest and fingerprints its exact bytes", async () => {
    const setup = await adopted();
    const before = await setup.router();
    await expect(compileShadowRouter(setup.config, [])).rejects.toThrow(
      "Invalid routing configuration",
    );
    setup.published[0]!.json += " ";
    expect((await setup.router()).configurationSha256).not.toBe(before.configurationSha256);
  });

  it("reads an owner from its pinned manifest alone (ADR 0015)", async () => {
    const json = JSON.stringify({
      ...manifest,
      inputFields: ["subject", "channel"],
      offerInputFields: ["subject", "channel", "signIn"],
      match: 'subject.contains("確認")',
    });
    const named = { pluginId: manifest.pluginId, ref: "owner", priority: 1, enabled: true };
    const config = { ...baseConfig, adoptions: [named] };
    // The binding authenticates a named owner, so its manifest carries no origin.
    const router = await compileShadowRouter(config, [{ json }]);
    expect(router.adoptions).toEqual([
      {
        pluginId: manifest.pluginId,
        enabled: true,
        priority: 1,
        retry: "short",
        ref: "owner",
        mode: "exclusive",
        version: "1.0.0",
        manifestSha256: await hash(json),
        inputFields: ["subject", "channel"],
        offerInputFields: ["subject", "channel", "signIn"],
      },
    ]);
    expect(router.evaluate(mail, "live", null).candidates).toEqual([
      {
        pluginId: manifest.pluginId,
        manifestVersion: "1.0.0",
        mode: "exclusive",
      },
    ]);
    // New manifest bytes change the fingerprint, though the configuration did not.
    const next = JSON.stringify({ ...JSON.parse(json), version: "1.0.1" });
    const updated = await compileShadowRouter(config, [{ json: next }]);
    expect(updated.configurationSha256).not.toBe(router.configurationSha256);
    expect(updated.adoptions[0]?.version).toBe("1.0.1");
    // Without its manifest a named owner fails closed, even while it is disabled.
    await expect(compileShadowRouter(config, [])).rejects.toThrow(RoutingConfigError);
    await expect(
      compileShadowRouter({ ...baseConfig, adoptions: [{ ...named, enabled: false }] }, []),
    ).rejects.toThrow(RoutingConfigError);
    const disabled = await compileShadowRouter(
      { ...baseConfig, adoptions: [{ ...named, enabled: false }] },
      [{ json }],
    );
    expect(disabled.evaluate(mail, "live", null).candidates).toEqual([]);
    expect(disabled.adoptions[0]?.enabled).toBe(false);
    // The manifest still cannot read a field the rule language lacks, nor read
    // `channel` without being offered it.
    for (const owner of [
      { ...manifest, match: 'from.contains("invalid")' },
      { ...manifest, inputFields: ["subject", "channel"], offerInputFields: ["subject"] },
    ])
      // oxlint-disable-next-line no-await-in-loop -- Each case compiles on its own.
      await expect(compileShadowRouter(config, [{ json: JSON.stringify(owner) }])).rejects.toThrow(
        RoutingConfigError,
      );
    // A reference names a binding: no other spelling, and no extra adoption keys.
    for (const adoption of [
      { ...named, ref: "Default" },
      { ...named, ref: "a".repeat(33) },
      { ...named, version: "1.0.0" },
      { ...named, inputFields: ["subject"] },
    ])
      // oxlint-disable-next-line no-await-in-loop -- Each case compiles on its own.
      await expect(
        compileShadowRouter({ ...baseConfig, adoptions: [adoption] }, [{ json }]),
      ).rejects.toThrow(RoutingConfigError);
  });

  it("revocation keeps the pinned manifest but never evaluates the owner", async () => {
    const router = await (await adopted({ enabled: false })).router();
    expect(router.evaluate(mail, "live", null).candidates).toEqual([]);
    expect(router.adoptions[0]?.enabled).toBe(false);
  });

  it.each([
    'subject.matches("(a+)+$")',
    "[1,2].exists(x, true)",
    'subject + "x" == "x"',
    'subject.constructor == "x"',
    "has(subject)",
    "true ? true : false",
    "subject",
    'hasAttachments.contains("x")',
    "subject == true",
    'unknown == "x"',
    "true /* comment */",
    'subject.contains("確認"',
    "!".repeat(100) + "true",
    "(".repeat(1000) + "true" + ")".repeat(1000),
    '"a"'.repeat(1000),
    Array.from({ length: 130 }, () => "true").join(" && "),
    // CEL reads `"""` as a triple-quoted string, while the token preflight reads an
    // empty string and then a new literal. Neither form may pass.
    'subject == """x"""',
    '"""a" """ == subject || !!hasAttachments || subject == """ " """',
    // JSON reads `\/` as `/`, but the CEL parser keeps both characters, so the rule
    // would silently compare a different string.
    'subject.contains("a\\/b")',
    // JSON pairs surrogate escapes into one character; the CEL parser rejects them.
    'subject.contains("\\ud83d\\ude00")',
    'subject.contains("\\uDFFF")',
  ])("rejects unsupported or resource-intensive CEL before evaluation %#", async (match) => {
    await expect(
      compileShadowRouter(
        {
          ...baseConfig,
          rules: [{ id: "invalid", priority: 1, match, outcome: "notify" }],
        },
        [],
      ),
    ).rejects.toThrow("Invalid routing configuration");
  });

  it("rejects references to a field not granted by an owner manifest", async () => {
    await expect(
      (await adopted({}, { match: 'from.contains("invalid")' })).router(),
    ).rejects.toThrow();
  });

  it("bounds malformed config and aggregate work", async () => {
    await expect(compileShadowRouter({}, [])).rejects.toThrow();
    const rules = Array.from({ length: ROUTING_LIMITS.rules + 1 }, (_, index) => ({
      id: `rule-${index}`,
      priority: 1,
      match: "true",
      outcome: "notify",
    }));
    await expect(compileShadowRouter({ ...baseConfig, rules }, [])).rejects.toThrow();
    const duplicate = { ...baseConfig, rules: [baseConfig.rules[0], baseConfig.rules[0]] };
    await expect(compileShadowRouter(duplicate, [])).rejects.toThrow();
  });

  it("repeated worst-sized allowed strings remain deterministic under the fixed operation budget", async () => {
    const rules = Array.from({ length: ROUTING_LIMITS.rules }, (_, index) => ({
      id: `rule-${index}`,
      priority: index,
      match: 'subject.contains("見つからない")',
      outcome: "notify",
    }));
    const router = await compileShadowRouter({ ...baseConfig, rules }, []);
    const largeMail = { ...mail, subject: "a".repeat(ROUTING_LIMITS.fieldBytes) };
    for (let index = 0; index < 100; index++) {
      expect(router.evaluate(largeMail, "live", null)).toMatchObject({
        status: "shadow",
        dispatchAllowed: false,
        fallback: { outcome: "unresolved", ruleId: null },
      });
    }
  });
});
