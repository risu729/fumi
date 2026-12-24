import { describe, expect, it } from "vitest";
import { inputTime, pickedFrom, sendTimes, timeWords } from "../web/send-times.ts";
import { comingTime } from "../web/time.ts";

const named = (now: Date) => sendTimes(now).map(({ words, at }) => [words, timeWords(at)]);

describe("the times a mail can go at", () => {
  it("offers the next mornings", () => {
    // A Thursday.
    expect(named(new Date(2026, 11, 24, 19, 30))).toEqual([
      ["Tomorrow morning", "Fri 25 Dec, 08:00"],
      ["Monday morning", "Mon 28 Dec, 08:00"],
    ]);
    // A Sunday, whose tomorrow is Monday; and a Monday before it is light.
    expect(named(new Date(2026, 11, 27, 12))).toEqual([["Tomorrow morning", "Mon 28 Dec, 08:00"]]);
    expect(named(new Date(2026, 11, 28, 5))).toEqual([
      ["This morning", "Mon 28 Dec, 08:00"],
      ["Tomorrow morning", "Tue 29 Dec, 08:00"],
    ]);
  });

  it("starts another time at the next hour, and ends it with what fumi takes", () => {
    expect(pickedFrom(new Date(2026, 11, 31, 23, 5))).toEqual({
      first: "2027-01-01T00:00",
      last: "2027-01-30T23:05",
    });
    expect(inputTime(new Date(2026, 0, 2, 3, 4))).toBe("2026-01-02T03:04");
  });

  it("names the day a mail goes, in the zone of the lists", () => {
    const now = Date.parse("2026-12-24T14:30:00Z");
    const coming = (iso: string) => comingTime(iso, now, "Asia/Tokyo");
    expect(coming("2026-12-24T14:45:00Z")).toBe("Today 23:45");
    expect(coming("2026-12-24T23:00:00Z")).toBe("Tomorrow 08:00");
    expect(coming("2026-12-27T23:00:00Z")).toBe("28 Dec 08:00");
    // The night before a day of 23 hours.
    const berlin = (iso: string) =>
      comingTime(iso, Date.parse("2026-03-28T22:30:00Z"), "Europe/Berlin");
    expect(berlin("2026-03-29T06:00:00Z")).toBe("Tomorrow 08:00");
    expect(berlin("2026-03-30T06:00:00Z")).toBe("30 Mar 08:00");
  });
});
