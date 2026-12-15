// Marketing Hub orchestration engine (docs/marketing-hub.md). A code-driven DAG executor with LLM decisions inside
// schema-validated, budgeted bounds — no n8n, no external queue:
//   - the orchestrator plans a task graph (orchestrator-workers); a plan approval gate may pause it
//   - each specialist either completes its task, hands it off (ownership moves), delegates sub-tasks and resumes
//     with their outputs, requests changes on an input (evaluator-optimizer), asks a human, or fails
//   - every step is one short DB transition: a worker claims work with a compare-and-set update (works on SQLite and
//     Postgres), runs one LLM call outside any transaction, and writes the result only if it still holds the claim
//     (`attempts` doubles as the lease token, so a reclaimed zombie worker cannot overwrite newer results)
//   - human gates never keep a process waiting: the task is parked in `waiting_approval` and the decision API makes it
//     ready again with the decision as feedback (durable resume at step boundaries)
//   - hard caps in code: max tasks, delegation depth, revisions, handoff chain and LLM calls per run
import { Prisma, type MarketingRun, type MarketingTask, type Site } from "@prisma/client";
import { prisma } from "../db";
import { DEFAULT_LOCALE, type Locale } from "../i18n/config";
import { serverT } from "../i18n/request";
import { createNotification, siteBaseUrl } from "../notifications";
import { buildSiteContext } from "../services/site-context";
import { siteLocale } from "../services/sites";
import { getCliModels } from "../services/app-settings";
import type { AgentId, SpecialistId } from "./agents";
import { marketingTimeoutMs, providerLlm, type CallContext, type MarketingLlm } from "./llm";
import { describeIssues, finalReportSchema, extractJson, parseDecision, parsePlan, ProtocolError, type Decision, type Plan } from "./protocol";
import { clip, finalPrompt, planPrompt, PROMPT_VERSION, repairPrompt, taskPrompt, type BrandContext, type Feedback, type TaskInput } from "./prompts";
import { readMarketingSettings, type MarketingLimits, type MarketingSettings } from "./settings";
import { VISUAL_REPORT_SKILL_VERSION, visualReportPrompt, visualReportSchema, type StoredVisualReport } from "./visual-report";

export const RUN_ACTIVE = ["planning", "waiting_approval", "running"] as const;
export const TASK_TERMINAL = ["completed", "failed", "skipped", "cancelled"] as const;
const TERMINAL = new Set<string>(TASK_TERMINAL);
/** A claim outlives one call plus its repair round at the full timeout, plus slack. */
const leaseMs = () => 2 * marketingTimeoutMs() + 2 * 60_000;
const MAX_ATTEMPTS = 3;
const MAX_HANDOFFS = 2;
const RETRY_BASE_MS = 30_000;

export type RunOptions = MarketingLimits & {
  transport: MarketingSettings["transport"];
  models: MarketingSettings["models"];
  locale: Locale;
  promptVersion: string;
  /** maxLlmCalls as first granted; a budget approval adds this much again. */
  budgetStep: number;
};
export type Handoff = { from: string; to: string; reason: string; note?: string; at: string };
type Ledger = { summary?: string; facts?: string[]; assumptions?: string[]; planFeedback?: string[] };

export type EngineDeps = {
  /** Model access; defaults to the provider router over the run's transport. */
  llm?: (run: MarketingRun, options: RunOptions) => MarketingLlm | Promise<MarketingLlm>;
  now?: () => Date;
  /** Tests skip the SEO/GEO digest (it reads many tables). */
  siteDigest?: boolean;
};

const nowOf = (deps: EngineDeps) => (deps.now ? deps.now() : new Date());
const json = (value: unknown) => value as Prisma.InputJsonValue;
const arr = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

export function runOptions(run: Pick<MarketingRun, "options">): RunOptions {
  return run.options as unknown as RunOptions;
}

async function llmFor(run: MarketingRun, deps: EngineDeps): Promise<MarketingLlm> {
  const options = runOptions(run);
  if (deps.llm) return deps.llm(run, options);
  return providerLlm({ transport: options.transport, models: options.models }, await getCliModels());
}

export async function logEvent(runId: string, type: string, e: { taskId?: string | null; from?: string | null; to?: string | null; message?: string | null; payload?: unknown } = {}, tx: Prisma.TransactionClient = prisma) {
  await tx.marketingEvent.create({
    data: { runId, type, taskId: e.taskId ?? null, fromAgent: e.from ?? null, toAgent: e.to ?? null, message: e.message?.slice(0, 2000) ?? null, payload: e.payload === undefined ? undefined : json(e.payload) },
  });
}

/** The JSON handoff record of the Marketing Hub design (docs/marketing-hub.md). */
function handoffRecord(run: Pick<MarketingRun, "siteId">, task: Pick<MarketingTask, "id" | "dependsOn">, status: string, approvalId: string | null = null) {
  return { brand_id: run.siteId, task_id: task.id, input_refs: arr<string>(task.dependsOn), output_ref: status === "completed" || status === "waiting_approval" ? task.id : null, status, approval_id: approvalId };
}

// ---- creation ----

