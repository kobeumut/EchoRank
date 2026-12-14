"use client";

import { useState, type ReactNode } from "react";
import { apiFetch, errorMessage, useApi } from "./api";
import { Markdown } from "./markdown";
import { useSite } from "./site-shell";
import { useToast } from "./toast";
import { Badge, Button, Card, cx, EmptyState, ErrorState, Field, inputClass, Modal, Segmented, SkeletonCard } from "./ui";
import { useFormat } from "./use-format";
import { CopyIconButton, VisualReportPanel, type VisualReport } from "./marketing-visual-report";

const SPECIALISTS = ["strategy", "research", "creative", "copy", "social", "influencer", "performance", "ecommerce", "quality"] as const;
const AGENTS = ["orchestrator", ...SPECIALISTS] as const;
const MODELS = ["chatgpt", "claude", "gemini", "perplexity"] as const;
const ACTIVE = new Set(["planning", "waiting_approval", "running"]);
type Tone = "good" | "warning" | "serious" | "critical" | "neutral";

type RunRow = {
  id: string; goal: string; mode: string; status: string; entryAgent: string | null; llmCalls: number; maxLlmCalls: number;
  createdAt: string; finishedAt: string | null; error: string | null; tasks: { total: number; completed: number }; pendingApprovals: number;
};
type RunList = { worker: boolean; items: RunRow[] };
type Handoff = { from: string; to: string; reason: string; note?: string };
type Feedback = { from: string; text: string };
type Task = {
  id: string; key: string; parentId: string | null; agent: string; title: string; instructions: string; dependsOn: string[]; status: string; depth: number;
  requiresApproval: boolean; handoffs: Handoff[]; feedback: Feedback[]; revisions: number; attempts: number; output: string | null; outputSummary: string | null;
  error: string | null; modelId: string | null; finishedAt: string | null;
};
type Approval = { id: string; taskId: string | null; kind: string; status: string; question: string | null; comment: string | null; createdAt: string };
type Event = { id: string; taskId: string | null; type: string; fromAgent: string | null; toAgent: string | null; message: string | null; createdAt: string };
type RunDetail = {
  run: {
    id: string; goal: string; mode: string; status: string; summary: string | null; visualReport: VisualReport | null; error: string | null; llmCalls: number; createdAt: string; finishedAt: string | null;
    ledger: { summary?: string; facts?: string[]; assumptions?: string[] } | null;
    options: { maxTasks: number; maxDepth: number; maxLlmCalls: number; maxRevisions: number; approvePlan: boolean; transport: string };
  };
  tasks: Task[]; approvals: Approval[]; events: Event[]; worker: boolean;
};
type Settings = {
  brand: { name: string; voice: string; audience: string; notes: string; approvedClaims: string[]; forbiddenClaims: string[]; channels: string[] };
  limits: { approvePlan: boolean; maxTasks: number; maxDepth: number; maxLlmCalls: number; maxRevisions: number };
  transport: "auto" | "api" | "cli"; models: Partial<Record<string, string>>; includeSiteContext: boolean; includeProducts: boolean;
};
type SettingsView = { settings: Settings; worker: boolean; agents: { id: string; summary: string; preferred: string[]; route: { provider: string; modelId: string } | null }[] };

const STATUS_TONE: Record<string, Tone> = {
  planning: "neutral", waiting_approval: "warning", running: "neutral", completed: "good", failed: "critical", cancelled: "neutral",
  pending: "neutral", ready: "neutral", waiting_children: "neutral", skipped: "neutral",
};

function StatusBadge({ status }: { status: string }) {
  const { t } = useFormat();
  return <Badge tone={STATUS_TONE[status] ?? "neutral"} icon>{t(`marketing.status.${status}`)}</Badge>;
}

function AgentChip({ agent }: { agent: string }) {
  const { t } = useFormat();
  return <span className="inline-flex items-center rounded-md bg-indigo-50 px-1.5 py-0.5 text-xs font-medium text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">{t(`marketing.agent.${agent}`)}</span>;
}

