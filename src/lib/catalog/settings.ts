// Catalog Guard settings, stored under Site.settings.catalog. Every field has a default, so a site without
// the key gets the documented behaviour: product checks off until enabled, manufacturer comparison, Dify and task sync off,
// a nightly 02:00-03:00 (Europe/Istanbul) window, adaptive crawl rate and 22:00-08:30 quiet hours.
import { z } from "zod";
import { NOTIFICATION_CHANNELS, SEVERITIES } from "../constants";

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const time = z.string().regex(HHMM, "Use HH:MM (24h)");
const severity = z.enum(SEVERITIES);

function validTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const windowSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9_-]{1,32}$/i, "Use letters, digits, - or _"),
  days: z.array(z.enum(WEEKDAYS)).min(1).max(7),
  start: time,
  durationMinutes: z.number().int().min(15).max(24 * 60),
}).strict();
export type MonitorWindow = z.infer<typeof windowSchema>;

export const scheduleSchema = z.object({
  timezone: z.string().refine(validTimeZone, "Unknown time zone").default("Europe/Istanbul"),
  /** windows: heavy jobs only inside the windows; continuous: whenever work is due. */
  mode: z.enum(["windows", "continuous"]).default("windows"),
  windows: z.array(windowSchema).max(14).default([{ id: "nightly", days: [...WEEKDAYS], start: "02:00", durationMinutes: 60 }]),
  jobs: z.object({
    discovery: z.boolean().default(true),
    productCheck: z.boolean().default(true),
    manufacturer: z.boolean().default(true),
    /** Weekly full GEO audit on this weekday's window (false = never). */
    siteAudit: z.union([z.enum(WEEKDAYS), z.literal(false)]).default("sun"),
  }).strict().default({ discovery: true, productCheck: true, manufacturer: true, siteAudit: "sun" }),
  /** A single-page re-check after a task was marked done does not wait for the window. */
  verifyOutsideWindow: z.boolean().default(true),
}).strict();

export const crawlSchema = z.object({
  /** auto = adaptive rate (start at the last window's rate, grow while healthy, halve on 429/503/challenges). */
  rate: z.enum(["auto", "fixed"]).default("auto"),
  maxRps: z.number().min(0.5).max(10).default(4),
  fixedRps: z.number().min(0.1).max(10).nullable().default(null),
  /** Every active product is re-checked at least this often (the window capacity may make it longer). */
  rotationDays: z.number().int().min(1).max(90).default(7),
}).strict();

export const checksSchema = z.object({
  seo: z.boolean().default(true),
  schema: z.boolean().default(true),
  geo: z.boolean().default(true),
  inci: z.boolean().default(true),
  claims: z.boolean().default(true),
  supplement: z.boolean().default(true),
  catalog: z.boolean().default(true),
}).strict();

export const complianceSchema = z.object({
  provider: z.enum(["lexicon", "dify", "lexicon+dify"]).default("lexicon"),
  dify: z.object({
    enabled: z.boolean().default(false),
    /** e.g. https://dify.example.com (the API lives under /v1); the key is stored encrypted in Site.integrations.difyApiKey. */
    baseUrl: z.url().nullable().default(null),
    datasetId: z.string().trim().max(64).nullable().default(null),
    searchMethod: z.enum(["semantic_search", "full_text_search", "hybrid_search", "keyword_search"]).default("hybrid_search"),
    topK: z.number().int().min(1).max(20).default(5),
    scoreThreshold: z.number().min(0).max(1).default(0.5),
    /** Bump after re-indexing the knowledge base: cached lookups of older versions are ignored. */
    kbVersion: z.number().int().min(1).default(1),
    /** Upper bound of regulation searches per window. */
    perWindowBudget: z.number().int().min(0).max(5000).default(300),
  }).strict().default({ enabled: false, baseUrl: null, datasetId: null, searchMethod: "hybrid_search", topK: 5, scoreThreshold: 0.5, kbVersion: 1, perWindowBudget: 300 }),
}).strict();

/** Non-secret Nextcloud connection data; the app password is stored encrypted in Site.integrations.nextcloudAppPassword. */
export const nextcloudSchema = z.object({
  url: z.url().nullable().default(null),
  user: z.string().trim().min(1).max(64).nullable().default(null),
}).strict();