export type CreateRunInput = {
  goal: string;
  mode?: "orchestrate" | "direct";
  entryAgent?: SpecialistId | null;
  approvePlan?: boolean;
  limits?: Partial<MarketingLimits>;
};

export async function createRun(site: Site, input: CreateRunInput) {
  const settings = readMarketingSettings(site.settings);
  const limits = { ...settings.limits, ...input.limits, ...(input.approvePlan === undefined ? {} : { approvePlan: input.approvePlan }) };
  const options: RunOptions = { ...limits, transport: settings.transport, models: settings.models, locale: siteLocale(site), promptVersion: PROMPT_VERSION, budgetStep: limits.maxLlmCalls };
  const direct = input.mode === "direct" && input.entryAgent;
  return prisma.$transaction(async (tx) => {
    const run = await tx.marketingRun.create({
      data: { siteId: site.id, goal: input.goal, mode: input.mode ?? "orchestrate", entryAgent: input.entryAgent ?? null, status: direct ? "running" : "planning", options: json(options) },
    });
    await logEvent(run.id, "run_created", { message: input.goal, payload: { mode: input.mode ?? "orchestrate", entryAgent: input.entryAgent ?? null } }, tx);
    if (direct) {
      await tx.marketingTask.create({
        data: { runId: run.id, key: "task", agent: input.entryAgent!, title: clip(input.goal.split("\n")[0], 150), instructions: input.goal, status: "ready" },
      });
    }
    return run;
  });
}

// ---- context ----

async function brandContext(run: MarketingRun, deps: EngineDeps): Promise<BrandContext> {
  const site = await prisma.site.findUniqueOrThrow({ where: { id: run.siteId } });
  const settings = readMarketingSettings(site.settings);
  const ctx: BrandContext = { siteTitle: site.title, siteUrl: site.url, settings };
  if (settings.includeProducts) {
    const products = await prisma.product.findMany({
      where: { siteId: site.id, status: "active" }, take: 25, orderBy: { lastCheckedAt: { sort: "desc", nulls: "last" } },
      select: { name: true, brand: true, kind: true, sizeValue: true, sizeUnit: true, url: true },
    });
    if (products.length) ctx.products = products.map((p) => `- ${p.name}${p.brand ? ` (${p.brand})` : ""} · ${p.kind}${p.sizeValue ? ` · ${p.sizeValue}${p.sizeUnit ?? ""}` : ""} · ${p.url}`).join("\n");
  }
  if (settings.includeSiteContext && deps.siteDigest !== false) {
    try { ctx.siteDigest = clip((await buildSiteContext(site.id, runOptions(run).locale)).markdown, 8000); } catch { /* digest is optional */ }
  }
  return ctx;
}

// ---- budget ----

/** Reserves one LLM call; false when the run's budget is used up (then a budget approval pauses the run). */
async function reserveCall(run: MarketingRun, opts: { force?: boolean } = {}) {
  const max = runOptions(run).maxLlmCalls;
  const res = await prisma.marketingRun.updateMany({ where: { id: run.id, ...(opts.force ? {} : { llmCalls: { lt: max } }) }, data: { llmCalls: { increment: 1 } } });
  if (res.count) return true;
  await prisma.$transaction(async (tx) => {
    const pending = await tx.marketingApproval.findFirst({ where: { runId: run.id, kind: "budget", status: "pending" } });
    if (!pending) {
      const t = serverT(runOptions(run).locale);
      await tx.marketingApproval.create({ data: { runId: run.id, kind: "budget", question: t("marketing.approval.budgetQuestion", { used: max, more: runOptions(run).budgetStep }) } });
      await logEvent(run.id, "budget", { message: `LLM call budget of ${max} used up` }, tx);
    }
    await tx.marketingRun.updateMany({ where: { id: run.id, status: { in: ["running", "planning"] } }, data: { status: "waiting_approval" } });
  });
  return false;
}

/** One model call with one repair round for unusable answers. `parse` throws to reject an answer. */
async function callStructured<T>(run: MarketingRun, deps: EngineDeps, agent: AgentId, prompt: string, parse: (text: string) => T, opts: { force?: boolean; context?: CallContext } = {}): Promise<{ value: T; modelId: string } | "budget"> {
  const llm = await llmFor(run, deps);
  if (!(await reserveCall(run, opts))) return "budget";
  const first = await llm.complete(agent, prompt, opts.context);
  try {
    return { value: parse(first.text), modelId: first.modelId };
  } catch (error) {
    if (!(await reserveCall(run, opts))) return "budget";
    const second = await llm.complete(agent, repairPrompt(prompt, first.text, describeIssues(error)), opts.context);
    return { value: parse(second.text), modelId: second.modelId };
  }
}

// ---- promotion (pending -> ready, waiting_children -> ready, blocked -> skipped) ----

