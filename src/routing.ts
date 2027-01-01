import { CelScalar, celEnv, celMethod, parse, plan } from "@bufbuild/cel";
import * as v from "valibot";
import { ROUTING_RPC_OWNER_REF } from "./routing-rpc-owners.ts";

export const ROUTING_VERSION = "shadow-cel-v1";
export const ROUTING_LIMITS = {
  configBytes: 128 * 1024,
  manifestBytes: 8 * 1024,
  expressionBytes: 2048,
  expressionDepth: 16,
  expressionNodes: 128,
  plugins: 16,
  rules: 128,
  fieldBytes: 4096,
} as const;

const fieldSchema = v.picklist(["subject", "from", "to", "hasAttachments", "channel"]);
type Field = v.InferOutput<typeof fieldSchema>;
/**
 * What an ordinary rule may read (ADR 0017 item 9): the owner fields, and `authDomain`,
 * the From domain when Cloudflare's verdict at receipt authenticates it (the value owners
 * get as `authenticatedDomain`), else empty. A rule is evaluated for an SMS only when it
 * names `channel`, so a mail rule never decides an SMS by accident. `recipient`, the
 * address the mail was delivered to, and `dmarc`, Cloudflare's DMARC result word, are the
 * spam signals of ADR 0021 decision 2 (empty when unknown). `receivedAt` is when fumi
 * received the mail or SMS, read only as a time of day in a named zone:
 * `receivedAt.timeIn("Asia/Tokyo") >= "01:54"`.
 */
const RULE_FIELDS = [
  "subject",
  "from",
  "to",
  "hasAttachments",
  "channel",
  "authDomain",
  "recipient",
  "dmarc",
  "receivedAt",
] as const;
/**
 * What a push-only rule (no outcome, `push: true`) may read besides: `hasCode`, an
 * unexpired verification code the mail list shows, and `hasSignInLink`, the sign-in link
 * the mail list shows (ADR 0017 item 15, as amended). Only the push step knows them, after the
 * code and sign-in link steps; routing reads them as `false`, which is why a rule that
 * decides an outcome may not name them.
 */
const PUSH_RULE_FIELDS = [...RULE_FIELDS, "hasCode", "hasSignInLink"] as const;
type RuleField = (typeof PUSH_RULE_FIELDS)[number];
const idSchema = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
const versionSchema = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/));
const fieldsSchema = v.pipe(v.array(fieldSchema), v.maxLength(5));
const offerFieldSchema = v.picklist([
  "subject",
  "from",
  "to",
  "hasAttachments",
  "channel",
  "envelope",
  "text",
  "signIn",
  "authenticatedDomain",
]);
type OfferField = v.InferOutput<typeof offerFieldSchema>;
const offerFieldsSchema = v.pipe(
  v.array(
    v.picklist([
      "subject",
      "from",
      "to",
      "hasAttachments",
      "channel",
      "envelope",
      "text",
      "signIn",
      "authenticatedDomain",
    ]),
  ),
  v.maxLength(9),
);
const prioritySchema = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1000));
const matchSchema = v.pipe(v.string(), v.maxLength(ROUTING_LIMITS.expressionBytes));
/** The receive time a rule's or sender note's expiry is judged by (fumi#500):
 * `received_at` in milliseconds, null when unknown or unreadable. */
export function routingReceivedAt(receivedAt: string | null): number | null {
  if (receivedAt === null) return null;
  const time = Date.parse(receivedAt);
  return Number.isFinite(time) ? time : null;
}

/** A UTC instant in `toISOString` form, such as `2027-02-01T00:00:00.000Z`. */
export const routingInstantSchema = v.pipe(
  v.string(),
  v.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  v.check((value) => {
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value;
  }),
);
/**
 * A rule's outcome (ADR 0017 item 7): `notify` wakes the bot, `leave` lets the sweep
 * read it, `ignore` closes it, `unresolved` hands it to the classifier. `review` is the
 * name `notify` had before ADR 0017 and is still read as it, so the stored rules and
 * their digest stay as they are; a decision never says `review`.
 */
