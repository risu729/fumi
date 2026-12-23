/**
 * How fumi's calls to Claude are authenticated: with the stored API key, or through
 * Cloudflare's federated credential binding, which adds a short-lived token outside the
 * Worker (docs/anthropic-federation.md). The configuration names one of them. The other is
 * never tried after a failure.
 */
import { abortable } from "./model-request.ts";

/** Cloudflare's binding, `bindings.federatedCredential` in cloudflare.config.ts. */
export interface ClaudeBinding {
  fetch: typeof fetch;
}

declare global {
  namespace Cloudflare {
    interface Env {
      ROUTING_ANTHROPIC_API_KEY?: string;
      /** Only in a build with `FUMI_ANTHROPIC_FEDERATION`. */
      CLAUDE?: ClaudeBinding;
      CLAUDE_CREDENTIAL?: "key" | "binding";
    }
  }
}
export interface ClaudeEnvironment {
  ROUTING_ANTHROPIC_API_KEY?: string;
  CLAUDE?: ClaudeBinding;
  CLAUDE_CREDENTIAL?: string;
}

/** Sends a request with the credential, which the caller never sees. */
export type ClaudeFetch = (
  url: string,
  init: RequestInit & { signal: AbortSignal },
) => Promise<Response>;

/**
 * The refusals that Cloudflare documents, by the code its message starts with: at
 * https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-identity/#handle-errors
 * They are recorded with `model_` before them, like every failure of a model call, so a
 * wrong rule can be told from an outage.
 */
const REFUSALS = [
  "anthropic_exchange_denied",
  "anthropic_config_invalid",
  "anthropic_scope_not_allowed",
  "anthropic_path_not_allowed",
  "anthropic_host_not_allowed",
  "anthropic_unavailable",
  "authorization_error",
] as const;
export type ClaudeRefusal = `model_${(typeof REFUSALS)[number]}` | typeof INTERNAL_ERROR;
/** Cloudflare failed without saying whether the request had been sent. */
export const INTERNAL_ERROR = "model_credential_internal_error";

/** The binding refused the request, so Claude was not asked. Carries a code of the fixed
 * list, never the message, which can name the configuration. */
export class ClaudeRefusedError extends Error {
  readonly code: ClaudeRefusal;
  constructor(code: ClaudeRefusal) {
    super(code);
    this.code = code;
  }
}

export const isClaudeRefusal = (code: string) =>
  code === INTERNAL_ERROR || REFUSALS.some((each) => code === `model_${each}`);

function refusal(error: unknown): ClaudeRefusal | null {
  if (!(error instanceof Error)) return null;
  const code = /^[a-z_]+/.exec(error.message)?.[0];
  const known = REFUSALS.find((each) => each === code);
  if (known) return `model_${known}`;
  return error.message.startsWith("Internal error (reference:") ? INTERNAL_ERROR : null;
}

function boundFetch(binding: ClaudeBinding): ClaudeFetch {
  return async (url, init) => {
    // Called as the binding's own method: Workers refuse a detached one. Cloudflare says
    // nothing about `signal`, so the deadline holds here too.
    try {
      const pending = binding.fetch(url, init);
      void pending
        .then((late) => (init.signal.aborted ? late.body?.cancel() : undefined))
        .catch(() => undefined);
      return await abortable(pending, init.signal);
    } catch (error) {
      const code = init.signal.aborted ? null : refusal(error);
      if (code) throw new ClaudeRefusedError(code);
      throw error;
    }
  };
}

function keyFetch(key: string, send: typeof fetch): ClaudeFetch {
  return (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("x-api-key", key);
    return send(url, { ...init, headers });
  };
}

/** The configured credential, or null when there is none or its name is unknown. Without a
 * name it is the key. `send` replaces `fetch` in tests. */
export function claudeFetch(
  env: ClaudeEnvironment,
  send: typeof fetch = fetch,
): ClaudeFetch | null {
  if (env.CLAUDE_CREDENTIAL === "binding") return env.CLAUDE ? boundFetch(env.CLAUDE) : null;
  if ((env.CLAUDE_CREDENTIAL ?? "key") !== "key") return null;
  return env.ROUTING_ANTHROPIC_API_KEY ? keyFetch(env.ROUTING_ANTHROPIC_API_KEY, send) : null;
}