export async function promote(runId: string) {
  const tasks = await prisma.marketingTask.findMany({ where: { runId }, select: { id: true, status: true, dependsOn: true, parentId: true } });
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of tasks) {
    if (t.status === "pending") {
      const deps = arr<string>(t.dependsOn).map((id) => byId.get(id)).filter(Boolean) as typeof tasks;
      if (deps.some((d) => d.status === "failed" || d.status === "skipped" || d.status === "cancelled")) {
        await prisma.marketingTask.updateMany({ where: { id: t.id, status: "pending" }, data: { status: "skipped", error: "A task it depends on did not complete" } });
      } else if (deps.every((d) => d.status === "completed")) {
        await prisma.marketingTask.updateMany({ where: { id: t.id, status: "pending" }, data: { status: "ready" } });
      }
    } else if (t.status === "waiting_children") {
      const children = tasks.filter((c) => c.parentId === t.id);
      if (children.every((c) => TERMINAL.has(c.status))) await prisma.marketingTask.updateMany({ where: { id: t.id, status: "waiting_children" }, data: { status: "ready" } });
    }
  }
}

/** Skipping can cascade; a few passes settle any chain the plan limits allow. */
async function settle(runId: string) {
  for (let i = 0; i < 4; i++) await promote(runId);
}

// ---- planning ----

async function planRun(run: MarketingRun, deps: EngineDeps) {
  const options = runOptions(run);
  const ledger = (run.ledger ?? {}) as Ledger;
  const ctx = await brandContext(run, deps);
  const maxTasks = run.mode === "direct" ? 1 : options.maxTasks;
  const goal = ledger.planFeedback?.length ? `${run.goal}\n\nFeedback on the previous plan (address it):\n${ledger.planFeedback.map((f) => `- ${f}`).join("\n")}` : run.goal;
  const result = await callStructured(run, deps, "orchestrator", planPrompt(ctx, goal, { maxTasks, maxDepth: options.maxDepth }, options.locale), (text) => parsePlan(text, maxTasks));
  if (result === "budget") return;
  const plan: Plan = result.value;
  const approve = options.approvePlan && run.mode !== "direct";
  await prisma.$transaction(async (tx) => {
    const fresh = await tx.marketingRun.findUniqueOrThrow({ where: { id: run.id } });
    if (fresh.status !== "planning") return; // cancelled meanwhile
    await tx.marketingTask.deleteMany({ where: { runId: run.id } });
    const ids = new Map<string, string>();
    for (const t of plan.tasks) {
      const created = await tx.marketingTask.create({
        data: { runId: run.id, key: t.key, agent: t.agent, title: t.title, instructions: t.instructions, requiresApproval: t.requiresApproval ?? false, status: "pending" },
      });
      ids.set(t.key, created.id);
    }
    for (const t of plan.tasks) {
      if (t.dependsOn.length) await tx.marketingTask.update({ where: { id: ids.get(t.key)! }, data: { dependsOn: json(t.dependsOn.map((k) => ids.get(k)!)) } });
    }
    await tx.marketingRun.update({
      where: { id: run.id },
      data: { ledger: json({ ...ledger, summary: plan.summary, facts: plan.facts, assumptions: plan.assumptions }), status: approve ? "waiting_approval" : "running", leaseUntil: null },
    });
    await logEvent(run.id, "planned", { from: "orchestrator", message: plan.summary, payload: { model: result.modelId, tasks: plan.tasks.map((t) => ({ key: t.key, agent: t.agent, dependsOn: t.dependsOn })) } }, tx);
    if (approve) {
      const t = serverT(options.locale);
      const approval = await tx.marketingApproval.create({ data: { runId: run.id, kind: "plan", question: t("marketing.approval.planQuestion", { count: plan.tasks.length }) } });
      await logEvent(run.id, "approval_requested", { from: "orchestrator", payload: { kind: "plan", approval_id: approval.id } }, tx);
    }
  });
  if (!approve) await settle(run.id);
}

// ---- task execution ----

type Claimed = MarketingTask & { run: MarketingRun };

function capabilities(task: MarketingTask, all: MarketingTask[], options: RunOptions) {
  const handoffs = arr<Handoff>(task.handoffs);
  const depIds = new Set(arr<string>(task.dependsOn));
  return {
    delegate: task.depth < options.maxDepth && all.length < options.maxTasks,
    handoff: handoffs.length < MAX_HANDOFFS,
    reviewTargets: task.agent === "quality" ? all.filter((t) => depIds.has(t.id) && t.status === "completed" && t.agent !== "quality").map((t) => t.key) : [],
    delegateRoom: Math.max(0, options.maxTasks - all.length),
    chain: [...handoffs.map((h) => h.from), task.agent],
  };
}

/** Semantic checks the schema cannot express; a violation goes back to the model in the repair round. */
function checkDecision(d: Decision, task: MarketingTask, can: ReturnType<typeof capabilities>) {
  if (d.action === "handoff") {
    if (!can.handoff) throw new ProtocolError("Handoff is not allowed for this task any more: complete it yourself");
    if (d.to === task.agent || can.chain.includes(d.to)) throw new ProtocolError(`The task already passed through ${d.to}: complete it yourself or choose another specialist`);
  }
  if (d.action === "delegate") {
    if (!can.delegate) throw new ProtocolError("Delegation is not allowed at this depth or the task budget is used up: complete the task yourself");
    if (d.subtasks.length > can.delegateRoom) throw new ProtocolError(`At most ${can.delegateRoom} sub-tasks fit in the remaining budget`);
  }
  if (d.action === "request_changes" && !can.reviewTargets.includes(d.target)) {
    throw new ProtocolError(`request_changes target must be one of: ${can.reviewTargets.join(", ") || "(none, complete the review instead)"}`);
  }
  return d;
}

