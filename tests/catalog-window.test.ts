import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { DEFAULT_CATALOG_SETTINGS, mergeCatalogSettings, readCatalogSettings, severityAtLeast } from "@/lib/catalog/settings";
import { activeWindow, capacityEstimate, inQuietHours, nextLocalTime, nextWindow, quietHoursEnd, zonedTimeToUtc } from "@/lib/monitor/window";

const TZ = "Europe/Istanbul"; // UTC+3, no DST
const nightly = DEFAULT_CATALOG_SETTINGS.schedule.windows;

describe("catalog settings", () => {
  it("defaults: off, nightly 02:00 for 60 min, adaptive rate, quiet hours 22:00-08:30, Site Kontrolü", () => {
    const s = readCatalogSettings({});
    expect(s.enabled).toBe(false);
    expect(s.schedule).toMatchObject({ timezone: TZ, mode: "windows", windows: [{ start: "02:00", durationMinutes: 60 }] });
    expect(s.crawl.rate).toBe("auto");
    expect(s.notify.quietHours).toEqual({ enabled: true, start: "22:00", end: "08:30" });
    expect(s.notify.talk.roomName).toBe("Site Kontrolü");
    expect(s.manufacturerCompare.enabled).toBe(false);
    expect(s.compliance.dify.enabled).toBe(false);
    expect(s.tasks.enabled).toBe(false);
  });

  it("salvages valid sections of a partly broken stored value", () => {
    const s = readCatalogSettings({ catalog: { enabled: true, crawl: { rate: "turbo" }, notify: { muteHours: 6 } } });
    expect(s.enabled).toBe(true);
    expect(s.crawl.rate).toBe("auto");
    expect(s.notify.muteHours).toBe(6);
  });

  it("merges patches section by section", () => {
    const s = mergeCatalogSettings(DEFAULT_CATALOG_SETTINGS, { enabled: true, notify: { quietHours: { enabled: false } as never }, tasks: { enabled: true } });
    expect(s.enabled).toBe(true);
    expect(s.notify.quietHours).toEqual({ enabled: false, start: "22:00", end: "08:30" });
    expect(s.notify.instant).toEqual(["critical"]);
    expect(s.tasks).toMatchObject({ enabled: true, provider: "auto", minSeverity: "major" });
  });

  it("rejects overlapping or duplicate windows and bad times", () => {
    const overlap = { windows: [{ id: "a", days: ["mon" as const], start: "02:00", durationMinutes: 120 }, { id: "b", days: ["mon" as const], start: "03:00", durationMinutes: 30 }] };
    expect(() => mergeCatalogSettings(DEFAULT_CATALOG_SETTINGS, { schedule: overlap })).toThrow(ZodError);
    const wrap = { windows: [{ id: "a", days: ["sun" as const], start: "23:00", durationMinutes: 120 }, { id: "b", days: ["mon" as const], start: "00:30", durationMinutes: 30 }] };
    expect(() => mergeCatalogSettings(DEFAULT_CATALOG_SETTINGS, { schedule: wrap })).toThrow(ZodError);
    expect(() => mergeCatalogSettings(DEFAULT_CATALOG_SETTINGS, { schedule: { windows: [{ id: "a", days: ["mon"], start: "25:00", durationMinutes: 60 }] } })).toThrow(ZodError);
    expect(() => mergeCatalogSettings(DEFAULT_CATALOG_SETTINGS, { schedule: { timezone: "Mars/Olympus" } })).toThrow(ZodError);
  });

  it("orders severities", () => {
    expect(severityAtLeast("critical", "major")).toBe(true);
    expect(severityAtLeast("minor", "major")).toBe(false);
    expect(severityAtLeast("bogus", "minor")).toBe(false);
  });
});

