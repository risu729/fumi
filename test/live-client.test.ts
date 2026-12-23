import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followChanges, type Live, type LiveSocket } from "../web/live.ts";

// The browser's side of the open lists' WebSocket (ADR 0026), with a stand-in for it.
class Socket implements LiveSocket {
  static made: Socket[] = [];
  readonly sent: unknown[] = [];
  closed = false;
  private readonly target = new EventTarget();
  constructor() {
    Socket.made.push(this);
  }
  addEventListener = this.target.addEventListener.bind(
    this.target,
  ) as LiveSocket["addEventListener"];
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  is(type: "open" | "close") {
    this.target.dispatchEvent(new Event(type));
  }
  hears(data: string) {
    this.target.dispatchEvent(new MessageEvent("message", { data }));
  }
}

let live: Live;
let onChange: ReturnType<typeof vi.fn<() => void>>;
const last = () => Socket.made.at(-1)!;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.useFakeTimers();
  Socket.made = [];
  onChange = vi.fn<() => void>();
  // The longest wait of each range.
  live = followChanges({ connect: () => new Socket(), onChange, random: () => 1 });
});
afterEach(() => {
  live.stop();
  vi.useRealTimers();
});

describe("following changes", () => {
  it("reads once when it connects, for what it missed", async () => {
    expect(live.connected()).toBe(false);
    last().is("open");
    expect(live.connected()).toBe(true);
    await pass(0);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("reads at once on a notice, and once more for those that follow within a second", async () => {
    last().is("open");
    await pass(5_000);
    onChange.mockClear();
    last().hears("changed");
    await pass(0);
    expect(onChange).toHaveBeenCalledTimes(1);
    last().hears("changed");
    last().hears("changed");
    await pass(999);
    expect(onChange).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(onChange).toHaveBeenCalledTimes(2);
    await pass(5_000);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("pings every 30 seconds and stays while it is answered", async () => {
    last().is("open");
    for (let turn = 1; turn <= 3; turn++) {
      // oxlint-disable-next-line no-await-in-loop -- Each ping follows the previous answer.
      await pass(30_000);
      expect(last().sent).toHaveLength(turn);
      last().hears("pong");
    }
    expect(last().sent).toEqual(["ping", "ping", "ping"]);
    expect(Socket.made).toHaveLength(1);
  });

  it("connects again when a ping gets no answer, and reads", async () => {
    last().is("open");
    await pass(30_000);
    onChange.mockClear();
    await pass(10_000);
    expect(live.connected()).toBe(false);
    expect(last().closed).toBe(true);
    await pass(1_000);
    expect(Socket.made).toHaveLength(2);
    // The old connection's late events change nothing.
    Socket.made[0]!.is("close");
    Socket.made[0]!.hears("changed");
    last().is("open");
    await pass(0);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(live.connected()).toBe(true);
  });

  it("waits twice as long after each failure, up to a minute, and afresh after an answered ping", async () => {
    const waits = [1, 2, 4, 8, 16, 32, 60, 60];
    for (const seconds of waits) {
      const made = Socket.made.length;
      last().is("close");
      // oxlint-disable-next-line no-await-in-loop -- Each wait follows the previous failure.
      await pass(seconds * 1_000 - 1);
      expect(Socket.made).toHaveLength(made);
      // oxlint-disable-next-line no-await-in-loop -- See above.
      await pass(1);
      expect(Socket.made).toHaveLength(made + 1);
    }
    // A connection that is closed at once is one more failure.
    last().is("open");
    last().is("close");
    await pass(59_999);
    expect(Socket.made).toHaveLength(waits.length + 1);
    await pass(1);
    last().is("open");
    await pass(30_000);
    last().hears("pong");
    last().is("close");
    await pass(1_000);
    expect(Socket.made).toHaveLength(waits.length + 3);
  });

  it("gives up an opening that takes more than 10 seconds, or cannot start", async () => {
    await pass(10_000);
    expect(last().closed).toBe(true);
    await pass(1_000);
    expect(Socket.made).toHaveLength(2);
    live.stop();
    let tries = 0;
    live = followChanges({
      connect: () => {
        tries++;
        throw new Error("synthetic");
      },
      onChange,
      random: () => 0,
    });
    await pass(500);
    expect(tries).toBe(2);
  });

  it("does nothing more once stopped", async () => {
    last().is("open");
    last().hears("changed");
    live.stop();
    expect(last().closed).toBe(true);
    last().is("close");
    await pass(120_000);
    expect(Socket.made).toHaveLength(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});