const toInput = (t: MarketingTask): TaskInput => ({ key: t.key, agent: t.agent, title: t.title, summary: t.outputSummary, output: t.output });

async function executeTask(claimed: Claimed, deps: EngineDeps) {
  const { run } = claimed;
  const options = runOptions(run);
  const all = await prisma.marketingTask.findMany({ where: { runId: run.id }, orderBy: { createdAt: "asc" } });
  const task = all.find((t) => t.id === claimed.id)!;
  const depIds = new Set(arr<string>(task.dependsOn));
  const can = capabilities(task, all, options);
  const ctx = await brandContext(run, deps);
  const children = all.filter((t) => t.parentId === task.id);
  const prompt = taskPrompt(ctx, {
    agent: task.agent as AgentId,
    goal: run.goal,
    planSummary: ((run.ledger ?? {}) as Ledger).summary,
    task,
    inputs: all.filter((t) => depIds.has(t.id) && t.status === "completed").map(toInput),
    children: children.map((c) => ({ ...toInput(c), summary: c.status === "completed" ? c.outputSummary : `${c.status}: ${c.error ?? ""}` })),
    feedback: arr<Feedback>(task.feedback),
    handoffs: arr<Handoff>(task.handoffs),
    previousOutput: task.output,
    can,
  }, options.locale);

  let result: Awaited<ReturnType<typeof callStructured<Decision>>>;
  try {
    result = await callStructured(run, deps, task.agent as AgentId, prompt, (text) => checkDecision(parseDecision(text), task, can), { context: { attempt: claimed.attempts, lastError: task.error } });
  } catch (error) {
    await failAttempt(claimed, error, deps);
    return;
  }
  if (result === "budget") {
    await prisma.marketingTask.updateMany({ where: { id: task.id, status: "running", attempts: claimed.attempts }, data: { status: "ready", leaseUntil: null, attempts: { decrement: 1 } } });
    return;
  }
  await applyDecision(claimed, task, all, result.value, result.modelId, options, deps);
  await settle(run.id);
}

async function failAttempt(claimed: Claimed, error: unknown, deps: EngineDeps) {
  const message = describeIssues(error).slice(0, 500);
  const final = claimed.attempts >= MAX_ATTEMPTS;
  const res = await prisma.marketingTask.updateMany({
    where: { id: claimed.id, status: "running", attempts: claimed.attempts },
    data: final
      ? { status: "failed", error: message, leaseUntil: null, finishedAt: nowOf(deps) }
      : { status: "ready", error: message, leaseUntil: null, notBefore: new Date(nowOf(deps).getTime() + RETRY_BASE_MS * 2 ** (claimed.attempts - 1)) },
  });
  if (!res.count) return;
  await logEvent(claimed.runId, final ? "failed" : "retry", { taskId: claimed.id, from: claimed.agent, message });
  if (final) await settle(claimed.runId);
}

function uniqueKey(base: string, taken: Set<string>) {
  const stem = base.slice(0, 34);
  for (let i = 1; ; i++) {
    const key = `${stem}-${i}`;
    if (!taken.has(key)) { taken.add(key); return key; }
  }
}

