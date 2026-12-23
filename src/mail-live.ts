// Tells open mail lists that something they show changed (ADR 0026, docs/live-inbox.md).
// One Durable Object holds the WebSockets of the open lists. It sends a fixed notice with
// no mail content, and each page then reads its newest page itself, under its own checks.
import { DurableObject, waitUntil } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { HttpError } from "./auth.ts";
import { hasScope, type MailPrincipal } from "./principal.ts";

export const MAIL_LIVE_PATH = "/api/web/live";
/** The only message the object sends besides the answer to a ping. */
export const CHANGED = "changed";
/** The close code of a connection whose sign-in ended. */
export const SIGN_IN_ENDED = 4401;
/** How long a writer waits for the notice to be taken. */
const NOTIFY_TIMEOUT_MS = 2_000;
/** The latest JWT expiry, from the Worker to the object; never read from the browser. */
const EXPIRES_HEADER = "x-fumi-expires-at";

/** Optional for the callers that tests run without it; the Worker always has it. */
export interface MailLiveEnvironment {
  MAIL_LIVE?: DurableObjectNamespace;
}

interface Attachment {
  /** When the connection's Access JWT expires, in milliseconds. */
  expiresAt: number;
}

export class MailLive extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** Reached only through openMailLive, which has checked the request. */
  override async fetch(request: Request): Promise<Response> {
    const expiresAt = Number(request.headers.get(EXPIRES_HEADER));
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ expiresAt } satisfies Attachment);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > expiresAt) await this.ctx.storage.setAlarm(expiresAt);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Sends the notice to every open list; returns how many took it. */
  changed(): number {
    let sent = 0;
    for (const socket of this.open()) {
      try {
        socket.send(CHANGED);
        sent++;
      } catch {
        // The connection is closing; its page connects again and reads then.
      }
    }
    return sent;
  }

  /** The next sign-in to end: closes its connections and waits for the one after. */
  override async alarm(): Promise<void> {
    const ends = this.open().map((socket) => expiry(socket));
    if (ends.length > 0) await this.ctx.storage.setAlarm(Math.min(...ends));
  }

  // Pages send nothing but pings, which never arrive here.
  override webSocketMessage(socket: WebSocket): void {
    socket.close(1008, "unexpected_message");
  }

  // Finishes the closing handshake; the runtime then forgets the connection.
  override webSocketClose(socket: WebSocket): void {
    socket.close();
  }

  /** The connections whose sign-in still holds; the others are closed. */
  private open(): WebSocket[] {
    const now = Date.now();
    return this.ctx.getWebSockets().filter((socket) => {
      if (expiry(socket) > now) return true;
      socket.close(SIGN_IN_ENDED, "sign_in_ended");
      return false;
    });
  }
}

function expiry(socket: WebSocket): number {
  return (socket.deserializeAttachment() as Attachment).expiresAt;
}

function lists(namespace: DurableObjectNamespace) {
  // A binding to this Worker's own class has no type of its own in the generated Env.
  const typed = namespace as DurableObjectNamespace<MailLive>;
  // One owner, so one object for every page. The hint counts only when it is first made.
  return typed.getByName("lists", { locationHint: "apac-ne" });
}

/**
 * Opens a page's connection. The caller has checked the origin and the Access JWT. The
 * browser applies no same-origin policy to a WebSocket, so the Origin header must be there
 * too, unlike for other requests (ADR 0008).
 */
export async function openMailLive(
  request: Request,
  env: Required<MailLiveEnvironment>,
  principal: MailPrincipal,
): Promise<Response> {
  if (request.method !== "GET") throw new HttpError(405, "method_not_allowed");
  if (!request.headers.has("origin")) throw new HttpError(403, "origin_not_allowed");
  if (!hasScope(principal, "mail:read")) throw new HttpError(403, "forbidden");
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    throw new HttpError(426, "websocket_required");
  // Verified by the caller, which requires `exp`.
  const { exp } = decodeJwt(request.headers.get("cf-access-jwt-assertion")!);
  return lists(env.MAIL_LIVE).fetch("https://mail-live.invalid/", {
    headers: { Upgrade: "websocket", [EXPIRES_HEADER]: String(exp! * 1000) },
  });
}

/**
 * Called after a write that the mail list shows. Never throws, and gives up after two
 * seconds: the write stands without it, and an open list reads once a minute anyway.
 */
export async function notifyMailLive(env: MailLiveEnvironment): Promise<void> {
  if (!env.MAIL_LIVE) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      lists(env.MAIL_LIVE).changed(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Notice deadline")), NOTIFY_TIMEOUT_MS);
      }),
    ]);
  } catch {
    console.error(JSON.stringify({ event: "mail_live", status: "not_notified" }));
  } finally {
    clearTimeout(timer);
  }
}

/** `notifyMailLive` after an API answer, which does not wait for it. */
export function notifyMailLiveLater(env: MailLiveEnvironment): void {
  waitUntil(notifyMailLive(env));
}
