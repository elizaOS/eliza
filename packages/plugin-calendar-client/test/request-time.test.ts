import { describe, expect, it } from "vitest";
import { eventDayInWords, parseStatedClockTimes } from "../src/request-time.vibe";

describe("A stated clock time is refused only where the owner's words give another (spec/calendar/readClock.md, \"A stated clock time is refused only where the owner's words give another\")", () => {
  it("reads a two-digit 24-hour range as one range", () => {
    expect(parseStatedClockTimes("14:00-15:00")).toEqual({
      kind: "one",
      start: { hour: 14, minute: 0 },
      end: { hour: 15, minute: 0 },
    });
  });
  it("reads a single-digit 24-hour range as one range", () => {
    expect(parseStatedClockTimes("9:00-10:00")).toEqual({
      kind: "one",
      start: { hour: 9, minute: 0 },
      end: { hour: 10, minute: 0 },
    });
    expect(parseStatedClockTimes("9:00-10:30")).toEqual({
      kind: "one",
      start: { hour: 9, minute: 0 },
      end: { hour: 10, minute: 30 },
    });
  });
  it("leaves a bare single-digit 24-hour time unread", () => {
    expect(parseStatedClockTimes("9:00")).toEqual({ kind: "none" });
  });
  it("fails closed on hours past 23 in a 24-hour range", () => {
    expect(parseStatedClockTimes("24:00-25:00")).toEqual({ kind: "several" });
  });
  it("keeps a possessive today bound to its event past a single-digit 24-hour range", () => {
    const asked = {
      moving: true,
      titles: ["huddle"],
      query: "huddle",
      zone: "UTC",
      now: new Date("2030-03-01T12:00:00Z"),
    };
    expect(
      eventDayInWords("Rename today's 9:00-10:00 huddle, I am back at 4pm 3 days from tomorrow", asked),
    ).toEqual({ date: { year: 2030, month: 3, day: 1 }, followsName: false, marksTheEvent: true });
    expect(
      eventDayInWords("Rename today's 15:00-16:00 huddle, I am back at 4pm 3 days from tomorrow", asked),
    ).toEqual({ date: { year: 2030, month: 3, day: 1 }, followsName: false, marksTheEvent: true });
  });
});