const outcomeSchema = v.picklist(["notify", "leave", "ignore", "unresolved", "review"]);
/** The outcome of mail no rule or owner decides. */
export const routingFallbackSchema = outcomeSchema;
/** An outcome a rule tool writes: the ADR 0017 names only. */
export const routingOutcomeInputSchema = v.picklist(["notify", "leave", "ignore", "unresolved"]);
type StoredOutcome = v.InferOutput<typeof outcomeSchema>;
type Outcome = Exclude<StoredOutcome, "review">;
/** A stored outcome by its ADR 0017 name. */
export const outcomeName = (outcome: StoredOutcome): Outcome =>
  outcome === "review" ? "notify" : outcome;
const manifestSchema = v.strictObject({
  schemaVersion: v.literal(1),
  pluginId: idSchema,
  version: versionSchema,
  protocol: v.literal("fumi-offer-v1"),
  mode: v.picklist(["exclusive", "observer"]),
  inputFields: fieldsSchema,
  offerInputFields: v.optional(offerFieldsSchema),
  capabilities: v.tuple([v.literal("offer")]),
  match: matchSchema,
});
/** An owner or observer named once (ADR 0015): its binding reference, the `pluginId` that names its
 * lane, and fumi's own order and switch. Everything else comes from its pinned manifest. */
const ownerAdoptionSchema = v.strictObject({
  pluginId: idSchema,
  ref: v.pipe(v.string(), v.regex(ROUTING_RPC_OWNER_REF)),
  priority: prioritySchema,
  enabled: v.boolean(),
});
/** An adoption as the router uses it: the owner's entry and what its pinned manifest
 * says. */
export interface RoutingAdoption {
  pluginId: string;
  enabled: boolean;
  priority: number;
  /** The deploy-time binding that serves it. */
  ref: string;
  /** `exclusive`: offered the mail before the rules, and may end its routing. `observer`:
   * given a copy, and decides nothing (ADR 0031). */
  mode: "exclusive" | "observer";
  version: string;
  manifestSha256: string;
  inputFields: Field[];
  offerInputFields: OfferField[];
}
/** The category of an owner failure notification (ADR 0014). Only fumi sets it: no rule
 * or classifier may, so a receiver can tell an owner failure from ordinary mail. */
export const OWNER_FAILED_CATEGORY = "owner_failed";
/** A notification category that a rule or the classifier may set. */
export const routingCategorySchema = v.pipe(
  v.string(),
  // A pattern, not a check, so that the MCP tool schemas can carry it.
  v.regex(/^(?!owner_failed$)[a-z][a-z0-9_-]{0,63}$/),
);
/**
 * A rule's name as a person reads it, such as "Payment failed or overdue" (the owner,
 * 2026-12-11 16:15 UTC): up to 80 UTF-16 code units, no control, direction or
 * invisible characters, no space at either end. Shown only, to `mail:read` too; no
 * decision reads it.
 */
