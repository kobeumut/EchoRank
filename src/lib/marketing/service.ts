// Marketing Hub API layer: validation, serialization and the worker heartbeat the dashboard uses to decide whether
// it must advance runs itself ("run now") or a `marketing:worker` process does it.
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db";
import { HttpError, notFound } from "../http";
import { getCliModels } from "../services/app-settings";
import { getSiteOrThrow } from "../services/sites";
import { AGENT_SPECS, AGENTS, SPECIALISTS, type AgentId } from "./agents";
import { paidProviders, routeModel } from "./llm";
import { createRun, type EngineDeps, runOptions, RUN_ACTIVE } from "./engine";
import { limitsSchema, marketingSettingsPatch, mergeMarketingSettings, readMarketingSettings } from "./settings";

const HEARTBEAT_KEY = "marketing.worker";
const HEARTBEAT_FRESH_MS = 90_000;

export async function beat(now = new Date()) {
  const value = { at: now.toISOString(), pid: process.pid };
  await prisma.appSetting.upsert({ where: { key: HEARTBEAT_KEY }, create: { key: HEARTBEAT_KEY, value }, update: { value } });
}

export async function workerAlive(now = new Date()) {
  const row = await prisma.appSetting.findUnique({ where: { key: HEARTBEAT_KEY } });
  const at = Date.parse((row?.value as { at?: string } | null)?.at ?? "");
  return Number.isFinite(at) && now.getTime() - at < HEARTBEAT_FRESH_MS;
}

// ---- settings ----

export async function marketingSettingsView(siteId: string) {
  const site = await getSiteOrThrow(siteId);
  const settings = readMarketingSettings(site.settings);
  const cliModels = await getCliModels();
  const agents = AGENTS.map((id) => ({ id, summary: AGENT_SPECS[id].summary, approvalByDefault: AGENT_SPECS[id].approvalByDefault, preferred: AGENT_SPECS[id].models, route: routeModel(id, settings, cliModels) }));
  return { settings, agents, worker: await workerAlive() };
}

export async function updateMarketingSettings(siteId: string, patch: z.infer<typeof marketingSettingsPatch>) {
  const site = await getSiteOrThrow(siteId);
  const base = site.settings && typeof site.settings === "object" && !Array.isArray(site.settings) ? (site.settings as Record<string, unknown>) : {};
  const next = mergeMarketingSettings(readMarketingSettings(site.settings), patch);
  await prisma.site.update({ where: { id: siteId }, data: { settings: { ...base, marketing: next } as Prisma.InputJsonValue } });
  return marketingSettingsView(siteId);
}

// ---- runs ----

export const createRunInput = z.object({
  goal: z.string().trim().min(10).max(4000),
  mode: z.enum(["orchestrate", "direct"]).default("orchestrate"),
  entryAgent: z.enum(SPECIALISTS).nullish(),
  approvePlan: z.boolean().optional(),
  limits: limitsSchema.partial().omit({ approvePlan: true }).optional(),
}).strict().refine((v) => v.mode === "orchestrate" || !!v.entryAgent, { message: "Direct mode needs an agent", path: ["entryAgent"] });
export type CreateRunBody = z.infer<typeof createRunInput>;

/** API-key providers a new run would bill (for the API_TOKEN rule). */
export async function paidForSite(siteId: string, agents: AgentId[] = [...AGENTS]) {
  const site = await getSiteOrThrow(siteId);
  return paidProviders(readMarketingSettings(site.settings), agents, await getCliModels());
}

export async function startRun(siteId: string, input: CreateRunBody) {
  const site = await getSiteOrThrow(siteId);
  const settings = readMarketingSettings(site.settings);
  const needed: AgentId[] = input.mode === "direct" && input.entryAgent ? [input.entryAgent] : ["orchestrator"];
  if (needed.some((agent) => !routeModel(agent, settings, undefined))) {
    // Recheck with the dashboard's CLI model choices before refusing.
    const cliModels = await getCliModels();
    if (needed.some((agent) => !routeModel(agent, settings, cliModels))) throw new HttpError(503, "No LLM is configured for the marketing agents: set an API key + model or install the claude / codex / agy CLI", { code: "not_configured" });
  }
  const active = await prisma.marketingRun.count({ where: { siteId, status: { in: [...RUN_ACTIVE] } } });
  if (active >= 5) throw new HttpError(429, "This site already has 5 active marketing runs; finish or cancel one first", { code: "too_many_runs" });
  const run = await createRun(site, { goal: input.goal, mode: input.mode, entryAgent: input.entryAgent ?? null, approvePlan: input.approvePlan, limits: input.limits });
  return getRun(siteId, run.id);
}