function initialRun() {
  try { return new URLSearchParams(window.location.search).get("run"); } catch { return null; }
}

export function MarketingView() {
  const { t } = useFormat();
  const [tab, setTab] = useState<"runs" | "settings">("runs");
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t("marketing.title")}</h2>
          <p className="text-sm text-zinc-500">{t("marketing.subtitle")}</p>
        </div>
        <Segmented label={t("marketing.title")} value={tab} onChange={setTab} options={[{ value: "runs", label: t("marketing.tabs.runs") }, { value: "settings", label: t("marketing.tabs.settings") }]} />
      </div>
      {tab === "runs" ? <RunsPanel /> : <SettingsPanel />}
    </div>
  );
}

// ---------------- runs ----------------

function RunsPanel() {
  const { siteId } = useSite();
  const { t, timeAgo } = useFormat();
  const [selected, setSelected] = useState<string | null>(initialRun);
  const [creating, setCreating] = useState(false);
  const list = useApi<RunList>(`/api/sites/${siteId}/marketing/runs`, { pollMs: (d) => (d?.items.some((r) => ACTIVE.has(r.status)) ? 6000 : 0) });
  const current = selected ?? list.data?.items[0]?.id ?? null;

  if (list.loading) return <SkeletonCard lines={6} />;
  if (list.error) return <ErrorState error={list.error} onRetry={() => void list.reload()} />;
  const items = list.data?.items ?? [];
  return (
    <div className="grid gap-4 lg:grid-cols-[20rem_1fr]">
      <div className="space-y-3">
        <Button variant="primary" className="w-full" onClick={() => setCreating(true)}>{t("marketing.new.button")}</Button>
        {!list.data?.worker && <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-200">{t("marketing.worker.off")}</p>}
        {items.length === 0 ? (
          <EmptyState title={t("marketing.empty.title")}>{t("marketing.empty.hint")}</EmptyState>
        ) : (
          <ul className="space-y-2">
            {items.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => setSelected(r.id)}
                  className={cx("w-full rounded-xl border p-3 text-left transition-colors", r.id === current ? "border-indigo-400 bg-indigo-50/60 dark:border-indigo-600 dark:bg-indigo-950/40" : "border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900")}
                >
                  <div className="line-clamp-2 text-sm font-medium">{r.goal}</div>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
                    <StatusBadge status={r.status} />
                    {r.pendingApprovals > 0 && <Badge tone="warning">{t("marketing.run.approvalsWaiting", { count: r.pendingApprovals })}</Badge>}
                    <span>{t("marketing.run.taskCount", { done: r.tasks.completed, total: r.tasks.total })}</span>
                    <span>· {timeAgo(r.createdAt)}</span>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="min-w-0">{current ? <RunDetailView key={current} runId={current} onChanged={() => void list.reload()} /> : null}</div>
      <NewRunModal open={creating} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setSelected(id); void list.reload(); }} />
    </div>
  );
}

function NewRunModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const { siteId } = useSite();
  const { t } = useFormat();
  const toast = useToast();
  const [goal, setGoal] = useState("");
  const [mode, setMode] = useState<"orchestrate" | "direct">("orchestrate");
  const [agent, setAgent] = useState<string>("copy");
  const [approvePlan, setApprovePlan] = useState(true);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const res = await apiFetch<RunDetail>(`/api/sites/${siteId}/marketing/runs`, { method: "POST", json: { goal, mode, entryAgent: mode === "direct" ? agent : undefined, approvePlan } });
      toast.push("success", t("marketing.new.created"));
      setGoal("");
      onCreated(res.run.id);
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={t("marketing.new.title")} subtitle={t("marketing.new.subtitle")} size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>{t("marketing.action.close")}</Button><Button variant="primary" loading={busy} disabled={goal.trim().length < 10} onClick={() => void submit()}>{t("marketing.new.submit")}</Button></>}>
      <div className="space-y-4">
        <Field label={t("marketing.new.goal")} hint={t("marketing.new.goalHint")}>
          <textarea className={cx(inputClass, "min-h-32")} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder={t("marketing.new.goalPlaceholder")} maxLength={4000} />
        </Field>
        <Segmented label={t("marketing.new.mode")} value={mode} onChange={setMode} options={[{ value: "orchestrate", label: t("marketing.mode.orchestrate") }, { value: "direct", label: t("marketing.mode.direct") }]} />
        <p className="text-xs text-zinc-500">{t(mode === "orchestrate" ? "marketing.mode.orchestrateHint" : "marketing.mode.directHint")}</p>
        {mode === "direct" ? (
          <Field label={t("marketing.new.agent")}>
            <select className={inputClass} value={agent} onChange={(e) => setAgent(e.target.value)}>
              {SPECIALISTS.map((a) => <option key={a} value={a}>{t(`marketing.agent.${a}`)}</option>)}
            </select>
          </Field>
        ) : (
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={approvePlan} onChange={(e) => setApprovePlan(e.target.checked)} />{t("marketing.new.approvePlan")}</label>
        )}
      </div>
    </Modal>
  );
}

