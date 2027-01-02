// The predicates of rules and owner manifests, in the CEL subset that fumi allows.
// routing.ts imports this file when it compiles one.
import { CelScalar, celEnv, celMethod, parse, plan } from "@bufbuild/cel";
import {
  type PredicateInput,
  ROUTING_LIMITS,
  RoutingConfigError,
  type RuleField,
} from "./routing.ts";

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

export function compilePredicate(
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