export const routingLabelSchema = v.pipe(
  v.string(),
  // A pattern, not a check, so that the MCP tool schemas can carry it. It refuses
  // control, direction and invisible characters, and counts UTF-16 code units.
  v.regex(
    // oxlint-disable-next-line no-control-regex
    /^[^\s\x00-\x1f\x7f-\x9f\u061c\u202a-\u202e\u2066-\u2069\u00ad\u200b-\u200f\u2060-\u2064\ufeff\ufff9-\ufffb\u3164](?:[^\x00-\x1f\x7f-\x9f\u061c\u202a-\u202e\u2066-\u2069\u00ad\u200b-\u200f\u2060-\u2064\ufeff\ufff9-\ufffb\u3164\u2028\u2029]{0,78}[^\s\x00-\x1f\x7f-\x9f\u061c\u202a-\u202e\u2066-\u2069\u00ad\u200b-\u200f\u2060-\u2064\ufeff\ufff9-\ufffb\u3164])?$/,
  ),
);
/** One ordinary rule, as the configuration validator reads it. */
export const routingRuleSchema = v.strictObject({
  id: idSchema,
  priority: prioritySchema,
  match: matchSchema,
  /** Left out by a push-only rule: it decides no outcome, so the next rule does
   * (ADR 0017 item 15, as amended). */
  outcome: v.optional(outcomeSchema),
  category: v.optional(routingCategorySchema),
  urgent: v.optional(v.boolean()),
  label: v.optional(routingLabelSchema),
  /** Web Push to the owner's devices for new mail this rule decides, with any outcome
   * (ADR 0017 item 16, src/mail-push.ts). */
  push: v.optional(v.boolean()),
  /** Marks the mail this `ignore` rule decides as spam (ADR 0021 decisions 2 and 4); only
   * an `ignore` rule may set it. */
  spam: v.optional(v.boolean()),
  /** The rule decides only mail received before this instant (fumi#500): mail received
   * at or after it, or whose receive time is unknown, is routed as if the rule were not
   * there. It stays in the set, expired, until it is retired. */
  expiresAt: v.optional(routingInstantSchema),
});
const configSchema = v.strictObject({
  schemaVersion: v.literal(1),
  adoptions: v.pipe(v.array(ownerAdoptionSchema), v.maxLength(ROUTING_LIMITS.plugins)),
  rules: v.pipe(v.array(routingRuleSchema), v.maxLength(ROUTING_LIMITS.rules)),
  fallback: outcomeSchema,
});
const metadataSchema = v.strictObject({
  subject: v.string(),
  from: v.string(),
  to: v.string(),
  hasAttachments: v.boolean(),
  /** `"sms"` for an SMS (ADR 0014); mail may leave it out. */
  channel: v.optional(v.picklist(["mail", "sms"]), "mail"),
  /** The authenticated From domain for rules (ADR 0017 item 9); empty when none. */
  authDomain: v.optional(v.string(), ""),
  /** The delivered-to address, lowercase, and Cloudflare's DMARC result word (ADR 0021
   * decision 1); empty when unknown. */
  recipient: v.optional(v.string(), ""),
  dmarc: v.optional(v.string(), ""),
  /** For push-only rules: only the push step supplies them. */
  hasCode: v.optional(v.boolean(), false),
  hasSignInLink: v.optional(v.boolean(), false),
});
export type RoutingMetadata = v.InferInput<typeof metadataSchema>;
type ParsedMetadata = v.InferOutput<typeof metadataSchema>;
type Expr = ReturnType<typeof parse>["expr"];
/** `instant` is `receivedAt` itself and `time` what `timeIn` reads from it; neither mixes
 * with other values, so a time is compared with an `HH:MM` literal only. */
type ValueType = "string" | "bool" | "instant" | "time";
const encoder = new TextEncoder();
const fieldTypes: Record<RuleField, ValueType> = {
  subject: "string",
  from: "string",
  to: "string",
  hasAttachments: "bool",
  channel: "string",
  authDomain: "string",
  recipient: "string",
  dmarc: "string",
  receivedAt: "instant",
  hasCode: "bool",
  hasSignInLink: "bool",
};

export class RoutingConfigError extends Error {
  constructor() {
    // Neither expressions nor private configuration are included in diagnostics.
    super("Invalid routing configuration");
  }
}

function boundedJson(json: string, maxBytes: number): unknown {
  if (json.length > maxBytes || encoder.encode(json).byteLength > maxBytes)
    throw new RoutingConfigError();
  return JSON.parse(json) as unknown;
}

async function digest(bytes: string): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(bytes))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

function unique(values: string[]) {
  if (new Set(values).size !== values.length) throw new RoutingConfigError();
}

function order(a: { priority: number; id: string }, b: { priority: number; id: string }) {
  return a.priority - b.priority || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
}

