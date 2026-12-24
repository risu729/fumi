import { describe, expect, it } from "vitest";
import { type Stop, around } from "../web/reading-order.ts";

describe("the mail around an opened one", () => {
  const stop = (id: string, state: Stop["state"]): Stop => ({ id, sms: false, state });
  const stops = [
    stop("a", "kept"),
    stop("b", "done"),
    stop("c", "new"),
    stop("d", "done"),
    stop("e", null),
    stop("f", "new"),
  ];
  const ids = (id: string) => {
    const { previous, next, owed } = around(stops, id);
    return [previous?.id ?? null, next?.id ?? null, owed?.id ?? null];
  };

  it("steps one row at a time, and goes on to what is still owed", () => {
    expect(ids("c")).toEqual(["b", "d", "f"]);
    // At the end of the list, the nearest one above that still asks for something.
    expect(ids("f")).toEqual(["e", null, "c"]);
    expect(ids("a")).toEqual([null, "b", "c"]);
  });

  it("knows none for a mail that is not in the list", () => {
    expect(ids("z")).toEqual([null, null, null]);
    expect(around([stop("a", "new")], "a")).toEqual({ previous: null, next: null, owed: null });
  });
});
