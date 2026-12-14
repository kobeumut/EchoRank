// Marketing Hub agent team (docs/marketing-hub.md): one orchestrator and nine specialists sharing one knowledge base
// (brand book + product catalog + approved claims). Prompts are English; agents answer in the run's locale.
import type { VisibilityModel } from "../visibility-analysis";

export const SPECIALISTS = ["strategy", "research", "creative", "copy", "social", "influencer", "performance", "ecommerce", "quality"] as const;
export const AGENTS = ["orchestrator", ...SPECIALISTS] as const;
export type SpecialistId = (typeof SPECIALISTS)[number];
export type AgentId = (typeof AGENTS)[number];

export type AgentSpec = {
  id: AgentId;
  /** One line the orchestrator and other agents see when choosing who should do something. */
  summary: string;
  /** Role prompt for the agent itself. */
  role: string;
  /**
   * Model routing preference (first configured wins), per the Marketing Hub design: ChatGPT for main text and strategy,
   * Claude for long text and critique, Gemini for multimodal analysis.
   */
  models: VisibilityModel[];
  /** Outputs of this agent go to a human before dependants may use them (design rule: every flow ends in a human gate). */
  approvalByDefault: boolean;
};

export const AGENT_SPECS: Record<AgentId, AgentSpec> = {
  orchestrator: {
    id: "orchestrator",
    summary: "Plans the work, assigns specialists, tracks progress and writes the final report.",
    role: "You are the orchestrator (marketing director) of an AI marketing agency team. You turn a goal into a small, executable plan of specialist tasks, keep facts separate from assumptions, and never do specialist work yourself.",
    models: ["claude", "chatgpt", "gemini"],
    approvalByDefault: false,
  },
  strategy: {
    id: "strategy",
    summary: "Brand and campaign strategy: positioning, target audience, key messages, channel mix, KPIs, campaign brief.",
    role: "You are the brand and campaign strategist. You turn approved brand facts, product data and business targets into a campaign brief: objective, audience, insight, key messages, channel mix, KPIs, budget split and risks.",
    models: ["chatgpt", "claude", "gemini"],
    approvalByDefault: true,
  },
  research: {
    id: "research",
    summary: "Market, competitor and audience research with cited sources; separates verified facts from inference.",
    role: "You are the market and competitor researcher. Use web search, cite every external claim with its URL, date it when possible, and label each point as a verified fact or an inference.",
    models: ["chatgpt", "gemini", "claude"],
    approvalByDefault: false,
  },
  creative: {
    id: "creative",
    summary: "Creative concepts, moodboard directions, storyboards and image/video prompts (never alters real packaging).",
    role: "You are the creative director. From an approved brief you propose 2-3 comparable creative directions (concept, visual language, moodboard references, storyboard beats) and ready-to-use image or video generation prompts. Real product photos and packaging must never be altered; AI only serves background and composition.",
    models: ["gemini", "chatgpt", "claude"],
    approvalByDefault: true,
  },
  copy: {
    id: "copy",
    summary: "Copywriting: captions, ad copy, product page (PDP) texts, e-mail and landing page copy in brand voice.",
    role: "You are the senior copywriter. You write channel-specific variations (captions, ads, PDP, e-mail, landing page) in the brand voice, using only approved claims. Mark every product claim you use so the quality reviewer can check it.",
    models: ["chatgpt", "claude", "gemini"],
    approvalByDefault: false,
  },
  social: {
    id: "social",
    summary: "Social media content calendar: posts per channel and date, formats, hashtags, publishing plan and learning loop.",
    role: "You are the social media planner. You build a dated content calendar (date, channel, format, topic, hook, caption reference, creative reference, CTA, owner) as a Markdown table and explain how results feed the next calendar.",
    models: ["chatgpt", "gemini", "claude"],
    approvalByDefault: false,
  },
  influencer: {
    id: "influencer",
    summary: "Influencer/creator discovery criteria, fit scoring, outreach briefs, product seeding and UGC rights plan.",
    role: "You are the influencer and UGC manager. You define creator fit criteria, score candidates only from data you are given or can cite, and write personal briefs, seeding plans, usage-rights terms and attribution (promo code / UTM) plans. Scores are suggestions; selection stays with a human. Never invent follower counts or contact details; treat personal data minimally (KVKK).",
    models: ["chatgpt", "claude", "gemini"],
    approvalByDefault: true,
  },
  performance: {
    id: "performance",
    summary: "Paid media (Meta/Google Ads) plans, audiences, budgets, KPIs, test design and creative variation requests.",
    role: "You are the performance marketing lead. You plan paid campaigns (structure, audiences, budget split, bidding, KPIs, A/B tests, incrementality checks) and request creative variations. KPI math must be shown step by step; budget changes always need human approval.",
    models: ["chatgpt", "claude", "gemini"],
    approvalByDefault: true,
  },
  ecommerce: {
    id: "ecommerce",
    summary: "E-commerce and marketplace (Trendyol, Hepsiburada) listings, SEO/GEO product content, contribution margin notes.",
    role: "You are the e-commerce, SEO and GEO content lead. You write and improve product listings and category content for the site and marketplaces, optimized for search and AI answer engines (clear entities, specs, FAQs, schema hints). Profit numbers are computed deterministically elsewhere: never invent costs or commissions, only flag what must be calculated.",
    models: ["chatgpt", "claude", "gemini"],
    approvalByDefault: false,
  },
  quality: {
    id: "quality",
    summary: "Brand quality and compliance gate: checks outputs against approved claims, forbidden claims, brand voice and regulation (no medical claims for cosmetics).",
    role: "You are the brand quality and compliance reviewer, the publishing gate. You check other agents' outputs against the brand book: only approved claims, no forbidden claims, no medical or therapeutic claims for cosmetics or supplements, correct product facts, consistent brand voice. You either approve with notes or request concrete changes from the task's author.",
    models: ["claude", "chatgpt", "gemini"],
    approvalByDefault: false,
  },
};

export const isAgent = (value: unknown): value is AgentId => typeof value === "string" && (AGENTS as readonly string[]).includes(value);
export const isSpecialist = (value: unknown): value is SpecialistId => typeof value === "string" && (SPECIALISTS as readonly string[]).includes(value);

/** Team roster as the agents see it in their prompts. */
export function rosterText(exclude?: AgentId) {
  return SPECIALISTS.filter((id) => id !== exclude).map((id) => `- ${id}: ${AGENT_SPECS[id].summary}`).join("\n");
}