// A deliberately restricted CEL token alphabet bounds parser recursion before parsing.
// Strings are double quoted literals whose escapes mean the same in JSON and CEL
// (\" \\ \b \f \n \r \t \uXXXX); JSON's \/ is not a CEL escape. The CEL parser then
// rejects surrogate escapes (\uD800-\uDFFF), which JSON would pair. Comments,
// collections, selectors, macros, numbers and regular expressions are excluded.
function preflight(expression: string) {
  if (
    expression.length > ROUTING_LIMITS.expressionBytes ||
    encoder.encode(expression).byteLength > ROUTING_LIMITS.expressionBytes
  )
    throw new RoutingConfigError();
  let offset = 0;
  let depth = 0;
  let count = 0;
  const token =
    /\s+|"(?:[^"\\\p{Cc}]|\\["\\bfnrt]|\\u[a-fA-F0-9]{4})*"|[a-zA-Z][a-zA-Z0-9]*|&&|\|\||==|!=|<=|>=|[<>!().,]/uy;
  while (offset < expression.length) {
    token.lastIndex = offset;
    const match = token.exec(expression);
    if (!match) throw new RoutingConfigError();
    const value = match[0];
    offset = token.lastIndex;
    if (/^\s+$/.test(value)) continue;
    if (
      /^[a-zA-Z]/.test(value) &&
      ![
        "subject",
        "from",
        "to",
        "hasAttachments",
        "channel",
        "authDomain",
        "recipient",
        "dmarc",
        "receivedAt",
        "hasCode",
        "hasSignInLink",
        "true",
        "false",
        "contains",
        "startsWith",
        "endsWith",
        "timeIn",
      ].includes(value)
    )
      throw new RoutingConfigError();
    count++;
    if (count > ROUTING_LIMITS.expressionNodes * 3) throw new RoutingConfigError();
    if (value === "(") depth++;
    if (value === ")") depth--;
    if (depth < 0 || depth > ROUTING_LIMITS.expressionDepth) throw new RoutingConfigError();
    // Long unary chains recurse independently of parentheses in CEL parsers.
    if (value === "!" && /^\s*!/.test(expression.slice(offset))) throw new RoutingConfigError();
    // CEL reads `"""` as a triple-quoted string, but this scan reads `""` and then a
    // new literal. Rejecting a quote directly after a literal keeps both readings equal,
    // so text the parser treats as code cannot pass here as string content.
    if (value.startsWith('"') && expression[offset] === '"') throw new RoutingConfigError();
  }
  if (depth !== 0) throw new RoutingConfigError();
}

/** What a predicate reads: the metadata, and the receive time the caller vouches for. */
type PredicateInput = ParsedMetadata & { receivedAt: bigint };
const TIME_OF_DAY = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
/** `UTC` or an `Area/City` name. `Intl` also takes abbreviations and offsets, which
 * mislead: `BST` is Bangladesh there, and `Etc/GMT+9` is nine hours behind UTC. */
const TIME_ZONE = /^(?:UTC|[A-Za-z]+(?:\/[A-Za-z_-]+)+)$/;
const TIME_COMPARISONS = ["_==_", "_!=_", "_<_", "_<=_", "_>_", "_>=_"];

/** The string a literal node holds, or null for any other node. */
function stringLiteral(expr: Expr | undefined): string | null {
  const node = expr?.exprKind;
  return node?.case === "constExpr" && node.value.constantKind.case === "stringValue"
    ? node.value.constantKind.value
    : null;
}