export const runListQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) });

export async function listRuns(siteId: string, q: z.infer<typeof runListQuery>) {
  await getSiteOrThrow(siteId);
  const runs = await prisma.marketingRun.findMany({
    where: { siteId }, orderBy: { createdAt: "desc" }, take: q.limit,
    include: { _count: { select: { tasks: true } }, tasks: { select: { status: true } }, approvals: { where: { status: "pending" }, select: { id: true } } },
  });
  return {
    worker: await workerAlive(),
    items: runs.map((r) => ({
      id: r.id, goal: r.goal, mode: r.mode, status: r.status, entryAgent: r.entryAgent, llmCalls: r.llmCalls, maxLlmCalls: runOptions(r).maxLlmCalls,
      createdAt: r.createdAt, finishedAt: r.finishedAt, error: r.error,
      tasks: { total: r._count.tasks, completed: r.tasks.filter((t) => t.status === "completed").length },
      pendingApprovals: r.approvals.length,
    })),
  };
}

export async function getRun(siteId: string, runId: string) {
  const run = await prisma.marketingRun.findFirst({
    where: { id: runId, siteId },
    include: {
      tasks: { orderBy: { createdAt: "asc" } },
      approvals: { orderBy: { createdAt: "desc" } },
      events: { orderBy: { createdAt: "desc" }, take: 200 },
    },
  });
  if (!run) throw notFound("Marketing run");
  const options = runOptions(run);
  return {
    run: {
      id: run.id, goal: run.goal, mode: run.mode, status: run.status, entryAgent: run.entryAgent, ledger: run.ledger, summary: run.summary, visualReport: run.visualReport, error: run.error,
      llmCalls: run.llmCalls, options: { maxTasks: options.maxTasks, maxDepth: options.maxDepth, maxLlmCalls: options.maxLlmCalls, maxRevisions: options.maxRevisions, approvePlan: options.approvePlan, transport: options.transport },
      createdAt: run.createdAt, updatedAt: run.updatedAt, finishedAt: run.finishedAt,
    },
    tasks: run.tasks.map((t) => ({
      id: t.id, key: t.key, parentId: t.parentId, agent: t.agent, title: t.title, instructions: t.instructions, dependsOn: t.dependsOn ?? [], status: t.status,
      depth: t.depth, requiresApproval: t.requiresApproval, handoffs: t.handoffs ?? [], feedback: t.feedback ?? [], revisions: t.revisions, attempts: t.attempts,
      output: t.output, outputSummary: t.outputSummary, error: t.error, modelId: t.modelId, startedAt: t.startedAt, finishedAt: t.finishedAt, notBefore: t.notBefore,
    })),
    approvals: run.approvals.map((a) => ({ id: a.id, taskId: a.taskId, kind: a.kind, status: a.status, question: a.question, comment: a.comment, createdAt: a.createdAt, decidedAt: a.decidedAt })),
    events: run.events.map((e) => ({ id: e.id, taskId: e.taskId, type: e.type, fromAgent: e.fromAgent, toAgent: e.toAgent, message: e.message, payload: e.payload, createdAt: e.createdAt })),
    worker: await workerAlive(),
  };
}

export async function requireRun(siteId: string, runId: string) {
  const run = await prisma.marketingRun.findFirst({ where: { id: runId, siteId }, select: { id: true, status: true } });
  if (!run) throw notFound("Marketing run");
  return run;
}

export const decideInput = z.object({ decision: z.enum(["approve", "reject", "changes"]), comment: z.string().trim().max(4000).optional() }).strict();
export const addTaskInput = z.object({
  agent: z.enum(SPECIALISTS),
  title: z.string().trim().min(3).max(160),
  instructions: z.string().trim().min(10).max(4000),
  dependsOn: z.array(z.string().min(1).max(40)).max(10).optional(),
  requiresApproval: z.boolean().optional(),
}).strict();
export const taskActionInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("retry") }).strict(),
  z.object({ action: z.literal("complete"), output: z.string().trim().min(1).max(40_000) }).strict(),
]);

/** Engine deps for API-triggered work (real providers, full site digest). */
export const liveDeps: EngineDeps = {};