describe("monitor windows", () => {
  it("converts local wall-clock time to UTC", () => {
    expect(zonedTimeToUtc(2026, 11, 27, 2, 0, TZ).toISOString()).toBe("2026-11-26T23:00:00.000Z");
    expect(zonedTimeToUtc(2026, 7, 1, 2, 0, "Europe/Berlin").toISOString()).toBe("2026-07-01T00:00:00.000Z");
  });

  it("is active between 02:00 and 03:00 local time only", () => {
    expect(activeWindow(nightly, TZ, new Date("2026-11-26T23:00:00Z"))?.end.toISOString()).toBe("2026-11-27T00:00:00.000Z");
    expect(activeWindow(nightly, TZ, new Date("2026-11-26T23:59:59Z"))).not.toBeNull();
    expect(activeWindow(nightly, TZ, new Date("2026-11-27T00:00:00Z"))).toBeNull();
    expect(activeWindow(nightly, TZ, new Date("2026-11-26T22:59:00Z"))).toBeNull();
  });

  it("handles windows crossing midnight and weekday filters", () => {
    const late = [{ id: "late", days: ["fri" as const], start: "23:30", durationMinutes: 90 }];
    // Friday 2026-11-27 23:30 local = 20:30Z; Saturday 00:30 local is still inside.
    expect(activeWindow(late, TZ, new Date("2026-11-27T21:30:00Z"))?.window.id).toBe("late");
    expect(activeWindow(late, TZ, new Date("2026-11-28T21:30:00Z"))).toBeNull();
    expect(nextWindow(late, TZ, new Date("2026-11-28T00:00:00Z"))?.start.toISOString()).toBe("2026-12-04T20:30:00.000Z");
  });

  it("finds the next window", () => {
    expect(nextWindow(nightly, TZ, new Date("2026-11-26T12:00:00Z"))?.start.toISOString()).toBe("2026-11-26T23:00:00.000Z");
    expect(nextWindow([], TZ, new Date())).toBeNull();
  });

  it("quiet hours 22:00-08:30 cross midnight", () => {
    const q = { enabled: true, start: "22:00", end: "08:30" };
    expect(inQuietHours(q, TZ, new Date("2026-11-26T23:10:00Z"))).toBe(true); // 02:10 local
    expect(inQuietHours(q, TZ, new Date("2026-11-26T19:10:00Z"))).toBe(true); // 22:10 local
    expect(inQuietHours(q, TZ, new Date("2026-11-26T06:00:00Z"))).toBe(false); // 09:00 local
    expect(quietHoursEnd(q, TZ, new Date("2026-11-26T23:10:00Z")).toISOString()).toBe("2026-11-27T05:30:00.000Z");
    expect(quietHoursEnd(q, TZ, new Date("2026-11-26T19:10:00Z")).toISOString()).toBe("2026-11-27T05:30:00.000Z");
    expect(inQuietHours({ ...q, enabled: false }, TZ, new Date("2026-11-26T23:10:00Z"))).toBe(false);
  });

  it("next local time and weekday digests", () => {
    expect(nextLocalTime("09:00", TZ, new Date("2026-11-26T05:00:00Z")).toISOString()).toBe("2026-11-26T06:00:00.000Z");
    expect(nextLocalTime("09:00", TZ, new Date("2026-11-26T06:00:00Z")).toISOString()).toBe("2026-11-27T06:00:00.000Z");
    // 2026-11-26 is a Thursday; next Monday is 2026-11-30.
    expect(nextLocalTime("09:00", TZ, new Date("2026-11-26T06:00:00Z"), "mon").toISOString()).toBe("2026-11-30T06:00:00.000Z");
  });

  it("estimates capacity", () => {
    expect(capacityEstimate({ mode: "windows", windows: nightly, rps: 1, products: 18_500 })).toEqual({ minutesPerWeek: 420, pagesPerWeek: 25_200, fullPassDays: 5.2 });
    expect(capacityEstimate({ mode: "windows", windows: [], rps: 1, products: 10 }).fullPassDays).toBeNull();
  });
});
