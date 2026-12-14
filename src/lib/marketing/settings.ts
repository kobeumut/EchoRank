// Marketing Hub settings, stored under Site.settings.marketing. The site is the brand: its brand book (voice, audience,
// approved and forbidden claims) is the shared knowledge base every agent reads.
import { z } from "zod";
import { VISIBILITY_MODELS } from "../visibility-analysis";
import { TRANSPORT_MODES } from "../visibility-providers";
import { AGENTS } from "./agents";

const line = z.string().trim().min(1).max(300);
const text = (max: number) => z.string().trim().max(max);

export const brandSchema = z.object({
  /** Brand name if different from the site title. */
  name: text(120).default(""),
  voice: text(2000).default(""),
  audience: text(2000).default(""),
  /** Positioning, values, campaign rules, anything else agents must know. */
  notes: text(4000).default(""),
  approvedClaims: z.array(line).max(100).default([]),
  forbiddenClaims: z.array(line).max(100).default([]),
  channels: z.array(z.string().trim().min(1).max(40)).max(20).default(["instagram", "tiktok", "youtube", "website", "trendyol", "hepsiburada"]),
}).strict();

export const limitsSchema = z.object({
  /** The orchestrator's plan goes to a human before any specialist starts. */
  approvePlan: z.boolean().default(true),
  /** Hard caps that stop runaway delegation and cost (each run copies them at creation). */
  maxTasks: z.number().int().min(1).max(40).default(12),
  maxDepth: z.number().int().min(0).max(3).default(2),
  maxLlmCalls: z.number().int().min(2).max(200).default(40),
  /** How many times a reviewer (or a human) may send one task back for changes. */
  maxRevisions: z.number().int().min(0).max(5).default(2),
}).strict();

export const marketingSettingsSchema = z.object({
  brand: brandSchema.default(brandSchema.parse({})),
  limits: limitsSchema.default(limitsSchema.parse({})),
  /** Transport for agent calls (auto = API key when set, otherwise the vendor CLI). */
  transport: z.enum(TRANSPORT_MODES).default("auto"),
  /** Per-agent model override; unset agents use their routing preference. */
  models: z.partialRecord(z.enum(AGENTS), z.enum(VISIBILITY_MODELS)).default({}),
  /** Attach the platform's SEO/GEO digest of the site (audits, visibility, actions) to agent context. */
  includeSiteContext: z.boolean().default(true),
  /** Attach a sample of the product catalog (Catalog Guard products). */
  includeProducts: z.boolean().default(true),
}).strict();

export type MarketingSettings = z.infer<typeof marketingSettingsSchema>;
export type MarketingLimits = z.infer<typeof limitsSchema>;
export const DEFAULT_MARKETING_SETTINGS: MarketingSettings = marketingSettingsSchema.parse({});

function section(settings: unknown) {
  return settings && typeof settings === "object" && !Array.isArray(settings) ? (settings as { marketing?: unknown }).marketing : undefined;
}

/** Stored settings with defaults; a broken section falls back to its default instead of failing the whole value. */
export function readMarketingSettings(settings: unknown): MarketingSettings {
  const raw = section(settings);
  const whole = marketingSettingsSchema.safeParse(raw ?? {});
  if (whole.success) return whole.data;
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const shape = marketingSettingsSchema.shape;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(shape) as (keyof typeof shape)[]) {
    const parsed = shape[key].safeParse(obj[key]);
    out[key] = parsed.success ? parsed.data : DEFAULT_MARKETING_SETTINGS[key];
  }
  return out as MarketingSettings;
}

export const marketingSettingsPatch = z.object({
  brand: brandSchema.partial().optional(),
  limits: limitsSchema.partial().optional(),
  transport: z.enum(TRANSPORT_MODES).optional(),
  models: z.partialRecord(z.enum(AGENTS), z.enum(VISIBILITY_MODELS)).optional(),
  includeSiteContext: z.boolean().optional(),
  includeProducts: z.boolean().optional(),
}).strict();

export function mergeMarketingSettings(current: MarketingSettings, patch: z.infer<typeof marketingSettingsPatch>): MarketingSettings {
  return marketingSettingsSchema.parse({
    ...current,
    ...patch,
    brand: { ...current.brand, ...patch.brand },
    limits: { ...current.limits, ...patch.limits },
    models: patch.models ?? current.models,
  });
}
