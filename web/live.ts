// The browser's side of the open lists' WebSocket (ADR 0026, docs/live-inbox.md): it
// calls `onChange` when the list should be read again, and says whether it is connected.

/** The part of a WebSocket this needs, so tests can stand in for it. */
export type LiveSocket = Pick<WebSocket, "send" | "close" | "addEventListener">;

export const LIVE_LIMITS = {
  /** The least time between two reads: notices that come sooner share the later one.
   * Choice: a mail gives several notices within seconds, and one sees no difference. */
  gatherMs: 1_000,
  /** How often an open connection is asked whether it still lives.
   * Choice: a phone that changes its network loses it silently. */
  pingMs: 30_000,
  /** How long an opening connection or the answer to a ping may take.
   * Choice: a slow phone network answers within some seconds. */
  answerMs: 10_000,
  /** The first pause before it connects again; it doubles with each failure.
   * Choice: a deploy closes the connection for a moment only. */
  retryMs: 1_000,
  /** The longest such pause. From: the list also reads itself once a minute. */
  retryMaxMs: 60_000,
} as const;

export interface Live {
  connected(): boolean;
  stop(): void;
}

/**
 * Connects and stays connected until `stop`. Each connection starts with one `onChange`:
 * notices sent while there was none are lost.
 */
export function followChanges(options: {
  connect: () => LiveSocket;
  onChange: () => void;
  random?: () => number;
}): Live {
  const random = options.random ?? Math.random;
  let socket: LiveSocket | null = null;
  let connected = false;
  let failures = 0;
  let lastChange = Number.NEGATIVE_INFINITY;
  let gathering: ReturnType<typeof setTimeout> | undefined;
  let retrying: ReturnType<typeof setTimeout> | undefined;
  let pinging: ReturnType<typeof setTimeout> | undefined;
  let answering: ReturnType<typeof setTimeout> | undefined;

  const change = () => {
    if (gathering !== undefined) return;
    gathering = setTimeout(
      () => {
        gathering = undefined;
        lastChange = Date.now();
        options.onChange();
      },
      Math.max(0, lastChange + LIVE_LIMITS.gatherMs - Date.now()),
    );
  };
  /** Lets go of the connection without waiting for its close event, which can be late. */
  const drop = () => {
    const gone = socket;
    socket = null;
    connected = false;
    clearTimeout(pinging);
    clearTimeout(answering);
    gone?.close();
  };
  const lost = () => {
    drop();
    const wait = Math.min(LIVE_LIMITS.retryMs * 2 ** failures, LIVE_LIMITS.retryMaxMs);
    failures++;
    // Between half the wait and all of it, so pages do not return all at once.
    retrying = setTimeout(open, wait * (0.5 + random() / 2));
  };
  const ping = () => {
    pinging = setTimeout(() => {
      socket?.send("ping");
      answering = setTimeout(lost, LIVE_LIMITS.answerMs);
    }, LIVE_LIMITS.pingMs);
  };
  const open = () => {
    let current: LiveSocket;
    try {
      current = options.connect();
    } catch {
      lost();
      return;
    }
    socket = current;
    answering = setTimeout(lost, LIVE_LIMITS.answerMs);
    // An event of a connection already let go says nothing about the present one.
    const on = (type: "open" | "message" | "close", handle: (event: Event) => void) =>
      current.addEventListener(type, (event) => {
        if (socket === current) handle(event);
      });
    on("open", () => {
      clearTimeout(answering);
      connected = true;
      ping();
      change();
    });
    on("message", (event) => {
      if ((event as MessageEvent).data === "changed") change();
      else if ((event as MessageEvent).data === "pong") {
        clearTimeout(answering);
        // Only a connection that lasts counts, or one closed at once would be opened again
        // every second.
        failures = 0;
        ping();
      }
    });
    // An error is always followed by a close.
    on("close", lost);
  };
  open();
  return {
    connected: () => connected,
    stop: () => {
      drop();
      clearTimeout(retrying);
      clearTimeout(gathering);
    },
  };
}