function RunDetailView({ runId, onChanged }: { runId: string; onChanged: () => void }) {
  const { siteId } = useSite();
  const { t, timeAgo, formatDate } = useFormat();
  const toast = useToast();
  const url = `/api/sites/${siteId}/marketing/runs/${runId}`;
  const detail = useApi<RunDetail>(url, { pollMs: (d) => (d && ACTIVE.has(d.run.status) ? 4000 : 0) });
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [view, setView] = useState<"details" | "visual">("details");

  if (detail.loading) return <SkeletonCard lines={8} />;
  if (detail.error || !detail.data) return <ErrorState error={detail.error} onRetry={() => void detail.reload()} />;
  const { run, tasks, approvals, events, worker } = detail.data;
  const pending = approvals.filter((a) => a.status === "pending");
  const act = async (name: string, path: string, body?: unknown) => {
    setBusy(name);
    try {
      const res = await apiFetch<RunDetail>(`${url}${path}`, { method: "POST", json: body ?? {} });
      detail.mutate(() => res);
      onChanged();
      return true;
    } catch (err) {
      toast.push("error", errorMessage(err, t));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const active = ACTIVE.has(run.status);
  const budgetPct = Math.min(100, Math.round((run.llmCalls / Math.max(1, run.options.maxLlmCalls)) * 100));

  return (
    <div className="space-y-4">
      <Card
        title={<span className="flex items-start gap-1"><span className="line-clamp-3 min-w-0">{run.goal}</span><CopyIconButton text={run.goal} label={t("marketing.run.copyGoal")} className="-mt-0.5" /></span>}
        subtitle={<span className="flex flex-wrap items-center gap-2"><StatusBadge status={run.status} /><span>{t(`marketing.mode.${run.mode}`)}</span><span>· {formatDate(run.createdAt)}</span></span>}
        action={
          <div className="flex flex-wrap gap-2">
            {active && <Button size="sm" variant="primary" loading={busy === "advance"} onClick={() => void act("advance", "/advance")}>{t("marketing.action.runNow")}</Button>}
            {run.status === "failed" && tasks.length === 0 && <Button size="sm" loading={busy === "replan"} onClick={() => void act("replan", "/replan")}>{t("marketing.action.replan")}</Button>}
            {run.status !== "planning" && run.status !== "cancelled" && <Button size="sm" onClick={() => setAdding(true)}>{t("marketing.action.addTask")}</Button>}
            {active && <Button size="sm" variant="ghost" loading={busy === "cancel"} onClick={() => { if (window.confirm(t("marketing.action.cancelConfirm"))) void act("cancel", "/cancel"); }}>{t("marketing.action.cancel")}</Button>}
          </div>
        }
      >
        <div className="grid gap-3 text-sm sm:grid-cols-3">
          <div>
            <div className="text-xs text-zinc-500">{t("marketing.run.budget")}</div>
            <div className="mt-1 h-2 rounded-full bg-zinc-100 dark:bg-zinc-800"><div className={cx("h-2 rounded-full", budgetPct >= 90 ? "bg-red-500" : "bg-indigo-500")} style={{ width: `${budgetPct}%` }} /></div>
            <div className="mt-1 text-xs tabular-nums text-zinc-500">{run.llmCalls} / {run.options.maxLlmCalls}</div>
          </div>
          <div><div className="text-xs text-zinc-500">{t("marketing.run.tasks")}</div><div className="mt-1 tabular-nums">{t("marketing.run.taskCount", { done: tasks.filter((x) => x.status === "completed").length, total: tasks.length })}</div></div>
          <div><div className="text-xs text-zinc-500">{t("marketing.run.limits")}</div><div className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">{t("marketing.run.limitsValue", { tasks: run.options.maxTasks, depth: run.options.maxDepth, revisions: run.options.maxRevisions })}</div></div>
        </div>
        {active && !worker && <p className="mt-3 text-xs text-amber-700 dark:text-amber-300">{t("marketing.worker.offRun")}</p>}
        {run.error && <p className="mt-3 text-sm text-red-600">{run.error}</p>}
      </Card>

      <Segmented label={t("marketing.run.view")} value={view} onChange={setView} options={[{ value: "details", label: t("marketing.run.viewDetails") }, { value: "visual", label: t("marketing.run.viewVisual") }]} />

      {view === "visual" ? (
        <VisualReportPanel report={run.visualReport} tasks={tasks} hasFinalReport={!!run.summary} busy={busy === "visual"} onGenerate={() => void act("visual", "/visual-report")} />
      ) : <>
      {pending.map((a) => <ApprovalCard key={a.id} approval={a} run={detail.data!} busy={busy === a.id} onDecide={(decision, comment) => act(a.id, `/approvals/${a.id}`, { decision, comment })} />)}

      {run.summary && (
        <Card title={t("marketing.run.report")}><Markdown text={run.summary} /></Card>
      )}

      {run.ledger?.summary && (
        <Card title={t("marketing.run.plan")}>
          <p className="text-sm text-zinc-700 dark:text-zinc-300">{run.ledger.summary}</p>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <LedgerList title={t("marketing.run.facts")} items={run.ledger.facts} />
            <LedgerList title={t("marketing.run.assumptions")} items={run.ledger.assumptions} />
          </div>
        </Card>
      )}

      <Card title={t("marketing.run.taskGraph")}>
        {tasks.length === 0 ? <p className="text-sm text-zinc-500">{t(run.status === "planning" ? "marketing.run.planning" : "marketing.run.noTasks")}</p> : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {orderTasks(tasks).map((task) => <TaskRow key={task.id} task={task} tasks={tasks} busy={busy} onAction={(body) => act(task.id, `/tasks/${task.id}`, body)} />)}
          </ul>
        )}
      </Card>

      <Card title={t("marketing.run.timeline")}>
        <ol className="space-y-2 text-sm">
          {events.map((e) => (
            <li key={e.id} className="flex gap-3">
              <span className="w-20 shrink-0 text-xs text-zinc-400">{timeAgo(e.createdAt)}</span>
              <span className="min-w-0">
                <span className="font-medium">{t(`marketing.event.${e.type}`)}</span>
                {e.fromAgent && <span className="text-zinc-500"> · {agentName(t, e.fromAgent)}{e.toAgent ? ` → ${e.toAgent.split(",").map((a) => agentName(t, a)).join(", ")}` : ""}</span>}
                {e.message && <span className="block truncate text-xs text-zinc-500">{e.message}</span>}
              </span>
            </li>
          ))}
        </ol>
      </Card>
      </>}
      <AddTaskModal open={adding} tasks={tasks} onClose={() => setAdding(false)} onSubmit={async (body) => { if (await act("add", "/tasks", body)) setAdding(false); }} busy={busy === "add"} />
    </div>
  );
}

function agentName(t: (k: string) => string, id: string) {
  return id === "human" ? t("marketing.agent.human") : t(`marketing.agent.${id}`);
}

function LedgerList({ title, items }: { title: string; items?: string[] }) {
  if (!items?.length) return null;
  return (
    <div>
      <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">{title}</div>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-zinc-700 dark:text-zinc-300">{items.map((f, i) => <li key={i}>{f}</li>)}</ul>
    </div>
  );
}

/** Plan order, with delegated sub-tasks right below their parent. */
function orderTasks(tasks: Task[]) {
  const out: Task[] = [];
  const visit = (task: Task) => { out.push(task); tasks.filter((c) => c.parentId === task.id).forEach(visit); };
  tasks.filter((x) => !x.parentId).forEach(visit);
  return out;
}

function ApprovalCard({ approval, run, busy, onDecide }: { approval: Approval; run: RunDetail; busy: boolean; onDecide: (decision: "approve" | "reject" | "changes", comment?: string) => Promise<boolean> }) {
  const { t } = useFormat();
  const [comment, setComment] = useState("");
  const task = run.tasks.find((x) => x.id === approval.taskId);
  const decide = async (decision: "approve" | "reject" | "changes") => { if (await onDecide(decision, comment.trim() || undefined)) setComment(""); };
  return (
    <section className="rounded-xl border border-amber-300 bg-amber-50/60 p-4 dark:border-amber-800 dark:bg-amber-950/30">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="warning" icon>{t(`marketing.approval.kind.${approval.kind}`)}</Badge>
        {task && <><AgentChip agent={task.agent} /><span className="text-sm font-medium">{task.title}</span></>}
      </div>
      {approval.question && <p className="mt-2 text-sm text-zinc-800 dark:text-zinc-200">{approval.question}</p>}
      {approval.kind === "plan" && (
        <ol className="mt-3 space-y-1 text-sm">
          {run.tasks.map((x) => (
            <li key={x.id} className="flex flex-wrap items-center gap-2">
              <code className="text-xs text-zinc-500">{x.key}</code><AgentChip agent={x.agent} /><span>{x.title}</span>
              {x.dependsOn.length > 0 && <span className="text-xs text-zinc-500">← {x.dependsOn.map((id) => run.tasks.find((y) => y.id === id)?.key ?? "?").join(", ")}</span>}
              {x.requiresApproval && <Badge>{t("marketing.task.gate")}</Badge>}
            </li>
          ))}
        </ol>
      )}
      {approval.kind === "output" && task?.output && (
        <div className="mt-3 max-h-96 overflow-auto rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900"><Markdown text={task.output} /></div>
      )}
      <textarea className={cx(inputClass, "mt-3 min-h-20")} value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t(approval.kind === "input" ? "marketing.approval.answerPlaceholder" : "marketing.approval.commentPlaceholder")} maxLength={4000} />
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" variant="primary" loading={busy} onClick={() => void decide("approve")}>{t(approval.kind === "input" ? "marketing.approval.answer" : approval.kind === "budget" ? "marketing.approval.extend" : "marketing.approval.approve")}</Button>
        {(approval.kind === "plan" || approval.kind === "output") && <Button size="sm" disabled={busy} onClick={() => void decide("changes")}>{t("marketing.approval.changes")}</Button>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void decide("reject")}>{t("marketing.approval.reject")}</Button>
      </div>
    </section>
  );
}

