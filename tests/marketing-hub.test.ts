import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { addTask, cancelRun, completeManually, createRun, decideApproval, drain, generateVisualReport, retryTask, step, type EngineDeps } from "@/lib/marketing/engine";
import { visualReportSchema } from "@/lib/marketing/visual-report";
import type { AgentId } from "@/lib/marketing/agents";
import { extractJson, parseDecision, parsePlan, ProtocolError } from "@/lib/marketing/protocol";
import { readMarketingSettings, mergeMarketingSettings } from "@/lib/marketing/settings";
import { ProviderError } from "@/lib/visibility-providers";
import { marketingTimeoutMs, paidProviders, routeModel, type CallContext } from "@/lib/marketing/llm";

afterAll(() => prisma.$disconnect());

type Responder = (agent: AgentId, prompt: string, n: number) => string;
const fence = (v: unknown) => `Here is my answer.\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
const taskKey = (prompt: string) => /## Your task \[([^\]]+)\]/.exec(prompt)?.[1] ?? "?";
const done = (summary: string, output = `# ${summary}\n\nDeliverable.`) => fence({ action: "complete", summary, output });

function fakeDeps(respond: Responder, extra: Partial<EngineDeps> = {}) {
  const calls: { agent: AgentId; key: string; context?: CallContext }[] = [];
  const deps: EngineDeps = {
    siteDigest: false,
    llm: () => ({
      async complete(agent, prompt, context) {
        calls.push({ agent, key: taskKey(prompt), context });
        return { text: respond(agent, prompt, calls.length), modelId: `fake:${agent}` };
      },
    }),
    ...extra,
  };
  return { deps, calls };
}

async function site(settings: Record<string, unknown> = {}) {
  return prisma.site.create({
    data: {
      url: `https://mh-${Math.random().toString(36).slice(2)}.example.com`, title: "Derma Brand",
      settings: { marketing: { brand: { voice: "Warm, expert", approvedClaims: ["Dermatologically tested"], forbiddenClaims: ["Cures acne"] }, ...settings } },
    },
  });
}

const tasksOf = (runId: string) => prisma.marketingTask.findMany({ where: { runId }, orderBy: { createdAt: "asc" } });
const pendingApproval = (runId: string) => prisma.marketingApproval.findFirstOrThrow({ where: { runId, status: "pending" } });

