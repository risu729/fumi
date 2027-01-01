// What every MCP tool is, and what the tools of more than one file share.
import * as v from "valibot";
import type { MailLiveEnvironment } from "../mail/mail-live.ts";
import type { OutboundContext } from "../outbound/outbound-input.ts";
import { MailReadError } from "../shared/mail-read-error.ts";
import { SENT_ID } from "../shared/mail-record.ts";
import type { MailPrincipal } from "../shared/principal.ts";
import type { toolSchemas } from "./mcp-schemas.ts";

export interface McpEnvironment extends OutboundContext, MailLiveEnvironment {
  API_ORIGIN?: string;
}

/** One call of a tool: the caller, and the origin its links start with. */
export interface ToolCall {
  env: McpEnvironment;
  p: MailPrincipal;
  base: string;
}

export type ToolName = keyof typeof toolSchemas;

export interface Tool<Name extends ToolName = ToolName> {
  /** The principal needs every one of these, or the tool is neither listed nor called. */
  scopes: readonly string[];
  /** And at least one of these, where given. */
  anyScope?: readonly string[];
  description: string;
  readOnly?: true;
  /** Calling it again with the same arguments changes nothing more; a read-only tool always. */
  idempotent?: true;
  /** It reaches people outside fumi. */
  openWorld?: true;
  /** The error for arguments the schema refuses, with the first schema key they break. Without
   * it the SDK refuses them, and a direct caller gets a plain invalid_arguments. */
  invalidInput?: (path: string | null) => Error;
  /** What an unexpected failure is called, logged with an ID; "internal_error" without it. */
  failureCode?: "sms_search_unavailable" | "state_change_unknown";
  run(
    input: v.InferOutput<(typeof toolSchemas)[Name]>,
    call: ToolCall,
  ): Promise<Record<string, unknown>>;
}

/** The tools of one file, by name. */
export type Tools = { [Name in ToolName]?: Tool<Name> };

export const MAIL_STATE_NOTE =
  'mail_state says whether anything is still owed on it (ADR 0017): {value: "new" (nobody has decided) | "kept" (something is still owed) | "done", at, actor, note, changes: the last 10 changes, newest first (to "new": a decision taken back); for mail also copies: up to 10 other live copies of the same message (copy grouping) with their value, and copies_truncated}, or null for imported and sent mail and for mail received before the owner\'s state start time that nobody marked. Change it with set_mail_state.';

export const WEB_URL_NOTE =
  "web_url is the message's page in fumi's web client. Give it to the owner as it is when they need to open the message themselves, for example to follow a link in it; it needs their sign-in, and a sent_ page opens only for the principal that sent it. null for a send that was not submitted or was rejected.";

export class InvalidToolArguments extends MailReadError {
  readonly path: string | null;
  constructor(path: string | null) {
    super("invalid_arguments");
    this.path = path;
  }
}

/**
 * The web client's page for a message, for the owner to open in a signed-in browser.
 * A send that was not submitted or was rejected gets none: it is no sent mail.
 */
export function webUrl(base: string, id: string, state?: unknown): string | null {
  if (id.startsWith("sent_") && state !== undefined && state !== "accepted" && state !== "unknown")
    return null;
  const page = id.startsWith("sent_") ? "sent" : id.startsWith("sms_") ? "sms" : "m";
  return new URL(`/${page}/${encodeURIComponent(id)}`, base).href;
}

export function withWebUrl<T extends { id: string; state?: unknown }>(row: T, base: string) {
  return { ...row, web_url: webUrl(base, row.id, row.state) };
}

/** A draft's raw keys of the mail it answers or forwards, as the IDs the tools take. */
export async function publicResult(env: McpEnvironment, value: Record<string, unknown>) {
  const input = value["input"] as Record<string, unknown> | undefined;
  const field = (["reply_message_id", "forward_message_id"] as const).find(
    (name) => typeof input?.[name] === "string",
  );
  const rawKey = field && (input![field] as string);
  if (!rawKey || SENT_ID.test(rawKey)) return value;
  const row = await env.MAIL_CATALOG.prepare(
    "SELECT external_id FROM archive_sources WHERE raw_key=?",
  )
    .bind(rawKey)
    .first<{ external_id: string }>();
  return { ...value, input: { ...input, [field]: row ? `mail_${row.external_id}` : null } };
}
