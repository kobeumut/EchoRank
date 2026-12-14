// Structured messages between the engine and the agents. Every model answer must end with one JSON object; it is
// validated here (zod) before anything touches the database, so a hallucinated action, agent or task key is rejected
// and the agent is asked once to repair its answer. Text-only on purpose: the same protocol works over API keys and
// over the claude / codex / agy CLIs, which have no portable tool-calling interface.
import { z } from "zod";
import { SPECIALISTS } from "./agents";

const key = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "lowercase letters, digits, - and _");
const specialist = z.enum(SPECIALISTS);
const title = z.string().trim().min(3).max(160);
const instructions = z.string().trim().min(10).max(4000);

export const planTask = z.object({
  key,
  agent: specialist,
  title,
  instructions,
  dependsOn: z.array(key).max(10).default([]),
  requiresApproval: z.boolean().optional(),
});

export const planSchema = z.object({
  summary: z.string().trim().min(10).max(2000),
  facts: z.array(z.string().trim().min(1).max(400)).max(20).default([]),
  assumptions: z.array(z.string().trim().min(1).max(400)).max(20).default([]),
  tasks: z.array(planTask).min(1).max(40),
});
export type Plan = z.infer<typeof planSchema>;
export type PlanTask = z.infer<typeof planTask>;

const summary = z.string().trim().min(3).max(600);
const output = z.string().trim().min(1).max(40_000);

export const decisionSchema = z.discriminatedUnion("action", [
  /** The agent did the work itself. */
  z.object({ action: z.literal("complete"), summary, output }),
  /** The whole task belongs to another specialist (OpenAI Agents SDK style handoff: ownership moves). */
  z.object({ action: z.literal("handoff"), to: specialist, reason: z.string().trim().min(3).max(600), note: z.string().trim().max(2000).optional() }),
  /** The agent needs inputs from other specialists first; it resumes with their outputs (orchestrator-workers). */
  z.object({
    action: z.literal("delegate"),
    reason: z.string().trim().min(3).max(600),
    subtasks: z.array(z.object({ agent: specialist, title, instructions })).min(1).max(5),
  }),
  /** Reviewer verdict on an input task (evaluator-optimizer loop): the target is reworked, then reviewed again. */
  z.object({
    action: z.literal("request_changes"),
    target: key,
    feedback: z.array(z.string().trim().min(3).max(600)).min(1).max(15),
    summary,
    output,
  }),
  /** Blocked on information only a human has. */
  z.object({ action: z.literal("ask_human"), question: z.string().trim().min(5).max(1000) }),
  z.object({ action: z.literal("fail"), reason: z.string().trim().min(3).max(1000) }),
]);
export type Decision = z.infer<typeof decisionSchema>;

export const finalReportSchema = z.object({ summary: z.string().trim().min(10).max(20_000) });

/** Last balanced top-level `{...}` in the text (fenced or not); models often explain before the JSON. */
export function extractJson(text: string): unknown {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(m[1]);
  candidates.push(text);
  for (const candidate of candidates.reverse()) {
    const objects = balancedObjects(candidate);
    for (const obj of objects.reverse()) {
      try { return JSON.parse(obj); } catch { /* try the previous one */ }
    }
  }
  throw new ProtocolError("No JSON object found in the answer");
}

function balancedObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === "\"") inString = false;
      continue;
    }
    if (c === "\"" && depth > 0) inString = true;
    else if (c === "{") { if (depth === 0) start = i; depth++; }
    else if (c === "}" && depth > 0) { depth--; if (depth === 0) out.push(text.slice(start, i + 1)); }
  }
  return out;
}

export class ProtocolError extends Error {}

/** Short, model-readable list of what was wrong (fed back in the repair prompt). */
export function describeIssues(error: unknown): string {
  if (error instanceof z.ZodError) return error.issues.slice(0, 8).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
  return error instanceof Error ? error.message : "invalid answer";
}

export function parsePlan(text: string, maxTasks: number): Plan {
  const plan = planSchema.parse(extractJson(text));
  validatePlanGraph(plan.tasks, maxTasks);
  return plan;
}

/** Unique keys, known dependencies, no cycles, within the run's task budget. */
export function validatePlanGraph(tasks: PlanTask[], maxTasks: number) {
  if (tasks.length > maxTasks) throw new ProtocolError(`The plan has ${tasks.length} tasks; the limit is ${maxTasks}. Merge related work.`);
  const keys = new Set<string>();
  for (const t of tasks) {
    if (keys.has(t.key)) throw new ProtocolError(`Duplicate task key "${t.key}"`);
    keys.add(t.key);
  }
  for (const t of tasks) for (const dep of t.dependsOn) {
    if (!keys.has(dep)) throw new ProtocolError(`Task "${t.key}" depends on unknown task "${dep}"`);
    if (dep === t.key) throw new ProtocolError(`Task "${t.key}" depends on itself`);
  }
  const state = new Map<string, 1 | 2>();
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const visit = (k: string) => {
    if (state.get(k) === 2) return;
    if (state.get(k) === 1) throw new ProtocolError(`Dependency cycle through "${k}"`);
    state.set(k, 1);
    for (const dep of byKey.get(k)!.dependsOn) visit(dep);
    state.set(k, 2);
  };
  for (const t of tasks) visit(t.key);
}

export function parseDecision(text: string): Decision {
  return decisionSchema.parse(extractJson(text));
}
