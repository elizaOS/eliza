// spec/workflow/lifecycle.md, "Story: Hear, run and schedule from chat everything my Workflows list holds"
import { expect, test } from "vitest";
import { occurrencesOn, type NextCron, type Schedule } from "../src/when.ts";

const everyMinute: NextCron = (_expression, after) => Math.floor(after / 60_000) * 60_000 + 60_000;
const schedule: Schedule = { kind: "cron", expression: "* * * * *", timeZone: "UTC" };

test("a minute-level cron still lists its times on the asked day", () => {
  const utc = occurrencesOn(schedule, "2026-12-08", "UTC", everyMinute);
  expect(utc.times).toHaveLength(12);
  expect(utc.more).toBe(true);
  expect(utc.times[0]).toBe(Date.parse("2026-12-08T00:00:00Z"));

  const behind = occurrencesOn(schedule, "2026-12-08", "Etc/GMT+12", everyMinute);
  expect(behind.times).toHaveLength(12);
  expect(behind.more).toBe(true);
  expect(behind.times[0]).toBe(Date.parse("2026-12-08T12:00:00Z"));
});
