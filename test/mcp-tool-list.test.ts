import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { handleMcp } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import { MAIL_SCOPES } from "../src/shared/principal.ts";

// Every client keeps the whole list in its context, and chooses among its names (#796,
// docs/agent-mail.md "The tools"). Before you raise a number, see whether a tool that is
// there already answers the question.
const MOST_TOOLS = 30;
/** Bytes of every description and input schema together. */
const MOST_BYTES = 42_000;
/** Bytes of one tool's. */
const MOST_BYTES_OF_ONE = 5_500;

it("keeps the tool list small", async () => {
  const principal = { id: "user:synthetic", scopes: [...MAIL_SCOPES], fromAddresses: [] };
  const client = new Client(
    { name: "synthetic-agent", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://fumi.example.invalid/mcp"), {
      fetch: async (url, init) =>
        handleMcp(new Request(url, init), env as unknown as McpEnvironment, principal),
    }),
  );
  try {
    const { tools } = await client.listTools();
    expect(tools.length).toBeLessThanOrEqual(MOST_TOOLS);
    const sizes = tools.map(({ name, description, inputSchema }) => ({
      name,
      bytes: new TextEncoder().encode(`${description}${JSON.stringify(inputSchema)}`).byteLength,
    }));
    expect(sizes.filter(({ bytes }) => bytes > MOST_BYTES_OF_ONE)).toEqual([]);
    expect(sizes.reduce((sum, { bytes }) => sum + bytes, 0)).toBeLessThanOrEqual(MOST_BYTES);
  } finally {
    await client.close();
  }
});