function TaskRow({ task, tasks, busy, onAction }: { task: Task; tasks: Task[]; busy: string | null; onAction: (body: unknown) => Promise<boolean> }) {
  const { t } = useFormat();
  const [manual, setManual] = useState<string | null>(null);
  const deps = task.dependsOn.map((id) => tasks.find((x) => x.id === id)?.key).filter(Boolean);
  return (
    <li className="py-2" style={{ paddingLeft: `${task.depth * 1.25}rem` }}>
      <details className="group">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-sm">
          <span className="text-zinc-400 transition-transform group-open:rotate-90">▸</span>
          <StatusBadge status={task.status} />
          <AgentChip agent={task.agent} />
          <code className="text-xs text-zinc-500">{task.key}</code>
          <span className="font-medium">{task.title}</span>
          {deps.length > 0 && <span className="text-xs text-zinc-500">← {deps.join(", ")}</span>}
          {task.revisions > 0 && <Badge>{t("marketing.task.revisions", { count: task.revisions })}</Badge>}
          {task.handoffs.length > 0 && <span className="text-xs text-zinc-500">{[...task.handoffs.map((h) => agentName(t, h.from)), agentName(t, task.agent)].join(" → ")}</span>}
        </summary>
        <div className="mt-3 space-y-3 pl-5 text-sm">
          {task.outputSummary && <p className="text-zinc-700 dark:text-zinc-300">{task.outputSummary}</p>}
          <Section title={t("marketing.task.instructions")}><p className="whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">{task.instructions}</p></Section>
          {task.feedback.length > 0 && (
            <Section title={t("marketing.task.feedback")}>
              <ul className="list-disc space-y-0.5 pl-5">{task.feedback.map((f, i) => <li key={i}><span className="text-zinc-500">{agentName(t, f.from)}:</span> {f.text}</li>)}</ul>
            </Section>
          )}
          {task.output && <Section title={t("marketing.task.output")}><div className="max-h-[32rem] overflow-auto rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"><Markdown text={task.output} /></div></Section>}
          {task.error && <p className="text-red-600">{task.error}</p>}
          {task.modelId && <p className="text-xs text-zinc-400">{t("marketing.task.model", { model: task.modelId, attempts: task.attempts })}</p>}
          <div className="flex flex-wrap gap-2">
            {(task.status === "failed" || task.status === "skipped") && <Button size="sm" loading={busy === task.id} onClick={() => void onAction({ action: "retry" })}>{t("marketing.action.retry")}</Button>}
            {!["running", "waiting_children", "cancelled"].includes(task.status) && <Button size="sm" variant="ghost" onClick={() => setManual(task.output ?? "")}>{t("marketing.action.takeOver")}</Button>}
          </div>
          {manual !== null && (
            <div className="space-y-2">
              <textarea className={cx(inputClass, "min-h-40 font-mono text-xs")} value={manual} onChange={(e) => setManual(e.target.value)} maxLength={40000} />
              <div className="flex gap-2">
                <Button size="sm" variant="primary" loading={busy === task.id} disabled={!manual.trim()} onClick={async () => { if (await onAction({ action: "complete", output: manual })) setManual(null); }}>{t("marketing.action.saveOutput")}</Button>
                <Button size="sm" variant="ghost" onClick={() => setManual(null)}>{t("marketing.action.close")}</Button>
              </div>
            </div>
          )}
        </div>
      </details>
    </li>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <div><div className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500">{title}</div>{children}</div>;
}

function AddTaskModal({ open, tasks, onClose, onSubmit, busy }: { open: boolean; tasks: Task[]; onClose: () => void; onSubmit: (body: unknown) => Promise<void>; busy: boolean }) {
  const { t } = useFormat();
  const [agent, setAgent] = useState<string>("copy");
  const [title, setTitle] = useState("");
  const [instructions, setInstructions] = useState("");
  const [deps, setDeps] = useState<string[]>([]);
  const [gate, setGate] = useState(false);
  return (
    <Modal open={open} onClose={onClose} title={t("marketing.add.title")} subtitle={t("marketing.add.subtitle")} size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>{t("marketing.action.close")}</Button><Button variant="primary" loading={busy} disabled={title.trim().length < 3 || instructions.trim().length < 10} onClick={() => void onSubmit({ agent, title, instructions, dependsOn: deps, requiresApproval: gate })}>{t("marketing.add.submit")}</Button></>}>
      <div className="space-y-4">
        <Field label={t("marketing.new.agent")}>
          <select className={inputClass} value={agent} onChange={(e) => setAgent(e.target.value)}>{SPECIALISTS.map((a) => <option key={a} value={a}>{t(`marketing.agent.${a}`)}</option>)}</select>
        </Field>
        <Field label={t("marketing.add.taskTitle")}><input className={inputClass} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} /></Field>
        <Field label={t("marketing.task.instructions")}><textarea className={cx(inputClass, "min-h-28")} value={instructions} onChange={(e) => setInstructions(e.target.value)} maxLength={4000} /></Field>
        {tasks.length > 0 && (
          <Field label={t("marketing.add.dependsOn")}>
            <div className="flex flex-wrap gap-3">
              {tasks.map((x) => (
                <label key={x.id} className="flex items-center gap-1.5 text-xs">
                  <input type="checkbox" checked={deps.includes(x.id)} onChange={(e) => setDeps(e.target.checked ? [...deps, x.id] : deps.filter((d) => d !== x.id))} />
                  <code>{x.key}</code>
                </label>
              ))}
            </div>
          </Field>
        )}
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={gate} onChange={(e) => setGate(e.target.checked)} />{t("marketing.add.gate")}</label>
      </div>
    </Modal>
  );
}