async function applyDecision(claimed: Claimed, task: MarketingTask, all: MarketingTask[], d: Decision, modelId: string, options: RunOptions, deps: EngineDeps) {
  const run = claimed.run;
  const now = nowOf(deps);
  const t = serverT(options.locale);
  await prisma.$transaction(async (tx) => {
    // Lease check: only the worker that still owns this attempt may write.
    const own = await tx.marketingTask.updateMany({ where: { id: task.id, status: "running", attempts: claimed.attempts }, data: { leaseUntil: null, modelId } });
    if (!own.count) return;
    switch (d.action) {
      case "complete": {
        if (task.requiresApproval) {
          const approval = await tx.marketingApproval.create({ data: { runId: run.id, taskId: task.id, kind: "output", question: t("marketing.approval.outputQuestion", { title: task.title }) } });
          await tx.marketingTask.update({ where: { id: task.id }, data: { status: "waiting_approval", output: d.output, outputSummary: d.summary, error: null } });
          await logEvent(run.id, "approval_requested", { taskId: task.id, from: task.agent, message: d.summary, payload: handoffRecord(run, task, "waiting_approval", approval.id) }, tx);
        } else {
          await tx.marketingTask.update({ where: { id: task.id }, data: { status: "completed", output: d.output, outputSummary: d.summary, error: null, finishedAt: now } });
          await logEvent(run.id, "completed", { taskId: task.id, from: task.agent, message: d.summary, payload: handoffRecord(run, task, "completed") }, tx);
        }
        break;
      }
      case "handoff": {
        const handoffs = [...arr<Handoff>(task.handoffs), { from: task.agent, to: d.to, reason: d.reason, note: d.note, at: now.toISOString() }];
        await tx.marketingTask.update({ where: { id: task.id }, data: { status: "ready", agent: d.to, handoffs: json(handoffs), notBefore: null } });
        await logEvent(run.id, "handoff", { taskId: task.id, from: task.agent, to: d.to, message: d.reason, payload: handoffRecord(run, task, "handed_off") }, tx);
        break;
      }
      case "delegate": {
        const taken = new Set(all.map((x) => x.key));
        const created = [];
        for (const s of d.subtasks) {
          const child = await tx.marketingTask.create({
            data: { runId: run.id, parentId: task.id, key: uniqueKey(task.key, taken), agent: s.agent, title: s.title, instructions: s.instructions, depth: task.depth + 1, status: "ready" },
          });
          created.push({ id: child.id, key: child.key, agent: child.agent });
        }
        await tx.marketingTask.update({ where: { id: task.id }, data: { status: "waiting_children" } });
        await logEvent(run.id, "delegated", { taskId: task.id, from: task.agent, to: [...new Set(created.map((c) => c.agent))].join(","), message: d.reason, payload: { ...handoffRecord(run, task, "waiting_children"), children: created } }, tx);
        break;
      }
      case "request_changes": {
        const target = all.find((x) => x.key === d.target)!;
        const canRevise = target.revisions < options.maxRevisions;
        if (canRevise) {
          const feedback = [...arr<Feedback>(target.feedback), ...d.feedback.map((text) => ({ from: task.agent, text, at: now.toISOString() }))];
          await tx.marketingTask.update({ where: { id: target.id }, data: { status: "ready", revisions: { increment: 1 }, feedback: json(feedback), finishedAt: null } });
          // The reviewer runs again once the target is completed again.
          await tx.marketingTask.update({ where: { id: task.id }, data: { status: "pending", output: d.output, outputSummary: d.summary } });
          await logEvent(run.id, "review", { taskId: task.id, from: task.agent, to: target.agent, message: d.summary, payload: { target: target.id, feedback: d.feedback, revision: target.revisions + 1 } }, tx);
        } else {
          // Out of revision rounds: a human decides whether the reviewed work can go out.
          const approval = await tx.marketingApproval.create({ data: { runId: run.id, taskId: task.id, kind: "output", question: t("marketing.approval.reviewQuestion", { title: target.title }) } });
          await tx.marketingTask.update({ where: { id: task.id }, data: { status: "waiting_approval", output: d.output, outputSummary: d.summary } });
          await logEvent(run.id, "approval_requested", { taskId: task.id, from: task.agent, message: d.summary, payload: { ...handoffRecord(run, task, "waiting_approval", approval.id), unresolved: d.feedback } }, tx);
        }
        break;
      }
      case "ask_human": {
        const approval = await tx.marketingApproval.create({ data: { runId: run.id, taskId: task.id, kind: "input", question: d.question } });
        await tx.marketingTask.update({ where: { id: task.id }, data: { status: "waiting_approval" } });
        await logEvent(run.id, "approval_requested", { taskId: task.id, from: task.agent, message: d.question, payload: { kind: "input", approval_id: approval.id } }, tx);
        break;
      }
      case "fail": {
        await tx.marketingTask.update({ where: { id: task.id }, data: { status: "failed", error: d.reason, finishedAt: now } });
        await logEvent(run.id, "failed", { taskId: task.id, from: task.agent, message: d.reason }, tx);
        break;
      }
    }
  });
}

// ---- finalize ----

async function finalizeRun(run: MarketingRun, deps: EngineDeps) {
  const options = runOptions(run);
  const tasks = await prisma.marketingTask.findMany({ where: { runId: run.id }, orderBy: { createdAt: "asc" } });
  const completed = tasks.filter((t) => t.status === "completed");
  const status = completed.length ? "completed" : "failed";
  // Human decisions are part of the record: without them the report cannot tell an approved brief from an unreviewed one.
  const approvals = await prisma.marketingApproval.findMany({ where: { runId: run.id, taskId: { not: null }, status: { not: "pending" } }, orderBy: { createdAt: "asc" } });
  const decided = (taskId: string) => approvals.filter((a) => a.taskId === taskId).map((a) => `${a.kind} ${a.status} by a human${a.comment ? ` ("${clip(a.comment, 120)}")` : ""}`).join("; ");
  let summary: string;
  try {
    const result = await callStructured(run, deps, "orchestrator",
      finalPrompt(run.goal, ((run.ledger ?? {}) as Ledger).summary ?? null, tasks.map((t) => ({ ...toInput(t), status: [t.status, decided(t.id)].filter(Boolean).join("; ") })), options.locale),
      (text) => finalReportSchema.parse(extractJson(text)).summary, { force: true });
    summary = result === "budget" ? fallbackSummary(tasks) : result.value;
  } catch {
    summary = fallbackSummary(tasks);
  }
  const now = nowOf(deps);
  const done = await prisma.marketingRun.updateMany({ where: { id: run.id, status: "running" }, data: { status, summary, visualReport: Prisma.DbNull, finishedAt: now, leaseUntil: null } });
  if (!done.count) return;
  await logEvent(run.id, "finished", { from: "orchestrator", message: status, payload: { completed: completed.length, total: tasks.length } });
  const site = await prisma.site.findUnique({ where: { id: run.siteId } });
  if (site) {
    const t = serverT(options.locale ?? DEFAULT_LOCALE);
    await createNotification(site, {
      kind: "marketing", severity: status === "completed" ? "info" : "major",
      title: t(status === "completed" ? "marketing.notify.completed" : "marketing.notify.failed", { goal: clip(run.goal, 80) }),
      body: clip(summary, 1500), link: `${siteBaseUrl(site)}/sites/${site.id}/marketing?run=${run.id}`, dedupKey: `marketing:${run.id}`, now,
    }).catch(() => null);
  }
}

