// Time-window arithmetic for scheduled monitoring. Pure functions over an IANA time zone, no timers.
// Windows are defined in local wall-clock time ("every day 02:00 for 60 minutes, Europe/Istanbul") and may cross midnight.
import { WEEKDAYS, type MonitorWindow } from "../catalog/settings";

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

const SHORT_DAYS: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

/** Wall-clock parts of an instant in a time zone; weekday 0 = Monday. */
export function localParts(date: Date, timeZone: string): LocalParts {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour), minute: Number(parts.minute), weekday: SHORT_DAYS[parts.weekday],
  };
}

/** The instant at which the given local wall-clock time occurs (first occurrence on DST overlaps, shifted forward in gaps). */
export function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = localParts(new Date(guess), timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const diff = target - asUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

const parseHm = (hm: string) => {
  const [h, m] = hm.split(":").map(Number);
  return { h, m };
};

/** Calendar day shifted by n days (local date arithmetic on UTC to avoid DST effects). */
function shiftDay(p: { year: number; month: number; day: number }, n: number) {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: (d.getUTCDay() + 6) % 7 };
}

export type ActiveWindow = { window: MonitorWindow; start: Date; end: Date };

/** Occurrences of the windows whose start falls on local days [today + fromDay, today + toDay]. */
function occurrences(windows: MonitorWindow[], timeZone: string, now: Date, fromDay: number, toDay: number): ActiveWindow[] {
  const today = localParts(now, timeZone);
  const out: ActiveWindow[] = [];
  for (let offset = fromDay; offset <= toDay; offset++) {
    const day = shiftDay(today, offset);
    for (const w of windows) {
      if (!w.days.includes(WEEKDAYS[day.weekday])) continue;
      const { h, m } = parseHm(w.start);
      const start = zonedTimeToUtc(day.year, day.month, day.day, h, m, timeZone);
      out.push({ window: w, start, end: new Date(start.getTime() + w.durationMinutes * 60_000) });
    }
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** The window that contains `now`, if any (a window started yesterday and crossing midnight counts). */
export function activeWindow(windows: MonitorWindow[], timeZone: string, now: Date): ActiveWindow | null {
  const t = now.getTime();
  return occurrences(windows, timeZone, now, -1, 0).find((o) => o.start.getTime() <= t && t < o.end.getTime()) ?? null;
}

/** The next window start strictly after `now` (null when no window is configured). */
export function nextWindow(windows: MonitorWindow[], timeZone: string, now: Date): ActiveWindow | null {
  const t = now.getTime();
  return occurrences(windows, timeZone, now, 0, 8).find((o) => o.start.getTime() > t) ?? null;
}

/** True when `now` is inside the [start, end) quiet hours (which may cross midnight). Equal start/end = never quiet. */
export function inQuietHours(q: { enabled: boolean; start: string; end: string }, timeZone: string, now: Date): boolean {
  if (!q.enabled || q.start === q.end) return false;
  const p = localParts(now, timeZone);
  const minute = p.hour * 60 + p.minute;
  const s = parseHm(q.start), e = parseHm(q.end);
  const start = s.h * 60 + s.m, end = e.h * 60 + e.m;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** End of the quiet period containing `now`, or `now` itself when it is not quiet. */
export function quietHoursEnd(q: { enabled: boolean; start: string; end: string }, timeZone: string, now: Date): Date {
  if (!inQuietHours(q, timeZone, now)) return now;
  const p = localParts(now, timeZone);
  const e = parseHm(q.end);
  const minute = p.hour * 60 + p.minute;
  const day = minute < e.h * 60 + e.m ? p : shiftDay(p, 1);
  return zonedTimeToUtc(day.year, day.month, day.day, e.h, e.m, timeZone);
}

/** Next occurrence of a local HH:MM (optionally on a given weekday) strictly after `after`. */
export function nextLocalTime(hm: string, timeZone: string, after: Date, weekday?: (typeof WEEKDAYS)[number]): Date {
  const { h, m } = parseHm(hm);
  const today = localParts(after, timeZone);
  for (let offset = 0; offset <= 8; offset++) {
    const day = shiftDay(today, offset);
    if (weekday && WEEKDAYS[day.weekday] !== weekday) continue;
    const at = zonedTimeToUtc(day.year, day.month, day.day, h, m, timeZone);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error("No next local time found");
}

/** Window minutes per week. */
export function weeklyWindowMinutes(windows: MonitorWindow[]): number {
  return windows.reduce((sum, w) => sum + w.days.length * w.durationMinutes, 0);
}

/**
 * Capacity estimate shown in the settings: pages fetchable per week at `rps`, and the days one full pass over
 * `products` takes (null when nothing can be fetched). `continuous` mode counts the whole week.
 */
export function capacityEstimate(opts: { mode: "windows" | "continuous"; windows: MonitorWindow[]; rps: number; products: number }) {
  const minutes = opts.mode === "continuous" ? 7 * 24 * 60 : weeklyWindowMinutes(opts.windows);
  const pagesPerWeek = Math.floor(minutes * 60 * Math.max(0, opts.rps));
  const fullPassDays = pagesPerWeek > 0 ? Math.ceil((opts.products / pagesPerWeek) * 7 * 10) / 10 : null;
  return { minutesPerWeek: minutes, pagesPerWeek, fullPassDays };
}