// ---------------- settings ----------------

const lines = (v: string) => v.split("\n").map((s) => s.trim()).filter(Boolean);

function SettingsPanel() {
  const { siteId } = useSite();
  const { t } = useFormat();
  const toast = useToast();
  const view = useApi<SettingsView>(`/api/sites/${siteId}/marketing`);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  if (view.loading) return <SkeletonCard lines={8} />;
  if (view.error || !view.data) return <ErrorState error={view.error} onRetry={() => void view.reload()} />;
  const s = draft ?? view.data.settings;
  const set = (patch: Partial<Settings>) => setDraft({ ...s, ...patch });
  const brand = (patch: Partial<Settings["brand"]>) => set({ brand: { ...s.brand, ...patch } });
  const limits = (patch: Partial<Settings["limits"]>) => set({ limits: { ...s.limits, ...patch } });
  const save = async () => {
    setSaving(true);
    try {
      const res = await apiFetch<SettingsView>(`/api/sites/${siteId}/marketing`, { method: "PATCH", json: s });
      view.mutate(() => res);
      setDraft(null);
      toast.push("success", t("marketing.settings.saved"));
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setSaving(false);
    }
  };
  const num = (value: number, onChange: (n: number) => void, min: number, max: number) => (
    <input type="number" className={inputClass} min={min} max={max} value={value} onChange={(e) => onChange(Math.min(max, Math.max(min, Number(e.target.value) || min)))} />
  );
  return (
    <div className="space-y-4">
      <Card title={t("marketing.settings.brand")} subtitle={t("marketing.settings.brandHint")}>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label={t("marketing.settings.name")}><input className={inputClass} value={s.brand.name} onChange={(e) => brand({ name: e.target.value })} maxLength={120} /></Field>
          <Field label={t("marketing.settings.channels")} hint={t("marketing.settings.channelsHint")}><input className={inputClass} value={s.brand.channels.join(", ")} onChange={(e) => brand({ channels: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })} /></Field>
          <Field label={t("marketing.settings.voice")}><textarea className={cx(inputClass, "min-h-24")} value={s.brand.voice} onChange={(e) => brand({ voice: e.target.value })} maxLength={2000} /></Field>
          <Field label={t("marketing.settings.audience")}><textarea className={cx(inputClass, "min-h-24")} value={s.brand.audience} onChange={(e) => brand({ audience: e.target.value })} maxLength={2000} /></Field>
          <Field label={t("marketing.settings.approved")} hint={t("marketing.settings.oneLine")}><textarea className={cx(inputClass, "min-h-28")} value={s.brand.approvedClaims.join("\n")} onChange={(e) => brand({ approvedClaims: lines(e.target.value) })} /></Field>
          <Field label={t("marketing.settings.forbidden")} hint={t("marketing.settings.oneLine")}><textarea className={cx(inputClass, "min-h-28")} value={s.brand.forbiddenClaims.join("\n")} onChange={(e) => brand({ forbiddenClaims: lines(e.target.value) })} /></Field>
        </div>
        <div className="mt-4"><Field label={t("marketing.settings.notes")}><textarea className={cx(inputClass, "min-h-24")} value={s.brand.notes} onChange={(e) => brand({ notes: e.target.value })} maxLength={4000} /></Field></div>
        <div className="mt-4 flex flex-wrap gap-6 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4" checked={s.includeSiteContext} onChange={(e) => set({ includeSiteContext: e.target.checked })} />{t("marketing.settings.siteContext")}</label>
          <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4" checked={s.includeProducts} onChange={(e) => set({ includeProducts: e.target.checked })} />{t("marketing.settings.products")}</label>
        </div>
      </Card>

      <Card title={t("marketing.settings.limits")} subtitle={t("marketing.settings.limitsHint")}>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t("marketing.settings.maxTasks")}>{num(s.limits.maxTasks, (n) => limits({ maxTasks: n }), 1, 40)}</Field>
          <Field label={t("marketing.settings.maxDepth")}>{num(s.limits.maxDepth, (n) => limits({ maxDepth: n }), 0, 3)}</Field>
          <Field label={t("marketing.settings.maxLlmCalls")}>{num(s.limits.maxLlmCalls, (n) => limits({ maxLlmCalls: n }), 2, 200)}</Field>
          <Field label={t("marketing.settings.maxRevisions")}>{num(s.limits.maxRevisions, (n) => limits({ maxRevisions: n }), 0, 5)}</Field>
        </div>
        <label className="mt-4 flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={s.limits.approvePlan} onChange={(e) => limits({ approvePlan: e.target.checked })} />{t("marketing.new.approvePlan")}</label>
      </Card>

      <Card title={t("marketing.settings.models")} subtitle={t("marketing.settings.modelsHint")}>
        <Field label={t("marketing.settings.transport")}>
          <select className={cx(inputClass, "max-w-xs")} value={s.transport} onChange={(e) => set({ transport: e.target.value as Settings["transport"] })}>
            {(["auto", "api", "cli"] as const).map((m) => <option key={m} value={m}>{t(`marketing.transport.${m}`)}</option>)}
          </select>
        </Field>
        <table className="mt-4 w-full text-sm">
          <thead><tr className="text-left text-xs text-zinc-500"><th className="py-1">{t("marketing.settings.agent")}</th><th>{t("marketing.settings.model")}</th><th>{t("marketing.settings.route")}</th></tr></thead>
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {AGENTS.map((a) => {
              const info = view.data!.agents.find((x) => x.id === a);
              return (
                <tr key={a}>
                  <td className="py-2 pr-3"><AgentChip agent={a} /><div className="mt-0.5 text-xs text-zinc-500">{info?.summary}</div></td>
                  <td className="pr-3">
                    <select className={cx(inputClass, "min-w-32")} value={s.models[a] ?? ""} onChange={(e) => set({ models: { ...s.models, [a]: e.target.value || undefined } })}>
                      <option value="">{t("marketing.settings.modelAuto", { order: info?.preferred.join(" › ") ?? "" })}</option>
                      {MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  </td>
                  <td className="text-xs text-zinc-500">{info?.route ? <code>{info.route.modelId}</code> : <Badge tone="critical">{t("marketing.settings.noModel")}</Badge>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>

      <div className="flex justify-end gap-2">
        {draft && <Button variant="ghost" onClick={() => setDraft(null)}>{t("marketing.settings.discard")}</Button>}
        <Button variant="primary" loading={saving} disabled={!draft} onClick={() => void save()}>{t("marketing.settings.save")}</Button>
      </div>
    </div>
  );
}