function compilePredicate(
  expression: string,
  allowed: readonly RuleField[],
  /** Collects the fields the expression names. */
  used?: Set<RuleField>,
) {
  preflight(expression);
  const ast = parse(expression);
  let count = 0;
  /** A clock for each zone the expression names, made once; an unknown zone throws here. */
  const clocks = new Map<string, Intl.DateTimeFormat>();
  function check(expr: Expr, depth: number): ValueType {
    count++;
    if (count > ROUTING_LIMITS.expressionNodes || depth > ROUTING_LIMITS.expressionDepth)
      throw new RoutingConfigError();
    const node = expr.exprKind;
    if (node.case === "constExpr") {
      if (node.value.constantKind.case === "boolValue") return "bool";
      if (node.value.constantKind.case === "stringValue") return "string";
    }
    if (node.case === "identExpr") {
      const name = node.value.name;
      if (!allowed.some((field) => field === name)) throw new RoutingConfigError();
      used?.add(name as RuleField);
      return fieldTypes[name as RuleField];
    }
    if (node.case === "callExpr") {
      const call = node.value;
      const args = call.args;
      if (!call.target && (call.function === "_&&_" || call.function === "_||_")) {
        if (args.length < 2 || args.some((arg) => check(arg, depth + 1) !== "bool"))
          throw new RoutingConfigError();
        return "bool";
      }
      if (
        !call.target &&
        call.function === "!_" &&
        args.length === 1 &&
        args[0] &&
        check(args[0], depth + 1) === "bool"
      )
        return "bool";
      if (!call.target && TIME_COMPARISONS.includes(call.function) && args.length === 2) {
        const [left, right] = args.map((arg) => check(arg, depth + 1));
        // `HH:MM` in both: the order of the strings is the order of the day.
        if (left === "time" || right === "time") {
          const literal = stringLiteral(left === "time" ? args[1] : args[0]);
          if (literal !== null && TIME_OF_DAY.test(literal)) return "bool";
        } else if (
          (call.function === "_==_" || call.function === "_!=_") &&
          left === right &&
          left !== "instant"
        )
          return "bool";
      }
      if (
        call.target &&
        call.function === "timeIn" &&
        args.length === 1 &&
        args[0] &&
        check(call.target, depth + 1) === "instant" &&
        check(args[0], depth + 1) === "string"
      ) {
        const zone = stringLiteral(args[0]);
        if (zone === null || !TIME_ZONE.test(zone)) throw new RoutingConfigError();
        if (!clocks.has(zone))
          clocks.set(
            zone,
            new Intl.DateTimeFormat("en-GB", {
              timeZone: zone,
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
            }),
          );
        return "time";
      }
      if (
        call.target &&
        ["contains", "startsWith", "endsWith"].includes(call.function) &&
        args.length === 1 &&
        args[0] &&
        check(call.target, depth + 1) === "string" &&
        check(args[0], depth + 1) === "string"
      )
        return "bool";
    }
    throw new RoutingConfigError();
  }
  if (check(ast.expr, 0) !== "bool") throw new RoutingConfigError();
  const evaluate = plan(
    celEnv({
      variables: {
        subject: CelScalar.STRING,
        from: CelScalar.STRING,
        to: CelScalar.STRING,
        hasAttachments: CelScalar.BOOL,
        channel: CelScalar.STRING,
        authDomain: CelScalar.STRING,
        recipient: CelScalar.STRING,
        dmarc: CelScalar.STRING,
        receivedAt: CelScalar.INT,
        hasCode: CelScalar.BOOL,
        hasSignInLink: CelScalar.BOOL,
      },
      funcs: [
        celMethod(
          "timeIn",
          CelScalar.INT,
          [CelScalar.STRING],
          CelScalar.STRING,
          function timeIn(this: bigint, zone: string) {
            return clocks.get(zone)!.format(Number(this));
          },
        ),
      ],
    }),
    ast,
  );
  return (mail: PredicateInput) => {
    // Build a separate activation: withheld fields and any prototype properties
    // are never exposed to the interpreter, even when the caller has more data.
    const activation = Object.fromEntries(allowed.map((field) => [field, mail[field]]));
    const result = evaluate(activation as PredicateInput);
    if (typeof result !== "boolean") throw new RoutingConfigError();
    return result;
  };
}

export interface PublishedManifest {
  /** The manifest bytes exactly as the owner's binding returned them. The binding, not
   * the bytes, authenticates the owner (ADR 0015). */
  json: string;
}

export interface ShadowCandidate {
  pluginId: string;
  manifestVersion: string;
  manifestSha256: string;
  mode: "exclusive" | "observer";
}

export interface ShadowDecision {
  version: typeof ROUTING_VERSION;
  configurationSha256: string;
  dispatchAllowed: false;
  status: "shadow" | "historical_suppressed" | "invalid_metadata" | "evaluation_error";
  candidates: ShadowCandidate[];
  /** A push-only rule matched, whatever decided the outcome: what still pushes when an
   * owner failed and routing notifies that instead of applying the rule. */
  pushOnlyMatched?: true;
  fallback: {
    outcome: Outcome;
    ruleId: string | null;
    category?: string;
    urgent?: boolean;
    /** The deciding rule or a push-only rule asks for a Web Push (ADR 0017 item 16):
     * present only when true. */
    push?: boolean;
    /** The deciding rule marks the mail as spam (ADR 0021 decision 4): present only
     * when true. */
    spam?: true;
  };
}