/**
 * Applies the visual report skill to a finished run: the orchestrator turns the final report and task results into
 * chart data, stored on the run. Counts against the run's LLM budget but never pauses the run (it is already finished).
 * Returns null when the run has no final report yet.
 */
export async function generateVisualReport(runId: string, deps: EngineDeps = {}): Promise<StoredVisualReport | null> {
  const run = await prisma.marketingRun.findUnique({ where: { id: runId } });
  if (!run?.summary) return null;
  const tasks = await prisma.marketingTask.findMany({ where: { runId }, orderBy: { createdAt: "asc" } });
  const prompt = visualReportPrompt(run.goal, run.summary, tasks.map((t) => ({ ...toInput(t), status: t.status })), runOptions(run).locale ?? DEFAULT_LOCALE);
  const result = await callStructured(run, deps, "orchestrator", prompt, (text) => visualReportSchema.parse(extractJson(text)), { force: true });
  if (result === "budget") return null; // unreachable with force; keeps the types honest
  const stored: StoredVisualReport = { ...result.value, generatedAt: nowOf(deps).toISOString(), modelId: result.modelId, skill: VISUAL_REPORT_SKILL_VERSION };
  await prisma.marketingRun.update({ where: { id: runId }, data: { visualReport: json(stored) } });
  await logEvent(runId, "visual_report", { from: "orchestrator", message: stored.headline, payload: { model: result.modelId, skill: VISUAL_REPORT_SKILL_VERSION } });
  return stored;
}

function fallbackSummary(tasks: MarketingTask[]) {
  return tasks.map((t) => `- **[${t.key}] ${t.title}** (${t.agent}, ${t.status}): ${t.outputSummary ?? t.error ?? "-"}`).join("\n");
}

// ---- scheduler step ----

export type StepResult = { kind: "plan" | "task" | "finalize" | "idle"; runId?: string; taskId?: string };

/** Releases claims whose worker died (lease expired) so the work is picked up again. */
export async function recoverLeases(now: Date) {
  await prisma.marketingTask.updateMany({ where: { status: "running", leaseUntil: { lt: now } }, data: { status: "ready", leaseUntil: null } });
  await prisma.marketingRun.updateMany({ where: { status: { in: ["planning", "running"] }, leaseUntil: { lt: now } }, data: { leaseUntil: null } });
}

/**
 * Does one unit of work across all runs (or only `runId`): plan a run, execute one ready task, or finalize a finished
 * run. Safe to call from several workers at once: every claim is a conditional update.
 */
export async function step(deps: EngineDeps = {}, opts: { runId?: string } = {}): Promise<StepResult> {
  const now = nowOf(deps);
  await recoverLeases(now);
  const scope = opts.runId ? { id: opts.runId } : {};
  const lease = new Date(now.getTime() + leaseMs());

  // 1. planning
  const planning = await prisma.marketingRun.findMany({ where: { ...scope, status: "planning", leaseUntil: null }, orderBy: { createdAt: "asc" }, take: 5 });
  for (const run of planning) {
    const claim = await prisma.marketingRun.updateMany({ where: { id: run.id, status: "planning", leaseUntil: null }, data: { leaseUntil: lease } });
    if (!claim.count) continue;
    try {
      await planRun(run, deps);
    } catch (error) {
      await prisma.marketingRun.updateMany({ where: { id: run.id, status: "planning" }, data: { status: "failed", error: describeIssues(error).slice(0, 500), leaseUntil: null, finishedAt: nowOf(deps) } });
      await logEvent(run.id, "failed", { from: "orchestrator", message: `Planning failed: ${describeIssues(error)}` });
    } finally {
      await prisma.marketingRun.updateMany({ where: { id: run.id, leaseUntil: lease }, data: { leaseUntil: null } });
    }
    return { kind: "plan", runId: run.id };
  }

  // 2. one ready task of a running run
  const running = await prisma.marketingRun.findMany({ where: { ...scope, status: "running" }, select: { id: true } });
  for (const r of running) await promote(r.id);
  const candidates = await prisma.marketingTask.findMany({
    where: { status: "ready", run: { ...scope, status: "running" }, OR: [{ notBefore: null }, { notBefore: { lte: now } }] },
    orderBy: [{ depth: "desc" }, { createdAt: "asc" }], take: 10, include: { run: true },
  });
  for (const c of candidates) {
    const claim = await prisma.marketingTask.updateMany({
      where: { id: c.id, status: "ready" },
      data: { status: "running", attempts: { increment: 1 }, leaseUntil: lease, startedAt: c.startedAt ?? now },
    });
    if (!claim.count) continue;
    const claimed = { ...c, attempts: c.attempts + 1, status: "running" };
    await logEvent(c.runId, "task_started", { taskId: c.id, from: c.agent, message: c.title });
    await executeTask(claimed, deps);
    return { kind: "task", runId: c.runId, taskId: c.id };
  }

  // 3. finished runs
  for (const r of running) {
    const open = await prisma.marketingTask.count({ where: { runId: r.id, status: { notIn: [...TASK_TERMINAL] } } });
    const pendingApprovals = await prisma.marketingApproval.count({ where: { runId: r.id, status: "pending" } });
    if (open || pendingApprovals) continue;
    const claim = await prisma.marketingRun.updateMany({ where: { id: r.id, status: "running", leaseUntil: null }, data: { leaseUntil: lease } });
    if (!claim.count) continue;
    const run = await prisma.marketingRun.findUniqueOrThrow({ where: { id: r.id } });
    await finalizeRun(run, deps);
    return { kind: "finalize", runId: r.id };
  }
  return { kind: "idle" };
}