describe("marketing protocol", () => {
  it("extracts the last JSON object after prose, fenced or not, with braces inside strings", () => {
    expect(extractJson('I think {"a":1} then:\n```json\n{"b":"x}{"}\n```')).toEqual({ b: "x}{" });
    expect(extractJson('Answer: {"action":"fail","reason":"no {data}"} done')).toEqual({ action: "fail", reason: "no {data}" });
    expect(() => extractJson("no json here")).toThrow(ProtocolError);
  });

  it("validates the plan graph: unknown dependency, cycle, duplicate key and the task budget", () => {
    const t = (key: string, dependsOn: string[] = []) => ({ key, agent: "copy", title: `Task ${key}`, instructions: "Write the thing well.", dependsOn });
    const plan = (tasks: unknown[]) => JSON.stringify({ summary: "A plan that works.", tasks });
    expect(parsePlan(plan([t("a"), t("b", ["a"])]), 5).tasks).toHaveLength(2);
    expect(() => parsePlan(plan([t("a", ["zzz"])]), 5)).toThrow(/unknown task/);
    expect(() => parsePlan(plan([t("a", ["b"]), t("b", ["a"])]), 5)).toThrow(/cycle/);
    expect(() => parsePlan(plan([t("a"), t("a")]), 5)).toThrow(/Duplicate/);
    expect(() => parsePlan(plan([t("a"), t("b"), t("c")]), 2)).toThrow(/limit is 2/);
  });

  it("rejects unknown actions and agents (hallucinated tools)", () => {
    expect(() => parseDecision(JSON.stringify({ action: "publish_now" }))).toThrow();
    expect(() => parseDecision(JSON.stringify({ action: "handoff", to: "ceo", reason: "boss" }))).toThrow();
  });

  it("router: long-answer timeout, fallback to the next model after a timeout, pinned models stay", () => {
    const keys = ["ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "OPENAI_API_KEY", "OPENAI_MODEL", "GEMINI_API_KEY", "GEMINI_MODEL", "MARKETING_LLM_TIMEOUT_MS"] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      Object.assign(process.env, { ANTHROPIC_API_KEY: "k", ANTHROPIC_MODEL: "claude-x", OPENAI_API_KEY: "k", OPENAI_MODEL: "gpt-x", GEMINI_API_KEY: "", GEMINI_MODEL: "" });
      const auto = { transport: "api" as const, models: {} };
      expect(routeModel("copy", auto)?.provider).toBe("chatgpt");
      expect(routeModel("copy", auto, undefined, { attempt: 2, lastError: "timeout" })?.provider).toBe("claude");
      expect(routeModel("copy", auto, undefined, { attempt: 3, lastError: "timeout" })?.provider).toBe("chatgpt");
      // Bad JSON is the model's fault on this prompt, not the provider's: same model again.
      expect(routeModel("copy", auto, undefined, { attempt: 2, lastError: "summary: too small" })?.provider).toBe("chatgpt");
      const pinned = { transport: "api" as const, models: { copy: "chatgpt" as const } };
      expect(routeModel("copy", pinned, undefined, { attempt: 2, lastError: "timeout" })?.provider).toBe("chatgpt");
      expect(paidProviders(auto, ["copy"]).sort()).toEqual(["chatgpt", "claude"]);
      expect(paidProviders(pinned, ["copy"])).toEqual(["chatgpt"]);

      process.env.MARKETING_LLM_TIMEOUT_MS = "";
      expect(marketingTimeoutMs()).toBe(300_000);
      process.env.MARKETING_LLM_TIMEOUT_MS = "600000";
      expect(marketingTimeoutMs()).toBe(600_000);
      process.env.MARKETING_LLM_TIMEOUT_MS = "5";
      expect(marketingTimeoutMs()).toBe(300_000);
    } finally {
      for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  it("settings: defaults, salvaging broken sections and merging patches", () => {
    const s = readMarketingSettings({ marketing: { limits: { maxTasks: 999 }, brand: { voice: "Calm" } } });
    expect(s.limits.maxTasks).toBe(12);
    expect(s.brand.voice).toBe("Calm");
    expect(s.limits.approvePlan).toBe(true);
    const merged = mergeMarketingSettings(s, { limits: { maxDepth: 1 }, models: { copy: "claude" } });
    expect(merged.limits).toMatchObject({ maxDepth: 1, maxTasks: 12 });
    expect(merged.models.copy).toBe("claude");
  });
});

describe("marketing engine", () => {
  it("runs a full campaign: plan gate, output gate, delegation with resume, review loop, final report", async () => {
    const s = await site();
    const run = await createRun(s, { goal: "Launch the new SPF 50 sunscreen in May on Instagram." });
    let copyVersion = 0;
    const { deps, calls } = fakeDeps((agent, prompt) => {
      if (agent === "orchestrator" && prompt.includes("Make a plan")) {
        return fence({
          summary: "Research, brief, copy and a quality gate.", facts: ["SPF 50 launch in May"], assumptions: ["Instagram first"],
          tasks: [
            { key: "research", agent: "research", title: "Market research", instructions: "Research sunscreen competitors in Turkey.", dependsOn: [] },
            { key: "brief", agent: "strategy", title: "Campaign brief", instructions: "Write the campaign brief from the research.", dependsOn: ["research"], requiresApproval: true },
            { key: "copy", agent: "copy", title: "Launch captions", instructions: "Write 5 Instagram captions for the launch.", dependsOn: ["brief"] },
            { key: "qa", agent: "quality", title: "Claim check", instructions: "Check the captions against the brand book.", dependsOn: ["copy"] },
          ],
        });
      }
      if (agent === "orchestrator") return fence({ summary: "## Report\nEverything done." });
      const key = taskKey(prompt);
      if (key === "copy") {
        // First visit: needs a content calendar from social first; then writes; then fixes the review feedback.
        if (!prompt.includes('kind="delegated results"')) return fence({ action: "delegate", reason: "Need posting dates", subtasks: [{ agent: "social", title: "Posting slots", instructions: "Propose 5 posting slots in May." }] });
        copyVersion++;
        return done(`Captions v${copyVersion}`);
      }
      if (key === "qa") {
        if (copyVersion < 2) return fence({ action: "request_changes", target: "copy", feedback: ["Remove 'cures acne'"], summary: "One forbidden claim", output: "Review v1" });
        return done("All claims approved");
      }
      return done(`${key} done`);
    });

    await drain(deps);
    expect((await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("waiting_approval");
    const plan = await pendingApproval(run.id);
    expect(plan.kind).toBe("plan");
    expect((await tasksOf(run.id)).map((t) => t.status)).toEqual(["pending", "pending", "pending", "pending"]);

    await decideApproval(run.id, plan.id, { decision: "approve" });
    await drain(deps);
    // Brief stops at its output gate; nothing downstream started.
    const gate = await pendingApproval(run.id);
    expect(gate.kind).toBe("output");
    const byKey = async () => Object.fromEntries((await tasksOf(run.id)).map((t) => [t.key, t]));
    expect((await byKey()).brief.status).toBe("waiting_approval");
    expect((await byKey()).copy.status).toBe("pending");

    await decideApproval(run.id, gate.id, { decision: "approve", comment: "Good" });
    await drain(deps);

    const run2 = await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(run2.status).toBe("completed");
    expect(run2.summary).toContain("Report");
    const tasks = await byKey();
    expect(tasks["copy-1"]).toMatchObject({ agent: "social", parentId: tasks.copy.id, depth: 1, status: "completed" });
    expect(tasks.copy).toMatchObject({ status: "completed", revisions: 1, outputSummary: "Captions v2" });
    expect(tasks.copy.feedback).toEqual([expect.objectContaining({ from: "quality", text: "Remove 'cures acne'" })]);
    expect(tasks.qa.outputSummary).toBe("All claims approved");
    // Copy was visited 3 times: delegate, v1, v2; QA twice.
    expect(calls.filter((c) => c.key === "copy")).toHaveLength(3);
    expect(calls.filter((c) => c.key === "qa")).toHaveLength(2);

    const events = await prisma.marketingEvent.findMany({ where: { runId: run.id }, orderBy: { createdAt: "asc" } });
    const types = events.map((e) => e.type);
    for (const type of ["planned", "approval_requested", "approval_decided", "delegated", "review", "completed", "finished"]) expect(types).toContain(type);
    const completed = events.find((e) => e.type === "completed" && e.taskId === tasks.copy.id);
    expect(completed?.payload).toMatchObject({ brand_id: s.id, task_id: tasks.copy.id, input_refs: [tasks.brief.id], output_ref: tasks.copy.id, status: "completed" });
    const note = await prisma.notification.findFirst({ where: { siteId: s.id, kind: "marketing" } });
    expect(note?.link).toContain(`run=${run.id}`);
  });

  it("hands a task over, refuses a hand-back loop through the repair round", async () => {
    const s = await site();
    const run = await createRun(s, { goal: "Write the product page copy for our new serum.", mode: "direct", entryAgent: "social" });
    const { deps, calls } = fakeDeps((agent, prompt) => {
      if (agent === "orchestrator") return fence({ summary: "Final report: PDP done." });
      if (agent === "social") return fence({ action: "handoff", to: "ecommerce", reason: "PDP copy is e-commerce work" });
      // ecommerce first tries to bounce it back; the engine refuses and asks again.
      if (prompt.includes("Your previous answer could not be used")) return done("PDP written");
      return fence({ action: "handoff", to: "social", reason: "Not mine" });
    });
    await drain(deps);
    const [task] = await tasksOf(run.id);
    expect(task).toMatchObject({ agent: "ecommerce", status: "completed", outputSummary: "PDP written" });
    expect(task.handoffs).toEqual([expect.objectContaining({ from: "social", to: "ecommerce" })]);
    expect(calls.map((c) => c.agent)).toEqual(["social", "ecommerce", "ecommerce", "orchestrator"]);
    expect((await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("completed");
  });

  it("stops delegation at the depth limit and pauses on the LLM budget until a human extends it", async () => {
    const s = await site({ limits: { maxDepth: 0, maxLlmCalls: 2 } });
    const run = await createRun(s, { goal: "Plan a two-step mini campaign for lip balm.", approvePlan: false });
    const { deps } = fakeDeps((agent, prompt) => {
      if (agent === "orchestrator" && prompt.includes("Make a plan")) {
        return fence({ summary: "Two tasks in a row.", tasks: [
          { key: "a", agent: "strategy", title: "Brief", instructions: "Write a short brief.", dependsOn: [] },
          { key: "b", agent: "copy", title: "Captions", instructions: "Write captions from the brief.", dependsOn: ["a"] },
        ] });
      }
      if (agent === "orchestrator") return fence({ summary: "Final." });
      // Delegation is not offered at depth 0; a model that tries anyway is corrected.
      if (prompt.includes("Your previous answer could not be used")) return done("brief ok");
      if (!prompt.includes('"action":"delegate"')) return fence({ action: "delegate", reason: "help", subtasks: [{ agent: "research", title: "Research", instructions: "Research the market please." }] });
      return done("unexpected");
    });
    await drain(deps);
    let r = await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(r.status).toBe("waiting_approval");
    expect(r.llmCalls).toBe(2);
    const budget = await pendingApproval(run.id);
    expect(budget.kind).toBe("budget");
    // The task that hit the budget was released, not burned.
    expect((await tasksOf(run.id)).find((t) => t.key === "a")).toMatchObject({ status: "ready", attempts: 0 });

    await decideApproval(run.id, budget.id, { decision: "approve" });
    await drain(deps);
    r = await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } });
    // The extension (2 more calls) covers task a (delegate refused + repair); task b hits the budget again.
    expect(r.status).toBe("waiting_approval");
    expect((await pendingApproval(run.id)).kind).toBe("budget");
    const tasks = await tasksOf(run.id);
    expect(tasks.every((t) => !t.parentId)).toBe(true);
    expect(tasks.find((t) => t.key === "a")?.status).toBe("completed");
  });

  it("retries provider errors with backoff, fails after 3 attempts, skips dependants and recovers on retry", async () => {
    const s = await site();
    const run = await createRun(s, { goal: "Write captions and a calendar for the summer sale.", approvePlan: false });
    let clock = Date.now();
    let broken = true;
    const { deps, calls } = fakeDeps((agent, prompt) => {
      if (agent === "orchestrator" && prompt.includes("Make a plan")) {
        return fence({ summary: "Copy then calendar.", tasks: [
          { key: "copy", agent: "copy", title: "Captions", instructions: "Write sale captions.", dependsOn: [] },
          { key: "cal", agent: "social", title: "Calendar", instructions: "Plan the posting calendar.", dependsOn: ["copy"] },
        ] });
      }
      if (agent === "orchestrator") return fence({ summary: "Final." });
      if (agent === "copy" && broken) throw new ProviderError("rate_limited");
      return done(`${taskKey(prompt)} ok`);
    }, { now: () => new Date(clock) });

    await drain(deps);
    let copy = (await tasksOf(run.id)).find((t) => t.key === "copy")!;
    expect(copy).toMatchObject({ status: "ready", attempts: 1 });
    expect(copy.notBefore!.getTime()).toBeGreaterThan(clock);
    for (let i = 0; i < 3; i++) { clock += 10 * 60_000; await drain(deps); }
    const tasks = await tasksOf(run.id);
    copy = tasks.find((t) => t.key === "copy")!;
    expect(copy).toMatchObject({ status: "failed", attempts: 3 });
    // Each retry tells the router which attempt it is and why the last one failed (so it can switch models).
    expect(calls.filter((c) => c.agent === "copy").map((c) => c.context)).toEqual([
      { attempt: 1, lastError: null }, { attempt: 2, lastError: "rate_limited" }, { attempt: 3, lastError: "rate_limited" },
    ]);
    expect(tasks.find((t) => t.key === "cal")?.status).toBe("skipped");
    expect((await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("failed");

    broken = false;
    expect(await retryTask(run.id, copy.id)).toBe(true);
    await drain(deps);
    expect((await tasksOf(run.id)).map((t) => t.status)).toEqual(["completed", "completed"]);
    expect((await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("completed");
  });

  it("a stale worker cannot overwrite a task that was reclaimed", async () => {
    const s = await site();
    const run = await createRun(s, { goal: "Write one caption for the new toner.", mode: "direct", entryAgent: "copy" });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    let first = true;
    const slow: EngineDeps = {
      siteDigest: false,
      llm: () => ({
        async complete() {
          if (first) { first = false; await gate; return { text: done("stale"), modelId: "fake" }; }
          return { text: done("fresh"), modelId: "fake" };
        },
      }),
    };
    const pending = step(slow, { runId: run.id });
    // Wait until the first worker has claimed the task, then simulate its lease expiring and another worker taking over.
    for (let i = 0; i < 50; i++) {
      const [t] = await tasksOf(run.id);
      if (t.status === "running") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await prisma.marketingTask.updateMany({ where: { runId: run.id }, data: { leaseUntil: new Date(0) } });
    await step(slow, { runId: run.id });
    release();
    await pending;
    const [task] = await tasksOf(run.id);
    expect(task.outputSummary).toBe("fresh");
    expect(task.attempts).toBe(2);
  });

  it("human controls: answer a question, add a task, take over a task, cancel", async () => {
    const s = await site();
    const run = await createRun(s, { goal: "Draft an influencer seeding brief for our cleanser.", mode: "direct", entryAgent: "influencer" });
    const { deps } = fakeDeps((agent, prompt) => {
      if (agent === "orchestrator") return fence({ summary: "Final." });
      if (agent === "influencer" && !prompt.includes("A: 20 creators")) return fence({ action: "ask_human", question: "How many creators can we seed?" });
      return done(`${agent} done`);
    });
    await drain(deps);
    const question = await pendingApproval(run.id);
    expect(question).toMatchObject({ kind: "input", question: "How many creators can we seed?" });
    await decideApproval(run.id, question.id, { decision: "approve", comment: "20 creators" });
    await drain(deps);
    expect((await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("completed");

    const [first] = await tasksOf(run.id);
    const added = await addTask(run.id, { agent: "copy", title: "DM template", instructions: "Write the outreach DM template.", dependsOn: [first.id] });
    expect(added).not.toBeNull();
    expect((await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("running");
    expect(await completeManually(run.id, added!.id, "Hi! We'd love to send you our cleanser.")).toBe(true);
    await drain(deps);
    const finished = await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(finished.status).toBe("completed");
    expect((await tasksOf(run.id))[1]).toMatchObject({ modelId: "human", status: "completed" });

    const other = await createRun(s, { goal: "Something we will cancel right away." });
    expect(await cancelRun(other.id)).toBe(true);
    expect((await prisma.marketingRun.findUniqueOrThrow({ where: { id: other.id } })).status).toBe("cancelled");
    expect(await step(deps, { runId: other.id })).toEqual({ kind: "idle" });
  });

  it("plan feedback replans with the human comment", async () => {
    const s = await site();
    const run = await createRun(s, { goal: "Plan TikTok content for the vitamin C serum." });
    const prompts: string[] = [];
    const { deps } = fakeDeps((agent, prompt) => {
      prompts.push(prompt);
      return fence({ summary: "A one-task plan.", tasks: [{ key: "tt", agent: "social", title: "TikTok plan", instructions: "Plan 10 TikToks for the serum.", dependsOn: [] }] });
    });
    await drain(deps);
    const plan = await pendingApproval(run.id);
    await decideApproval(run.id, plan.id, { decision: "changes", comment: "Add a creator collab" });
    await drain(deps);
    expect(prompts.at(-1)).toContain("Add a creator collab");
    expect((await pendingApproval(run.id)).kind).toBe("plan");
  });

  it("builds a visual report from the final report with the visual report skill, and drops it when the report is rewritten", async () => {
    const s = await site();
    const run = await createRun(s, { goal: "Write one caption for the new toner.", mode: "direct", entryAgent: "copy" });
    const prompts: string[] = [];
    const { deps } = fakeDeps((agent, prompt) => {
      prompts.push(prompt);
      if (prompt.includes("SKILL: Executive campaign one-pager")) {
        return fence({
          headline: "Caption ready", executiveSummary: "One caption written.", health: "excellent",
          kpis: [{ label: "Captions", value: "1", basis: "fact" }, { label: "", value: "x" }],
          channelMix: [{ channel: "Instagram", share: "100" }], roadmap: [{ phase: "Publish", items: ["Post it"] }],
          highlights: [{ taskKey: "task", title: "Caption", why: "Core deliverable" }], risks: [{ risk: "Low reach", impact: "high", likelihood: "maybe" }],
          decisions: ["Approve the caption"], nextSteps: [{ action: "Publish", owner: "social" }],
        });
      }
      if (prompt.includes("Write the final report")) return fence({ summary: "The caption is done and ready to publish." });
      return done("Caption written");
    });
    expect(await generateVisualReport(run.id, deps)).toBeNull(); // no final report yet
    await drain(deps);
    const report = await generateVisualReport(run.id, deps);
    expect(prompts.at(-1)).toContain("The caption is done and ready to publish.");
    expect(report).toMatchObject({ headline: "Caption ready", health: "at_risk", channelMix: [{ channel: "Instagram", share: 100 }], risks: [{ impact: "high", likelihood: "medium" }] });
    expect(report!.kpis).toHaveLength(1); // the item with an empty label is dropped, not the whole report
    expect((await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } })).visualReport).toMatchObject({ headline: "Caption ready", modelId: "fake:orchestrator" });

    await addTask(run.id, { agent: "social", title: "Schedule it", instructions: "Schedule the caption for Friday." });
    await drain(deps);
    expect((await prisma.marketingRun.findUniqueOrThrow({ where: { id: run.id } })).visualReport).toBeNull();
    expect(() => visualReportSchema.parse({ headline: "", executiveSummary: "x" })).toThrow();
  });
});
