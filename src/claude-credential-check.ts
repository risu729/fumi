/**
 * An administrator's check of the federated credential for Claude:
 * `POST /api/admin/claude-credential/check` sends three requests through the binding,
 * whichever credential real mail uses. Everything in them is synthetic, and nothing is
 * stored. The answer holds codes, statuses and times, never a token or a message of the
 * binding or of Claude.
 */
import {
  claudeFetch,
  ClaudeRefusedError,
  type ClaudeEnvironment,
  type ClaudeFetch,
} from "./claude-credential.ts";
import { extractLinkCandidates } from "./link-extraction.ts";
import { LINK_SELECTION_MODEL, selectLinkDownloads } from "./link-selection.ts";
import { ANTHROPIC_MESSAGES_URL } from "./model-request.ts";
import { readDispatchBytes } from "./plugin-offer.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";

export const CLAUDE_CREDENTIAL_CHECK_PATH = "/api/admin/claude-credential/check";
const MODELS_URL = "https://api.anthropic.com/v1/models?limit=1";
const LINK = "https://files.example.com/receipts/synthetic.pdf";
const error = (code: string, status: number) => Response.json({ error: { code } }, { status });

/** Only mounted after the parent's same-origin and Access JWT verification. */
export async function handleClaudeCredentialCheck(
  request: Request,
  env: Env,
  principal: MailPrincipal,
): Promise<Response> {
  if (!hasScope(principal, "mail:routing")) return error("forbidden", 403);
  if (request.method !== "POST") return error("method_not_allowed", 405);
  try {
    // A browser's POST without a body arrives with an empty stream.
    if (request.body) await readDispatchBytes(request.body, 0, 1000);
  } catch {
    return error("invalid_request", 400);
  }
  const bound = { ...env, CLAUDE_CREDENTIAL: "binding" } satisfies ClaudeEnvironment;
  const send = claudeFetch(bound);
  if (!send) return error("binding_not_configured", 409);
  // In order: the first exchange of a token is part of the first request's time.
  const models = await timed(() => ask(send, MODELS_URL, { method: "GET" }, 20_000));
  const selection = await timed(async () => {
    const text = `Your receipt is ready. Download it here: ${LINK}`;
    const result = await selectLinkDownloads(
      bound,
      {
        subject: "Synthetic receipt",
        text,
        extraction: extractLinkCandidates({ text, html: null }),
      },
      // Naming the model skips the policy, so this works with link selection off.
      { model: LINK_SELECTION_MODEL },
    );
    return result.ok ? { selected: result.selected.length } : { code: result.code };
  });
  // A deadline far shorter than any answer: shows that one ends the wait.
  const deadline = await timed(() =>
    ask(
      send,
      ANTHROPIC_MESSAGES_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: LINK_SELECTION_MODEL,
          max_tokens: 16,
          messages: [{ role: "user", content: "Synthetic request." }],
        }),
      },
      1,
    ),
  );
  return Response.json({ credential: env.CLAUDE_CREDENTIAL ?? "key", models, selection, deadline });
}

async function timed<T extends object>(run: () => Promise<T>) {
  const started = Date.now();
  const result = await run();
  return { ...result, ms: Date.now() - started };
}

async function ask(send: ClaudeFetch, url: string, init: RequestInit, timeoutMs: number) {
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = new Headers(init.headers);
  headers.set("anthropic-version", "2023-06-01");
  try {
    const response = await send(url, { ...init, headers, redirect: "manual", signal });
    await response.body?.cancel();
    return { status: response.status };
  } catch (error_) {
    if (error_ instanceof ClaudeRefusedError) return { code: error_.code };
    return { code: signal.aborted ? "timeout" : "unavailable" };
  }
}