/** Steps until idle or `maxSteps`; used by the CLI and the dashboard's "run now". */
export async function drain(deps: EngineDeps = {}, opts: { runId?: string; maxSteps?: number; deadline?: number } = {}) {
  const results: StepResult[] = [];
  for (let i = 0; i < (opts.maxSteps ?? 100); i++) {
    if (opts.deadline && Date.now() > opts.deadline) break;
    const r = await step(deps, opts);
    if (r.kind === "idle") break;
    results.push(r);
  }
  return results;
}

// ---- human decisions ----

export type Decide = { decision: "approve" | "reject" | "changes"; comment?: string };

export async function decideApproval(runId: string, approvalId: string, input: Decide, deps: EngineDeps = {}) {
  const now = nowOf(deps);
  const out = await prisma.$transaction(async (tx) => {
    const approval = await tx.marketingApproval.findFirst({ where: { id: approvalId, runId } });
    if (!approval) return { error: "not_found" as const };
    const claimed = await tx.marketingApproval.updateMany({
      where: { id: approval.id, status: "pending" },
      data: { status: input.decision === "approve" ? "approved" : input.decision === "reject" ? "rejected" : "changes_requested", comment: input.comment ?? null, decidedAt: now },
    });
    if (!claimed.count) return { error: "decided" as const };
    const run = await tx.marketingRun.findUniqueOrThrow({ where: { id: runId } });
    const comment = input.comment?.trim();
    const feedbackFrom = (task: MarketingTask, text: string) => json([...arr<Feedback>(task.feedback), { from: "human", text, at: now.toISOString() }]);

    if (approval.kind === "plan") {
      if (input.decision === "approve") await tx.marketingRun.update({ where: { id: runId }, data: { status: "running" } });
      else if (input.decision === "reject") await cancelInTx(tx, run, now, "Plan rejected");
      else {
        const ledger = (run.ledger ?? {}) as Ledger;
        await tx.marketingTask.deleteMany({ where: { runId } });
        await tx.marketingRun.update({ where: { id: runId }, data: { status: "planning", leaseUntil: null, ledger: json({ ...ledger, planFeedback: [...(ledger.planFeedback ?? []), comment || "Revise the plan"] }) } });
      }
    } else if (approval.kind === "budget") {
      if (input.decision === "reject") await cancelInTx(tx, run, now, "LLM call budget exhausted");
      else {
        const options = runOptions(run);
        const hasTasks = await tx.marketingTask.count({ where: { runId } });
        await tx.marketingRun.update({ where: { id: runId }, data: { status: hasTasks || run.mode === "direct" ? "running" : "planning", options: json({ ...options, maxLlmCalls: options.maxLlmCalls + options.budgetStep }) } });
      }
    } else if (approval.taskId) {
      const task = await tx.marketingTask.findUniqueOrThrow({ where: { id: approval.taskId } });
      if (approval.kind === "input") {
        if (input.decision === "reject") await tx.marketingTask.update({ where: { id: task.id }, data: { status: "failed", error: "The question was not answered", finishedAt: now } });
        else await tx.marketingTask.update({ where: { id: task.id }, data: { status: "ready", notBefore: null, feedback: feedbackFrom(task, `Q: ${approval.question ?? ""}\nA: ${comment || "(no answer, use your best judgement)"}`) } });
      } else if (input.decision === "approve") {
        await tx.marketingTask.update({ where: { id: task.id }, data: { status: "completed", finishedAt: now } });
      } else if (input.decision === "reject") {
        await tx.marketingTask.update({ where: { id: task.id }, data: { status: "failed", error: comment ? `Rejected: ${comment}` : "Rejected by a human", finishedAt: now } });
      } else {
        await tx.marketingTask.update({ where: { id: task.id }, data: { status: "ready", notBefore: null, revisions: { increment: 1 }, feedback: feedbackFrom(task, comment || "Revise this output") } });
      }
      if (run.status === "completed" || run.status === "failed") await tx.marketingRun.update({ where: { id: runId }, data: { status: "running", finishedAt: null } });
    }
    await logEvent(runId, "approval_decided", { taskId: approval.taskId, from: "human", message: comment ?? null, payload: { kind: approval.kind, decision: input.decision, approval_id: approval.id } }, tx);
    return { approval };
  });
  if ("error" in out) return out;
  await settle(runId);
  return out;
}

