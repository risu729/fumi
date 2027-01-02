// The files that the MCP tools name, which plain HTTP requests read. Apart from mcp.ts, so
// that a download does without the MCP server.
import { DOWNLOAD_HEADERS, readMailResource } from "../mail/mail-resources.ts";
import { OutboundError } from "../outbound/outbound-error.ts";
import { getSentMail, getSentText } from "../outbound/outbound-sent.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import { type McpEnvironment, publicResult } from "./mcp-tool.ts";

export async function handleMailResource(
  request: Request,
  env: McpEnvironment,
  p: MailPrincipal,
  messageId: string,
  kind: "raw" | "body" | "text" | "html" | "attachment",
  attachmentId?: string,
): Promise<Response> {
  if (!messageId.startsWith("sent_"))
    return readMailResource(request, env, p, messageId, kind, attachmentId);
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  if (kind !== "body" && kind !== "text") throw new MailReadError("content_unavailable");
  const sent = async <T>(read: () => Promise<T>) => {
    try {
      return await read();
    } catch (error) {
      // A missing, foreign or unreadable record is an unavailable download, as for
      // inbound mail. Storage failures stay internal errors.
      if (error instanceof OutboundError && error.code !== "storage_unavailable")
        throw new MailReadError(error.code);
      throw error;
    }
  };
  const headers = (type: string) => ({ ...DOWNLOAD_HEADERS, "Content-Type": type });
  if (kind === "text") {
    // The plain-text body that sent body search citations hash, byte for byte.
    const text = await sent(async () => getSentText(env, p, messageId.slice(5)));
    return new Response(request.method === "HEAD" ? null : text, {
      headers: headers("text/plain; charset=utf-8"),
    });
  }
  const mail = await sent(async () => getSentMail(env, p, messageId.slice(5)));
  const data = await publicResult(env, { input: mail.input });
  return new Response(request.method === "HEAD" ? null : JSON.stringify(data), {
    headers: headers("application/json"),
  });
}
