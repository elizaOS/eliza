// spec/workflow/lifecycle.md, "Story: Hear, run and schedule from chat everything my Workflows list holds"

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

const dayMs = 86_400_000;
const hourMs = 3_600_000;
const keptOccurrences = 12;
const scannedOccurrences = (dayMs + 30 * hourMs) / 60_000 + 1;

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

/** @throws {never} */
export function askedDay(named: string | undefined, now: number, timeZone: string): string {
  const today = localDay(now, timeZone) ?? new Date(now).toISOString().slice(0, 10);
  if (named === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(named)) return today;
  const at = Date.parse(`${named}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === named ? named : today;
}

/** @throws {never} */
export function clockWords(at: number, timeZone: string): string {
  return formatted(at, timeZone, { hour: "numeric", minute: "2-digit" }) ?? new Date(at).toISOString();
}

/** @throws {never} */
export function instantWords(at: number, timeZone: string): string {
  return formatted(at, timeZone, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) ?? new Date(at).toISOString();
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

/** @throws {never} */
export function occurrencesOn(schedule: Schedule, day: string, ownerZone: string, nextCron: NextCron): DayOccurrences {
  if (schedule.kind === "once") return { times: localDay(schedule.at, ownerZone) === day ? [schedule.at] : [], more: false };
  if (schedule.kind !== "cron") return { times: [], more: false };
  const anchor = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(anchor)) return { times: [], more: false };
  const end = anchor + dayMs + 15 * hourMs;
  const times: number[] = [];
  let cursor = anchor - 15 * hourMs;
  for (let scanned = 0; scanned < scannedOccurrences; scanned++) {
    const next = following(nextCron, schedule.expression, cursor, schedule.timeZone);
    if (next === undefined || next > end) return { times, more: false };
    cursor = next;
    if (localDay(next, ownerZone) !== day) continue;
    if (times.length === keptOccurrences) return { times, more: true };
    times.push(next);
  }
  return { times, more: true };
}

/** @throws {never} */
export function spokenName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[“”"‘’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