export const manufacturerSchema = z.object({
  enabled: z.boolean().default(false),
  sources: z.array(z.enum(["brand_site", "open_beauty_facts", "open_food_facts"])).default(["brand_site", "open_beauty_facts", "open_food_facts"]),
  /** A discovered manufacturer domain at or above this score is used without confirmation. */
  autoAcceptDomainScore: z.number().min(0.5).max(1).default(0.8),
  perWindowBudget: z.number().int().min(0).max(5000).default(200),
  llm: z.object({
    transport: z.enum(["auto", "api", "cli"]).default("cli"),
    provider: z.enum(["claude", "chatgpt", "gemini"]).default("claude"),
  }).strict().default({ transport: "cli", provider: "claude" }),
}).strict();

export const notifySchema = z.object({
  instant: z.array(severity).default(["critical"]),
  digest: z.object({
    daily: z.array(severity).default(["major"]),
    weekly: z.array(severity).default(["minor"]),
    dailyAt: time.default("09:00"),
    weeklyDay: z.enum(WEEKDAYS).default("mon"),
  }).strict().default({ daily: ["major"], weekly: ["minor"], dailyAt: "09:00", weeklyDay: "mon" }),
  quietHours: z.object({
    enabled: z.boolean().default(true),
    start: time.default("22:00"),
    end: time.default("08:30"),
  }).strict().default({ enabled: true, start: "22:00", end: "08:30" }),
  channels: z.array(z.enum(NOTIFICATION_CHANNELS)).default(["in_app", "nextcloud_talk"]),
  /** Same finding is not notified again within this many hours. */
  muteHours: z.number().int().min(1).max(24 * 30).default(24),
  talk: z.object({
    roomName: z.string().trim().min(1).max(100).default("Site Kontrolü"),
    roomToken: z.string().trim().regex(/^[a-z0-9]{4,32}$/i).nullable().default(null),
  }).strict().default({ roomName: "Site Kontrolü", roomToken: null }),
  /** Nextcloud user ids that receive admin notifications (nextcloud_notify channel). */
  notifyUsers: z.array(z.string().trim().min(1).max(64)).max(20).default([]),
  emailRecipients: z.array(z.email()).max(20).default([]),
  webhookUrl: z.url().nullable().default(null),
  /** Address of this dashboard as people open it: the base of every link in messages and tasks. */
  publicUrl: z.url({ protocol: /^https?$/ }).max(300).nullable().default(null),
}).strict();

export const tasksSchema = z.object({
  enabled: z.boolean().default(false),
  /** auto: Workhub when installed and its projects module is on, otherwise Deck. */
  provider: z.enum(["auto", "workhub", "nextcloud_deck"]).default("auto"),
  minSeverity: severity.default("major"),
  projectId: z.number().int().positive().nullable().default(null),
  projectTitle: z.string().trim().min(1).max(100).nullable().default(null),
  priorityMap: z.object({
    critical: z.enum(["urgent", "high", "normal", "low"]).default("urgent"),
    major: z.enum(["urgent", "high", "normal", "low"]).default("high"),
    minor: z.enum(["urgent", "high", "normal", "low"]).default("normal"),
  }).strict().default({ critical: "urgent", major: "high", minor: "normal" }),
  dueDays: z.object({
    critical: z.number().int().min(0).max(365).nullable().default(2),
    major: z.number().int().min(0).max(365).nullable().default(7),
    minor: z.number().int().min(0).max(365).nullable().default(null),
  }).strict().default({ critical: 2, major: 7, minor: null }),
  pollMinutes: z.number().int().min(1).max(60).default(5),
}).strict();

export const catalogSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  profile: z.enum(["tsoft"]).default("tsoft"),
  /** Product sitemap; null = discovered from /sitemap.xml (the first child whose path contains "product"). */
  productSitemap: z.url().nullable().default(null),
  crawl: crawlSchema.default(crawlSchema.parse({})),
  schedule: scheduleSchema.default(scheduleSchema.parse({})),
  checks: checksSchema.default(checksSchema.parse({})),
  compliance: complianceSchema.default(complianceSchema.parse({})),
  manufacturerCompare: manufacturerSchema.default(manufacturerSchema.parse({})),
  notify: notifySchema.default(notifySchema.parse({})),
  tasks: tasksSchema.default(tasksSchema.parse({})),
  nextcloud: nextcloudSchema.default(nextcloudSchema.parse({})),
}).strict();

export type CatalogSettings = z.infer<typeof catalogSettingsSchema>;

