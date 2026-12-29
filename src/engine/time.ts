export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

export function zonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = formatter(timeZone).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Convert a civil local time in `timeZone` to a UTC instant. */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number {
  let guess = Date.UTC(year, month - 1, day, hour, minute, second);
  for (let i = 0; i < 4; i++) {
    const parts = zonedParts(guess, timeZone);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const wanted = Date.UTC(year, month - 1, day, hour, minute, second);
    const delta = wanted - asUtc;
    if (delta === 0) return guess;
    guess += delta;
  }
  return guess;
}

export function addLocalMonths(
  ms: number,
  timeZone: string,
  months: number,
  anchorDay: number,
): number {
  const parts = zonedParts(ms, timeZone);
  const monthIndex = parts.month - 1 + months;
  const year = parts.year + Math.floor(monthIndex / 12);
  const month = ((monthIndex % 12) + 12) % 12 + 1;
  const day = Math.min(anchorDay, daysInMonth(year, month));
  return zonedTimeToUtc(year, month, day, parts.hour, parts.minute, parts.second, timeZone);
}

export function addLocalYears(ms: number, timeZone: string, years: number, anchorMonth: number, anchorDay: number): number {
  const parts = zonedParts(ms, timeZone);
  const year = parts.year + years;
  const day = Math.min(anchorDay, daysInMonth(year, anchorMonth));
  return zonedTimeToUtc(year, anchorMonth, day, parts.hour, parts.minute, parts.second, timeZone);
}

export function localDayNumber(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone);
  return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / 86400000);
}

export function daysBetweenLocal(startMs: number, endMs: number, timeZone: string): number {
  return Math.max(0, localDayNumber(endMs, timeZone) - localDayNumber(startMs, timeZone));
}

export function isoDate(ms: number, timeZone = "UTC"): string {
  const p = zonedParts(ms, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

export const DAY_MS = 86400000;

/** Fixed sample epoch: 2024-01-15 15:00 UTC, so leap day and month-end are reachable. */
export const SAMPLE_EPOCH = Date.UTC(2024, 0, 15, 15, 0, 0);
