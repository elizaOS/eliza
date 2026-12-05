// spec/workflow/lifecycle.md, "Story: Hear, run and schedule from chat everything my Workflows list holds"
import { isPhoneWorkflowLocalDay, isPhoneWorkflowTimeZone, phoneWorkflowLocalDay } from "@elizaos/plugin-workflow-client";

export type Schedule =
  | { readonly kind: "cron"; readonly expression: string; readonly timeZone: string }
  | { readonly kind: "once"; readonly at: number }
  | { readonly kind: "event"; readonly name: string }
  | { readonly kind: "manual" };

export type NextCron = (expression: string, after: number, timeZone: string) => number | undefined;

export interface DayOccurrences {
  readonly times: readonly number[];
  readonly more: boolean;
}

interface CronWindow {
  readonly start: number;
  readonly end: number;
}

export interface OwnerScheduleDay {
  readonly date: string;
  readonly timeZone: string;
  readonly cronWindows: readonly CronWindow[];
}

const dayMs = 86_400_000;
const minuteMs = 60_000;
const keptOccurrences = 12;

function formatted(at: number, timeZone: string, options: Intl.DateTimeFormatOptions): string | undefined {
  try {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(at);
  } catch {
    return undefined;
  }
}

/** @throws {never} */
export function localDay(at: number, timeZone: string): string | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
    const part = (type: string) => parts.find((one) => one.type === type)?.value ?? "";
    const day = `${part("year")}-${part("month")}-${part("day")}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined;
  } catch {
    return undefined;
  }
}

function isoFallback(at: number): string {
  try {
    return new Date(at).toISOString();
  } catch {
    return "";
  }
}

/** @throws {never} */
export function askedDay(named: string | undefined, now: number, timeZone: string): string {
  const today = localDay(now, timeZone) ?? isoFallback(now).slice(0, 10);
  return isPhoneWorkflowLocalDay(named) ? named : today;
}

/** @throws {never} */
export function clockWords(at: number, timeZone: string): string {
  return formatted(at, timeZone, { hour: "numeric", minute: "2-digit" }) ?? isoFallback(at);
}

/** @throws {never} */
export function instantWords(at: number, timeZone: string): string {
  return formatted(at, timeZone, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) ?? isoFallback(at);
}

/** @throws {never} */
export function dayWords(day: string): string {
  const at = Date.parse(`${day}T12:00:00Z`);
  return Number.isFinite(at) ? formatted(at, "UTC", { weekday: "short", month: "short", day: "numeric" }) ?? day : day;
}

function following(nextCron: NextCron, expression: string, after: number, timeZone: string): number | undefined {
  try {
    const next = nextCron(expression, after, timeZone);
    return next !== undefined && Number.isFinite(next) && next > after ? next : undefined;
  } catch {
    return undefined;
  }
}

/** @throws {never} */
export function nextOccurrence(schedule: Schedule, now: number, nextCron: NextCron): number | undefined {
  switch (schedule.kind) {
    case "cron": return following(nextCron, schedule.expression, now, schedule.timeZone);
    case "once": return schedule.at > now ? schedule.at : undefined;
    case "event":
    case "manual": return undefined;
  }
}

function cronWindowsFor(date: string, timeZone: string): readonly CronWindow[] {
  if (!isPhoneWorkflowLocalDay(date) || !isPhoneWorkflowTimeZone(timeZone)) return [];
  const midnight = Date.parse(`${date}T00:00:00Z`);
  if (timeZone === "UTC") return [{ start: midnight, end: midnight + dayMs }];
  const previousUtcDay = midnight - dayMs;
  const afterNextUtcDay = midnight + 2 * dayMs;
  const windows: CronWindow[] = [];
  let start: number | undefined;
  for (let at = previousUtcDay; at < afterNextUtcDay; at += minuteMs) {
    if (phoneWorkflowLocalDay(at, timeZone) === date) {
      start ??= at;
    } else if (start !== undefined) {
      windows.push({ start, end: at });
      start = undefined;
    }
  }
  if (start !== undefined) windows.push({ start, end: afterNextUtcDay });
  return windows;
}

/** @throws {never} */
export function ownerScheduleDay(date: string, timeZone: string): OwnerScheduleDay {
  let windows: readonly CronWindow[] | undefined;
  return { date, timeZone, get cronWindows() { return windows ??= cronWindowsFor(date, timeZone); } };
}

/** @throws {never} */
export function occurrencesOn(schedule: Schedule, day: OwnerScheduleDay, nextCron: NextCron): DayOccurrences {
  if (schedule.kind === "once") return { times: localDay(schedule.at, day.timeZone) === day.date ? [schedule.at] : [], more: false };
  if (schedule.kind !== "cron") return { times: [], more: false };
  const times: number[] = [];
  for (const { start, end } of day.cronWindows) {
    let cursor = start - 1;
    for (;;) {
      const next = following(nextCron, schedule.expression, cursor, schedule.timeZone);
      if (next === undefined) return { times, more: false };
      if (next >= end) break;
      if (times.length === keptOccurrences) return { times, more: true };
      times.push(next);
      cursor = next;
    }
  }
  return { times, more: false };
}

/** @throws {never} */
export function spokenName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[“”"‘’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