export interface ShadowRouter {
  configurationSha256: string;
  /** The adoptions in configuration order, as the router reads them. */
  adoptions: readonly RoutingAdoption[];
  /** Whether any rule names `authDomain` or `dmarc`, so a reader must read the
   * original's signals (`routingSignals`) and supply them. */
  readsSignals: boolean;
  /** `receivedAt` is when fumi received the mail or SMS (milliseconds), null when
   * unknown: a rule with `expiresAt` applies only to mail received before it, and one
   * that names `receivedAt` only when it is known. */
  evaluate(
    metadata: unknown,
    provenance: "live" | "historical",
    receivedAt: number | null,
  ): ShadowDecision;
}

/** Compile trusted administrator configuration; invalid adoption fails closed. */
export async function compileShadowRouter(
  configJson: string,
  published: PublishedManifest[],
): Promise<ShadowRouter> {
  try {
    const config = v.parse(configSchema, boundedJson(configJson, ROUTING_LIMITS.configBytes));
    if (published.length > ROUTING_LIMITS.plugins) throw new RoutingConfigError();
    unique(config.adoptions.map((adoption) => adoption.pluginId));
    // One binding serves one owner, so a reference never stands for two lanes.
    unique(config.adoptions.map((adoption) => adoption.ref));
    unique(config.rules.map((rule) => rule.id));
    const bundles = new Map<
      string,
      {
        manifest: v.InferOutput<typeof manifestSchema>;
        json: string;
        sha256: string;
      }
    >();
    for (const bundle of published) {
      const manifest = v.parse(
        manifestSchema,
        boundedJson(bundle.json, ROUTING_LIMITS.manifestBytes),
      );
      if (bundles.has(manifest.pluginId)) throw new RoutingConfigError();
      bundles.set(manifest.pluginId, {
        manifest,
        json: bundle.json,
        sha256: "",
      });
    }
    await Promise.all(
      Array.from(bundles.values(), async (bundle) => {
        bundle.sha256 = await digest(bundle.json);
      }),
    );
    const plugins: {
      id: string;
      priority: number;
      candidate: ShadowCandidate;
      /** Only a manifest that reads `channel` is evaluated for an SMS (ADR 0014). */
      channel: boolean;
      matches: (mail: PredicateInput) => boolean;
    }[] = [];
    const adoptions: RoutingAdoption[] = [];
    for (const adoption of config.adoptions) {
      // An owner has nothing but its manifest, so it needs it even while disabled.
      const bundle = bundles.get(adoption.pluginId);
      if (!bundle) throw new RoutingConfigError();
      const manifest = bundle.manifest;
      unique(manifest.inputFields);
      const requestedOffer = manifest.offerInputFields ?? manifest.inputFields;
      unique(requestedOffer);
      // An owner evaluated for SMS must be told which channel each offer comes from: an
      // SMS envelope is the phone's report, not an SMTP receipt (ADR 0014).
      if (manifest.inputFields.includes("channel") && !requestedOffer.includes("channel"))
        throw new RoutingConfigError();
      // An observer is given copies of mail only, never of an SMS, and codes and sign-in
      // links stay with the exclusive owners (ADR 0031).
      if (
        manifest.mode === "observer" &&
        (manifest.inputFields.includes("channel") || requestedOffer.includes("signIn"))
      )
        throw new RoutingConfigError();
      adoptions.push({
        pluginId: adoption.pluginId,
        enabled: adoption.enabled,
        priority: adoption.priority,
        ref: adoption.ref,
        mode: manifest.mode,
        version: manifest.version,
        manifestSha256: bundle.sha256,
        inputFields: manifest.inputFields,
        offerInputFields: requestedOffer,
      });
      if (!adoption.enabled) continue;
      plugins.push({
        id: adoption.pluginId,
        priority: adoption.priority,
        candidate: {
          pluginId: adoption.pluginId,
          manifestVersion: manifest.version,
          manifestSha256: bundle.sha256,
          mode: manifest.mode,
        },
        channel: manifest.inputFields.includes("channel"),
        matches: compilePredicate(manifest.match, manifest.inputFields),
      });
    }
    plugins.sort(order);
    if (
      config.rules.some((rule) =>
        rule.outcome === undefined
          ? // A push-only rule only pushes: nothing else to say.
            rule.push !== true ||
            rule.category !== undefined ||
            rule.urgent !== undefined ||
            rule.spam !== undefined
          : (outcomeName(rule.outcome) !== "notify" &&
              (rule.category !== undefined || rule.urgent !== undefined)) ||
            // Spam is ignored mail (ADR 0021 decision 2).
            (rule.spam === true && outcomeName(rule.outcome) !== "ignore"),
      )
    )
      throw new RoutingConfigError();
    const ruleFields = new Set<RuleField>();
    const compiled = config.rules
      .map((rule) => {
        const used = new Set<RuleField>();
        const matches = compilePredicate(
          rule.match,
          rule.outcome === undefined ? PUSH_RULE_FIELDS : RULE_FIELDS,
          used,
        );
        for (const field of used) ruleFields.add(field);
        const expires = rule.expiresAt === undefined ? null : Date.parse(rule.expiresAt);
        return {
          ...rule,
          sms: used.has("channel"),
          matches,
          // Expiry is decided from the mail's own receive time, so a decision never
          // depends on when it is made or on a cleanup having run (fumi#500). A rule that
          // reads the receive time does not apply when it is unknown, whatever it says.
          activeFor: (receivedAt: number | null) =>
            receivedAt === null
              ? expires === null && !used.has("receivedAt")
              : expires === null || receivedAt < expires,
        };
      })
      .sort(order);
    const rules = compiled.flatMap((rule) =>
      rule.outcome === undefined ? [] : [{ ...rule, outcome: rule.outcome }],
    );
    // Push only, and only for mail: the phone shows an SMS already.
    const pushRules = compiled.filter((rule) => rule.outcome === undefined);
    // Include the evaluator version and deterministic parsed configuration. The
    // pinned manifest digests include owner rule bytes; whitespace in config is immaterial.
    // The configuration names owners only, so their manifests' digests are added.
    const manifests = adoptions.map((adoption) => [adoption.pluginId, adoption.manifestSha256]);
    // The digest names these exact rules, labels too: the rule tools' conflict check and
    // revision records rest on it changing with every edit.
    const configurationSha256 = await digest(
      JSON.stringify(
        manifests.length
          ? { version: ROUTING_VERSION, config, manifests }
          : { version: ROUTING_VERSION, config },
      ),
    );
    return Object.freeze({
      configurationSha256,
      adoptions: Object.freeze(adoptions.map((adoption) => Object.freeze(adoption))),
      readsSignals: ruleFields.has("authDomain") || ruleFields.has("dmarc"),
      evaluate(
        metadata: unknown,
        provenance: "live" | "historical",
        receivedAt: number | null,
      ): ShadowDecision {
        const decision: ShadowDecision = {
          version: ROUTING_VERSION,
          configurationSha256,
          dispatchAllowed: false,
          status: "shadow",
          candidates: [],
          fallback: { outcome: outcomeName(config.fallback), ruleId: null },
        };
        if (provenance === "historical") return { ...decision, status: "historical_suppressed" };
        if (provenance !== "live") return { ...decision, status: "invalid_metadata" };
        const parsed = v.safeParse(metadataSchema, metadata);
        if (
          !parsed.success ||
          [
            parsed.output.subject,
            parsed.output.from,
            parsed.output.to,
            parsed.output.authDomain,
            parsed.output.recipient,
            parsed.output.dmarc,
          ].some(
            (value) =>
              value.length > ROUTING_LIMITS.fieldBytes ||
              encoder.encode(value).byteLength > ROUTING_LIMITS.fieldBytes,
          )
        )
          return { ...decision, status: "invalid_metadata" };
        try {
          // 0 stands for an unknown time and is never read: activeFor leaves such a rule out.
          const input: PredicateInput = { ...parsed.output, receivedAt: BigInt(receivedAt ?? 0) };
          decision.candidates = plugins
            .filter((plugin) => {
              if (parsed.output.channel !== "mail" && !plugin.channel) return false;
              if (plugin.candidate.mode === "exclusive") return plugin.matches(input);
              // An observer's error is no match: it never holds the decision.
              try {
                return plugin.matches(input);
              } catch {
                return false;
              }
            })
            .map((plugin) => ({ ...plugin.candidate }));
          const rule = rules.find(
            (item) =>
              (parsed.output.channel === "mail" || item.sms) &&
              item.activeFor(receivedAt) &&
              item.matches(input),
          );
          if (rule)
            decision.fallback = {
              outcome: outcomeName(rule.outcome),
              ruleId: rule.id,
              ...(rule.category !== undefined ? { category: rule.category } : {}),
              ...(rule.urgent !== undefined ? { urgent: rule.urgent } : {}),
              ...(rule.spam === true ? { spam: true as const } : {}),
            };
          // A push-only rule pushes whatever decided the outcome, except `ignore` without
          // `push`, a rule's or the fallback's: noise is not woken (ADR 0017 item 17).
          // Its own error is no match: it never holds the decision.
          const pushOnly =
            parsed.output.channel === "mail" &&
            pushRules.some((item) => {
              try {
                return item.activeFor(receivedAt) && item.matches(input);
              } catch {
                return false;
              }
            });
          if (pushOnly) decision.pushOnlyMatched = true;
          if (
            rule?.push === true ||
            (pushOnly && !suppressesPushOnlyRules(rule ?? decision.fallback))
          )
            decision.fallback.push = true;
          return decision;
        } catch {
          return { ...decision, status: "evaluation_error", candidates: [] };
        }
      },
    });
  } catch {
    throw new RoutingConfigError();
  }
}

