// Single-use file transfer targets (ADR 0009, ADR 0028): a URL and a token that an MCP tool
// gives to a client without an Access credential, so that it can move one file over HTTP.
// Access does not front these paths (docs/agent-mail.md#paths-without-access): the token is
// the credential, so every check here runs before any storage is read. What uses a token up,
// and what else a transfer checks, differs by direction and stays with each direction:
// src/outbound/attachment-upload.ts and src/mail/attachment-download.ts.
import type { MiddlewareHandler } from "hono";
import { HttpError, resolveGrant } from "./auth.ts";
import { cancelStream } from "./bounded-io.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";
import { sha256Hex } from "./sha256.ts";

export interface TransferKind {
  method: "GET" | "PUT";
  /** The path before the ID, "/api/uploads/". */
  path: string;
  /** What each ID starts with, before its UUID. */
  idPrefix: string;
  tokenHeader: string;
  /** How long a target stays valid. */
  ttlMs: number;
  /** The one 404 of an unknown, expired or used target and of a wrong token. */
  notFound: string;
}

/** What `transferRequest` leaves for the handler behind it. */
export interface TransferRequest {
  id: string;
  /** The SHA-256 of the token that was sent, which nothing has compared yet. */
  tokenSha256: string;
}
export type Transfer = { Variables: { transfer: TransferRequest } };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** 32 random bytes in base64url without padding. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** A new ID and token. The caller stores the token's SHA-256, never the token. */
export async function issueTransfer(kind: TransferKind, origin: string, now: number) {
  const id = `${kind.idPrefix}${crypto.randomUUID()}`;
  const token = crypto
    .getRandomValues(new Uint8Array(32))
    .toBase64({ alphabet: "base64url", omitPadding: true });
  const expiresAt = now + kind.ttlMs;
  return {
    id,
    tokenSha256: await sha256Hex(token),
    expiresAt,
    target: {
      url: new URL(`${kind.path}${id}`, origin).href,
      method: kind.method,
      headers: { [kind.tokenHeader]: token },
      expires_at: new Date(expiresAt).toISOString(),
    },
  };
}

/** The route of a kind's targets, for `transferRequest`. */
export const transferPath = (kind: TransferKind) => `${kind.path}:id{${kind.idPrefix}${UUID}}`;

/**
 * Lets through a request with the right method, no query string and a token of the right
 * form, and drops a body that the handler left unread.
 */
export const transferRequest =
  (kind: TransferKind): MiddlewareHandler<Transfer> =>
  async (c, next) => {
    try {
      if (new URL(c.req.url).search) throw new HttpError(404, "not_found");
      // Not HEAD for a GET either: a download answers once, and that answer is the file.
      if (c.req.method !== kind.method)
        return Response.json(
          { error: { code: "method_not_allowed" } },
          { status: 405, headers: { Allow: kind.method } },
        );
      const token = c.req.header(kind.tokenHeader);
      if (!token || !TOKEN.test(token)) throw new HttpError(404, kind.notFound);
      c.set("transfer", { id: c.req.param("id")!, tokenSha256: await sha256Hex(token) });
      await next();
      return undefined;
    } finally {
      await cancelStream(c.req.raw.body);
    }
  };

/**
 * The current grant of the principal that created a target, with one of the scopes: a grant
 * that was revoked or narrowed since then takes effect.
 */
export function transferGrant(
  env: { MAIL_GRANTS: string },
  principalId: string,
  ...scopes: string[]
): MailPrincipal {
  const grant = resolveGrant(env.MAIL_GRANTS, principalId);
  if (!grant || !scopes.some((scope) => hasScope(grant, scope)))
    throw new HttpError(403, "grant_required");
  return grant;
}
