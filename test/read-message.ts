import { dispatchMailTool } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";

/** The one entry that read_messages gives for one ID. */
export async function readMessage(
  env: McpEnvironment,
  principal: MailPrincipal,
  id: string,
  format = "full",
  base = "https://mail.example.invalid",
) {
  const read = await dispatchMailTool(
    "read_messages",
    { message_ids: [id], format },
    env,
    principal,
    base,
  );
  const messages = read["messages"] as Record<string, unknown>[];
  if (messages.length !== 1) throw new Error("read_messages gave another number of messages");
  return messages[0]!;
}