/** Validated update: every section optional, merged section by section into the stored settings. */
export const catalogSettingsPatch = z.object({
  enabled: z.boolean(),
  profile: z.enum(["tsoft"]),
  productSitemap: z.url().nullable(),
  crawl: crawlSchema.partial(),
  schedule: scheduleSchema.partial(),
  checks: checksSchema.partial(),
  compliance: z.object({ provider: complianceSchema.shape.provider, dify: complianceSchema.shape.dify.unwrap().partial() }).partial().strict(),
  manufacturerCompare: manufacturerSchema.partial(),
  notify: notifySchema.partial(),
  tasks: tasksSchema.partial(),
  nextcloud: nextcloudSchema.partial(),
}).partial().strict();

/** Encrypted Site.integrations keys used by Catalog Guard. */
export const CATALOG_SECRETS = {
  nextcloudAppPassword: "nextcloudAppPassword",
  nextcloudWebhookSecret: "nextcloudWebhookSecret",
  difyApiKey: "difyApiKey",
} as const;
export type CatalogSettingsPatch = z.infer<typeof catalogSettingsPatch>;

export const DEFAULT_CATALOG_SETTINGS: CatalogSettings = catalogSettingsSchema.parse({});

function windowsOverlap(windows: MonitorWindow[]): boolean {
  // Minute-of-week intervals, wrapping at the end of the week.
  const WEEK = 7 * 24 * 60;
  const spans: [number, number][] = [];
  for (const w of windows) {
    const [h, m] = w.start.split(":").map(Number);
    for (const d of w.days) {
      const start = WEEKDAYS.indexOf(d) * 1440 + h * 60 + m;
      spans.push([start, start + w.durationMinutes]);
    }
  }
  for (let i = 0; i < spans.length; i++) {
    for (let j = i + 1; j < spans.length; j++) {
      const [a1, a2] = spans[i];
      const [b1, b2] = spans[j];
      for (const shift of [-WEEK, 0, WEEK]) {
        if (a1 < b2 + shift && b1 + shift < a2) return true;
      }
    }
  }
  return false;
}

/** Stored -> effective settings. Invalid stored sections fall back to their defaults instead of breaking the worker. */
export function readCatalogSettings(siteSettings: unknown): CatalogSettings {
  const raw = siteSettings && typeof siteSettings === "object" && !Array.isArray(siteSettings)
    ? (siteSettings as Record<string, unknown>).catalog
    : undefined;
  const parsed = catalogSettingsSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  // Salvage valid sections one by one.
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(catalogSettingsSchema.shape)) {
    const r = (schema as z.ZodType).safeParse(source[key]);
    out[key] = r.success ? r.data : (DEFAULT_CATALOG_SETTINGS as Record<string, unknown>)[key];
  }
  return out as CatalogSettings;
}

/** Applies a patch and re-validates the whole result; throws a ZodError (400) for invalid combinations. */
export function mergeCatalogSettings(current: CatalogSettings, patch: CatalogSettingsPatch): CatalogSettings {
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const base = (current as Record<string, unknown>)[key];
    if (value && typeof value === "object" && !Array.isArray(value) && base && typeof base === "object") {
      const section: Record<string, unknown> = { ...(base as Record<string, unknown>) };
      for (const [k, v] of Object.entries(value)) {
        const prev = section[k];
        section[k] = v && typeof v === "object" && !Array.isArray(v) && prev && typeof prev === "object" && !Array.isArray(prev)
          ? { ...(prev as Record<string, unknown>), ...(v as Record<string, unknown>) }
          : v;
      }
      merged[key] = section;
    } else {
      merged[key] = value;
    }
  }
  const result = catalogSettingsSchema.parse(merged);
  if (windowsOverlap(result.schedule.windows)) {
    throw new z.ZodError([{ code: "custom", path: ["schedule", "windows"], message: "Monitoring windows must not overlap", input: result.schedule.windows }]);
  }
  if (new Set(result.schedule.windows.map((w) => w.id)).size !== result.schedule.windows.length) {
    throw new z.ZodError([{ code: "custom", path: ["schedule", "windows"], message: "Window ids must be unique", input: result.schedule.windows }]);
  }
  return result;
}

const SEVERITY_RANK: Record<(typeof SEVERITIES)[number], number> = { critical: 3, major: 2, minor: 1 };
export const severityAtLeast = (s: string, min: (typeof SEVERITIES)[number]) =>
  (SEVERITY_RANK[s as (typeof SEVERITIES)[number]] ?? 0) >= SEVERITY_RANK[min];
