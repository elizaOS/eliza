// spec/workflow/lifecycle.md, "Story: Hear, run and schedule from chat everything my Workflows list holds"
import { describe, expect, it } from "vitest";
import { askedDay, clockWords, instantWords, localDay, occurrencesOn, ownerScheduleDay } from "../src/when.ts";

const everyStep = (stepMs: number) => (_expression: string, after: number) => Math.floor(after / stepMs) * stepMs + stepMs;

describe('workflow schedule day occurrences (spec/workflow/lifecycle.md, "Story: Hear, run and schedule from chat everything my Workflows list holds")', () => {
  it("lists the first twelve occurrences of an every-minute cron in UTC instead of exhausting the scan on the prior day", () => {
    const result = occurrencesOn(
      { kind: "cron", expression: "* * * * *", timeZone: "UTC" },
      ownerScheduleDay("2026-06-15", "UTC"),
      everyStep(60_000),
    );
    expect(result.more).toBe(true);
    expect(result.times).toHaveLength(12);
    expect(result.times[0]).toBe(Date.parse("2026-06-15T00:00:00Z"));
    expect(result.times[11]).toBe(Date.parse("2026-06-15T00:11:00Z"));
  });

  it("lists occurrences of a high-frequency cron in a western timezone starting at local midnight", () => {
    const result = occurrencesOn(
      { kind: "cron", expression: "*/2 * * * *", timeZone: "America/Los_Angeles" },
      ownerScheduleDay("2026-06-15", "America/Los_Angeles"),
      everyStep(120_000),
    );
    expect(result.more).toBe(true);
    expect(result.times).toHaveLength(12);
    expect(result.times[0]).toBe(Date.parse("2026-06-15T07:00:00Z"));
    expect(result.times.every((time) => localDay(time, "America/Los_Angeles") === "2026-06-15")).toBe(true);
  });

  it("handles positive-offset UTC+14 days and rejects rolled-over calendar dates or invalid zones", () => {
    const kiritimati = occurrencesOn(
      { kind: "cron", expression: "0 * * * *", timeZone: "Pacific/Kiritimati" },
      ownerScheduleDay("2026-06-15", "Pacific/Kiritimati"),
      everyStep(3_600_000),
    );
    expect(kiritimati.more).toBe(true);
    expect(kiritimati.times).toHaveLength(12);
    expect(kiritimati.times[0]).toBe(Date.parse("2026-06-14T10:00:00Z"));
    expect(
      occurrencesOn({ kind: "cron", expression: "* * * * *", timeZone: "UTC" }, ownerScheduleDay("2026-02-30", "UTC"), everyStep(60_000)),
    ).toEqual({ times: [], more: false });
    expect(
      occurrencesOn({ kind: "cron", expression: "* * * * *", timeZone: "UTC" }, ownerScheduleDay("2026-06-15", "Invalid/Zone"), everyStep(60_000)),
    ).toEqual({ times: [], more: false });
  });

  it("honors @throws {never} in askedDay, clockWords, and instantWords on non-finite timestamps", () => {
    expect(() => clockWords(Number.NaN, "Invalid/Zone")).not.toThrow();
    expect(() => instantWords(Number.POSITIVE_INFINITY, "Invalid/Zone")).not.toThrow();
    expect(() => askedDay(undefined, Number.NaN, "Invalid/Zone")).not.toThrow();
  });
});