async function cancelInTx(tx: Prisma.TransactionClient, run: MarketingRun, now: Date, reason: string) {
  await tx.marketingRun.update({ where: { id: run.id }, data: { status: "cancelled", error: reason, finishedAt: now, leaseUntil: null } });
  await tx.marketingTask.updateMany({ where: { runId: run.id, status: { notIn: [...TASK_TERMINAL] } }, data: { status: "cancelled", leaseUntil: null } });
  await tx.marketingApproval.updateMany({ where: { runId: run.id, status: "pending" }, data: { status: "rejected", decidedAt: now, comment: reason } });
  await logEvent(run.id, "cancelled", { from: "human", message: reason }, tx);
}

export async function cancelRun(runId: string, deps: EngineDeps = {}) {
  return prisma.$transaction(async (tx) => {
    const run = await tx.marketingRun.findUniqueOrThrow({ where: { id: runId } });
    if (!(RUN_ACTIVE as readonly string[]).includes(run.status)) return false;
    await cancelInTx(tx, run, nowOf(deps), "Cancelled by a human");
    return true;
  });
}

/** A human adds work to a run (any status but cancelled): the run continues and is finalized again. */
export async function addTask(runId: string, input: { agent: SpecialistId; title: string; instructions: string; dependsOn?: string[]; requiresApproval?: boolean }) {
  return prisma.$transaction(async (tx) => {
    const run = await tx.marketingRun.findUniqueOrThrow({ where: { id: runId } });
    if (run.status === "cancelled" || run.status === "planning") return null;
    const existing = await tx.marketingTask.findMany({ where: { runId }, select: { id: true, key: true } });
    const ids = new Set(existing.map((t) => t.id));
    const dependsOn = (input.dependsOn ?? []).filter((id) => ids.has(id));
    const task = await tx.marketingTask.create({
      data: { runId, key: uniqueKey("manual", new Set(existing.map((t) => t.key))), agent: input.agent, title: input.title, instructions: input.instructions, dependsOn: json(dependsOn), requiresApproval: input.requiresApproval ?? false, status: "pending" },
    });
    if (run.status === "completed" || run.status === "failed") await tx.marketingRun.update({ where: { id: runId }, data: { status: "running", finishedAt: null } });
    await logEvent(runId, "note", { taskId: task.id, from: "human", to: input.agent, message: `Task added: ${input.title}` }, tx);
    return task;
  }).then(async (task) => { if (task) await settle(runId); return task; });
}

/** A human does the task instead of the agent (or replaces its output); dependants continue with this output. */
export async function completeManually(runId: string, taskId: string, output: string, deps: EngineDeps = {}) {
  const res = await prisma.marketingTask.updateMany({
    where: { id: taskId, runId, status: { in: ["pending", "ready", "failed", "skipped", "waiting_approval", "completed"] } },
    data: { status: "completed", output, outputSummary: clip(output.replace(/\s+/g, " "), 280), error: null, finishedAt: nowOf(deps), modelId: "human" },
  });
  if (!res.count) return false;
  await prisma.marketingApproval.updateMany({ where: { runId, taskId, status: "pending" }, data: { status: "approved", decidedAt: nowOf(deps), comment: "Completed manually" } });
  await logEvent(runId, "completed", { taskId, from: "human", message: "Completed manually" });
  await reopenIfFinished(runId);
  await settle(runId);
  return true;
}

/** Failed or skipped tasks (and what they blocked) get another chance. */
export async function retryTask(runId: string, taskId: string) {
  const res = await prisma.marketingTask.updateMany({ where: { id: taskId, runId, status: { in: ["failed", "skipped"] } }, data: { status: "pending", attempts: 0, error: null, notBefore: null } });
  if (!res.count) return false;
  // Tasks skipped because of this one wait for it again.
  await prisma.marketingTask.updateMany({ where: { runId, status: "skipped" }, data: { status: "pending", error: null } });
  await logEvent(runId, "retry", { taskId, from: "human", message: "Retry requested" });
  await reopenIfFinished(runId);
  await settle(runId);
  return true;
}

async function reopenIfFinished(runId: string) {
  await prisma.marketingRun.updateMany({ where: { id: runId, status: { in: ["completed", "failed"] } }, data: { status: "running", finishedAt: null } });
}


/** A run whose planning failed (e.g. no model configured yet) is planned again. */
export async function replan(runId: string) {
  const res = await prisma.marketingRun.updateMany({ where: { id: runId, status: "failed", tasks: { none: {} } }, data: { status: "planning", error: null, finishedAt: null, leaseUntil: null } });
  if (res.count) await logEvent(runId, "retry", { from: "human", message: "Planning restarted" });
  return res.count > 0;
}
