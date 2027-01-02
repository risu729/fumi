import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { dispatchMailTool } from "../src/mcp/mcp.ts";
import type { McpEnvironment, Tool, ToolName } from "../src/mcp/mcp-tool.ts";
import { mailTools } from "../src/mcp/tools-mail.ts";
import { outboundTools } from "../src/mcp/tools-outbound.ts";
import { routingTools } from "../src/mcp/tools-routing.ts";
import { smsTools } from "../src/mcp/tools-sms.ts";
import { MAIL_SCOPES, meetsPolicy, type ScopePolicy } from "../src/shared/principal.ts";

// Every MCP tool says in its own entry which scopes it needs (#789), and the MCP boundary
// refuses a caller without them before the tool runs.
const tools = Object.entries({
  ...mailTools,
  ...outboundTools,
  ...routingTools,
  ...smsTools,
}) as [ToolName, Pick<Tool, "scopes">][];
const gated = tools.filter(
  (tool): tool is [ToolName, { scopes: ScopePolicy }] => tool[1].scopes !== "any-grant",
);
const principal = (scopes: readonly string[]) => ({
  id: "user:synthetic",
  scopes,
  fromAddresses: [],
});
const base = "https://fumi.example.invalid";

/** What the boundary answers to arguments that no tool takes: "forbidden" comes first. */
const refusal = (name: ToolName, scopes: readonly string[]) =>
  dispatchMailTool(
    name,
    { no_such_argument: true },
    env as unknown as McpEnvironment,
    principal(scopes),
    base,
  ).then(
    () => "ran",
    (error: { code?: string }) => error.code,
  );

describe("scope policies", () => {
  it("need every scope of all, and one of any", () => {
    const meets = (scopes: string[], policy: ScopePolicy) => meetsPolicy(principal(scopes), policy);
    const all: ScopePolicy = { all: ["mail:read", "mail:state"] };
    expect(meets(["mail:read", "mail:state", "mail:send"], all)).toBe(true);
    expect(meets(["mail:read"], all)).toBe(false);
    const any: ScopePolicy = { any: ["mail:draft", "mail:send"] };
    expect(meets(["mail:send"], any)).toBe(true);
    expect(meets(["mail:read"], any)).toBe(false);
    const both: ScopePolicy = { all: ["mail:read"], any: ["mail:draft", "mail:send"] };
    expect(meets(["mail:read", "mail:draft"], both)).toBe(true);
    expect(meets(["mail:read"], both)).toBe(false);
    expect(meets(["mail:draft"], both)).toBe(false);
  });

  it("cannot be empty or name an unknown scope", () => {
    const refused: ScopePolicy[] = [
      // @ts-expect-error -- A policy names a scope.
      {},
      // @ts-expect-error -- An empty list names none.
      { all: [] },
      // @ts-expect-error -- Nor does this one, which nobody could meet.
      { any: [] },
      // @ts-expect-error -- Only a scope that a grant can hold.
      { all: ["mail:admin"] },
    ];
    expect(refused).toHaveLength(4);
  });
});

describe("the scopes of the MCP tools", () => {
  it("are declared by every tool but get_profile", () => {
    expect(tools.filter(([, { scopes }]) => scopes === "any-grant").map(([name]) => name)).toEqual([
      "get_profile",
    ]);
  });

  it("are checked before the arguments, each scope on its own", async () => {
    for (const [name, { scopes }] of gated) {
      const { all = [], any = [] } = scopes;
      const without = (...lost: string[]) => MAIL_SCOPES.filter((scope) => !lost.includes(scope));
      const lacking = [[], ...all.map((scope) => without(scope))];
      if (any.length) lacking.push(without(...any));
      const enough = any.length ? any.map((scope) => [...all, scope]) : [all];
      // oxlint-disable-next-line no-await-in-loop -- One tool at a time.
      const answers = await Promise.all([...lacking, ...enough].map((held) => refusal(name, held)));
      expect(answers, name).toEqual([
        ...lacking.map(() => "forbidden"),
        ...enough.map(() => "invalid_arguments"),
      ]);
    }
  });

  it("let a grant without scopes call get_profile", async () => {
    expect(await refusal("get_profile", [])).toBe("invalid_arguments");
  });
});