export type RoutingConfig = v.InferOutput<typeof configSchema>;
export type RoutingRule = RoutingConfig["rules"][number];

/** What the deciding rule (or fallback) does to matching push-only rules for mail. */
export function suppressesPushOnlyRules(rule: Pick<RoutingRule, "outcome" | "push">) {
  return rule.outcome === "ignore" && rule.push !== true;
}

/** Parse administrator configuration for authorized reads. Rules are returned in
 * evaluation order. The caller compiles it first; this does not replace validation. */
export function readRoutingConfig(configJson: string): RoutingConfig {
  try {
    const config = v.parse(configSchema, boundedJson(configJson, ROUTING_LIMITS.configBytes));
    return { ...config, rules: [...config.rules].sort(order) };
  } catch {
    throw new RoutingConfigError();
  }
}

/** Whether one ordinary rule expression is inside the supported CEL subset and its
 * bounds, checked by the same compiler as the whole configuration. A push-only rule may
 * also read `hasCode` and `hasSignInLink`. */
export function isValidRoutingRuleMatch(expression: string, pushOnly = false): boolean {
  try {
    compilePredicate(expression, pushOnly ? PUSH_RULE_FIELDS : RULE_FIELDS);
    return true;
  } catch {
    return false;
  }
}

/** Validate an owner publication without granting adoption or invoking its handler. */
export function validateRoutingManifest(json: string) {
  try {
    const manifest = v.parse(manifestSchema, boundedJson(json, ROUTING_LIMITS.manifestBytes));
    unique(manifest.inputFields);
    unique(manifest.offerInputFields ?? manifest.inputFields);
    compilePredicate(manifest.match, manifest.inputFields);
    return manifest;
  } catch {
    throw new RoutingConfigError();
  }
}

/** Describe exclusive claim precedence without invoking a handler or dispatching. */
export function shadowClaimState(
  decision: ShadowDecision,
  results: readonly {
    pluginId: string;
    result: "handled" | "not_applicable" | "retryable_error" | "rejected" | "uncertain";
  }[],
): {
  state: "suppressed" | "awaiting_claim" | "handled" | "held" | "uncertain" | "fallback";
  pluginId?: string;
} {
  if (decision.status !== "shadow") return { state: "suppressed" };
  let index = 0;
  for (const candidate of decision.candidates) {
    if (candidate.mode !== "exclusive") continue;
    const receipt = results[index];
    if (!receipt) return { state: "awaiting_claim", pluginId: candidate.pluginId };
    if (receipt.pluginId !== candidate.pluginId) return { state: "held" };
    index++;
    if (receipt.result === "handled") return { state: "handled", pluginId: candidate.pluginId };
    if (receipt.result === "uncertain") return { state: "uncertain", pluginId: candidate.pluginId };
    if (receipt.result !== "not_applicable") return { state: "held", pluginId: candidate.pluginId };
  }
  return results.length === index ? { state: "fallback" } : { state: "held" };
}
