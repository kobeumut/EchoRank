// Two-way sync between Catalog Guard action items and Nextcloud tasks (Workhub, else Deck) and the verification loop
// Tasks are never assigned to anyone.
//   open item (severity >= minSeverity)      -> task in "To do"
//   task moved to "In progress"               -> item in_progress
//   task done / moved to "Done"               -> item verifying, task to "Being verified", page re-checked
//      fixed      -> item resolved, task done + "Done", comment ✅
//      not fixed  -> item open, task undone + "To do", comment ❌ + notification
//   item resolved by a regular check          -> task done + "Done", comment ✅
//   item dismissed in EchoRank                -> task archived
import type { ActionItem, Prisma, Site, TaskLink } from "@prisma/client";
import { prisma } from "../db";
import type { Severity } from "../constants";
import { readCatalogSettings, severityAtLeast, type CatalogSettings } from "../catalog/settings";
import { saveCatalogSettings } from "../catalog/store";
import { serverT } from "../i18n/request";
import { siteLocale } from "../services/sites";
import { getCapabilities, nextcloudConfig, type NextcloudCapabilities, type NextcloudConfig } from "../nextcloud/client";
import { actionsLink, createNotification } from "../notifications";
import { DeckProvider } from "./deck";
import { mergeDescription, STACK_ROLES, uuidV5, type ProjectLayout, type RemoteTask, type StackRole, type TaskProvider } from "./types";
import { WorkhubProvider } from "./workhub";

const PUSH_LIMIT = 50;
const VERIFY_DELAY_MS = 2 * 60_000;
const MAX_VERIFY_ATTEMPTS = 3;

type ItemDetails = { severity?: Severity; evidence?: string[]; fix?: string | null; review?: boolean; source?: string; affected_count?: number };
const detailsOf = (i: Pick<ActionItem, "details">) => (i.details ?? {}) as ItemDetails;
const isCatalogItem = (i: Pick<ActionItem, "details">) => detailsOf(i).source === "catalog";

export type TaskContext = { site: Site; settings: CatalogSettings; cfg: NextcloudConfig; provider: TaskProvider; layout: ProjectLayout; caps: NextcloudCapabilities };

/** Picks the provider: Workhub when installed with its projects module, otherwise Deck (or as configured). */
export function chooseProvider(caps: NextcloudCapabilities, pref: CatalogSettings["tasks"]["provider"]): "workhub" | "nextcloud_deck" | null {
  const workhub = !!caps.workhub && caps.workhub.apiVersion === "1" && caps.workhub.modules.projects !== false;
  const deck = !!caps.deck;
  if (pref === "workhub") return workhub ? "workhub" : null;
  if (pref === "nextcloud_deck") return deck ? "nextcloud_deck" : null;
  return workhub ? "workhub" : deck ? "nextcloud_deck" : null;
}

let providerFactory: ((id: "workhub" | "nextcloud_deck", cfg: NextcloudConfig) => TaskProvider) | null = null;
/** Test hook. */
export function setTaskProviderFactory(f: typeof providerFactory) {
  providerFactory = f;
}
let capabilitiesOverride: ((cfg: NextcloudConfig) => Promise<NextcloudCapabilities>) | null = null;
export function setCapabilitiesSource(f: typeof capabilitiesOverride) {
  capabilitiesOverride = f;
}

const layoutCache = new Map<string, { layout: ProjectLayout; providerId: string; caps: NextcloudCapabilities; at: number }>();
export const clearTaskContextCache = () => layoutCache.clear();

export function stackTitles(site: Site): Record<StackRole, string> {
  const t = serverT(siteLocale(site));
  return Object.fromEntries(STACK_ROLES.map((r) => [r, t(`guard.stack.${r}` as never)])) as Record<StackRole, string>;
}

/** Resolves provider + project layout (cached 10 minutes); null when task sync is off or Nextcloud is not configured. */
export async function taskContext(site: Site): Promise<TaskContext | null> {
  const settings = readCatalogSettings(site.settings);
  if (!settings.tasks.enabled) return null;
  const cfg = nextcloudConfig(site);
  if (!cfg) return null;
  const cached = layoutCache.get(site.id);
  let caps: NextcloudCapabilities;
  let providerId: "workhub" | "nextcloud_deck" | null;
  let layout: ProjectLayout;
  if (cached && Date.now() - cached.at < 10 * 60_000 && (!settings.tasks.projectId || cached.layout.projectId === settings.tasks.projectId)) {
    caps = cached.caps;
    providerId = cached.providerId as "workhub" | "nextcloud_deck";
    layout = cached.layout;
  } else {
    caps = await (capabilitiesOverride ?? getCapabilities)(cfg);
    providerId = chooseProvider(caps, settings.tasks.provider);
    if (!providerId) return null;
    const provider = (providerFactory ?? ((id, c) => (id === "workhub" ? new WorkhubProvider(c) : new DeckProvider(c))))(providerId, cfg);
    const title = settings.tasks.projectTitle ?? serverT(siteLocale(site))("guard.task.projectTitle", { site: site.title });
    layout = await provider.ensureProject({ projectId: settings.tasks.projectId, title, stackTitles: stackTitles(site) });
    if (settings.tasks.projectId !== layout.projectId) await saveCatalogSettings(site.id, { tasks: { projectId: layout.projectId } });
    layoutCache.set(site.id, { layout, providerId, caps, at: Date.now() });
  }
  const provider = (providerFactory ?? ((id, c) => (id === "workhub" ? new WorkhubProvider(c) : new DeckProvider(c))))(providerId!, cfg);
  return { site, settings, cfg, provider, layout, caps };
}

export function taskDescription(site: Site, item: ActionItem): string {
  const t = serverT(siteLocale(site));
  const d = detailsOf(item);
  const sev = d.severity ?? "minor";
  const lines = [
    `### ${t("guard.task.heading")}`,
    "",
    `**${t("guard.task.severity")}:** ${t(`guard.task.severity.${sev}` as never)}`,
    item.targetUrl ? `**${t("guard.task.page")}:** ${item.targetUrl}` : "",
    item.ruleId ? `**${t("guard.task.rule")}:** \`${item.ruleId}\`` : "",
    "",
    item.description ?? "",
  ];
  if (d.evidence?.length) lines.push("", `**${t("guard.task.evidence")}:**`, ...d.evidence.slice(0, 8).map((e) => `> ${e.replace(/\n/g, " ").slice(0, 400)}`));
  if (d.fix) lines.push("", `**${t("guard.task.fix")}:** ${d.fix}`);
  if (d.review) lines.push("", `_${t("guard.task.review")}_`);
  lines.push("", `[${t("guard.task.open")}](${actionsLink(site, item.id)})`, "", `_${t("guard.task.footer")}_`);
  return lines.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

function dueDate(settings: CatalogSettings, severity: Severity, now: Date): string | null {
  const days = settings.tasks.dueDays[severity];
  return days === null || days === undefined ? null : new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);
}

const today = (site: Site, now: Date) => new Intl.DateTimeFormat(siteLocale(site) === "tr" ? "tr-TR" : "en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: readCatalogSettings(site.settings).schedule.timezone }).format(now);

/** Creates tasks for eligible items and mirrors EchoRank-side status changes to linked tasks. */
export async function pushTasks(ctx: TaskContext, now = new Date()) {
  const { site, settings, provider, layout } = ctx;
  const t = serverT(siteLocale(site));
  const stats = { created: 0, closed: 0, archived: 0, failed: 0 };

  const candidates = (await prisma.actionItem.findMany({
    where: { siteId: site.id, status: { in: ["open", "in_progress"] }, taskLink: null },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    take: PUSH_LIMIT * 4,
  })).filter((i) => isCatalogItem(i) && severityAtLeast(detailsOf(i).severity ?? "minor", settings.tasks.minSeverity)).slice(0, PUSH_LIMIT);
  for (const item of candidates) {
    const severity = detailsOf(item).severity ?? "minor";
    try {
      const task = await provider.createTask(layout, {
        title: item.title, description: mergeDescription("", taskDescription(site, item)), priority: settings.tasks.priorityMap[severity],
        dueDate: dueDate(settings, severity, now), idempotencyKey: uuidV5(`echorank-task:${site.id}:${item.id}`),
      });
      await prisma.taskLink.create({
        data: { actionItemId: item.id, provider: provider.id, projectId: layout.projectId, stackId: task.stackId, taskId: task.id, taskUrl: task.url, remoteState: { done: task.done, archived: task.archived, stackId: task.stackId } as Prisma.InputJsonValue, syncedAt: now },
      });
      stats.created++;
    } catch {
      stats.failed++;
    }
  }

  // EchoRank-side changes: resolved -> close task; dismissed -> archive task.
  const linked = await prisma.taskLink.findMany({
    where: { provider: provider.id, projectId: layout.projectId, actionItem: { siteId: site.id, status: { in: ["resolved", "dismissed"] } } },
    include: { actionItem: true },
  });
  for (const link of linked) {
    const state = (link.remoteState ?? {}) as { done?: boolean; archived?: boolean; closedByEchoRank?: boolean };
    const ref = { id: link.taskId, stackId: link.stackId };
    try {
      if (link.actionItem.status === "resolved" && !state.closedByEchoRank) {
        await provider.updateTask(layout, ref, { done: true });
        await provider.moveTask(layout, ref, layout.stacks.done);
        await provider.comment(ref, t("guard.task.comment.autoResolved", { date: today(site, now) }));
        await prisma.taskLink.update({ where: { id: link.id }, data: { stackId: layout.stacks.done, remoteState: { ...state, done: true, stackId: layout.stacks.done, closedByEchoRank: true }, syncedAt: now, verifyAfter: null } });
        stats.closed++;
      } else if (link.actionItem.status === "dismissed" && !state.archived) {
        await provider.updateTask(layout, ref, { archived: true });
        await prisma.taskLink.update({ where: { id: link.id }, data: { remoteState: { ...state, archived: true }, syncedAt: now } });
        stats.archived++;
      }
    } catch {
      stats.failed++;
    }
  }
  return stats;
}

/** Reads task states and applies user actions (start, done) to items. */
export async function pullTasks(ctx: TaskContext, now = new Date()) {
  const { site, provider, layout } = ctx;
  const remote = await provider.listTasks(layout);
  const byId = new Map<number, RemoteTask>(remote.map((r) => [r.id, r]));
  const links = await prisma.taskLink.findMany({ where: { provider: provider.id, projectId: layout.projectId, actionItem: { siteId: site.id } }, include: { actionItem: true } });
  const stats = { started: 0, verifying: 0, missing: 0 };
  for (const link of links) {
    const r = byId.get(link.taskId);
    if (!r) {
      // Deleted in Nextcloud: forget the link; the item stays (it may get a new task later only if reopened).
      await prisma.taskLink.delete({ where: { id: link.id } });
      stats.missing++;
      continue;
    }
    const prev = (link.remoteState ?? {}) as { done?: boolean; stackId?: number; closedByEchoRank?: boolean };
    const item = link.actionItem;
    const markedDone = (r.done && !prev.done) || (r.stackId === layout.stacks.done && prev.stackId !== layout.stacks.done);
    const base = { stackId: r.stackId, remoteState: { ...prev, done: r.done, archived: r.archived, stackId: r.stackId, lastModified: r.lastModified } as Prisma.InputJsonValue, syncedAt: now };
    if (markedDone && ["open", "in_progress"].includes(item.status)) {
      const ref = { id: r.id, stackId: r.stackId };
      await provider.moveTask(layout, ref, layout.stacks.verifying).catch(() => undefined);
      if (r.done) await provider.updateTask(layout, { id: r.id, stackId: layout.stacks.verifying }, { done: false }).catch(() => undefined);
      await prisma.$transaction([
        prisma.actionItem.update({ where: { id: item.id }, data: { status: "verifying" } }),
        prisma.taskLink.update({ where: { id: link.id }, data: { ...base, stackId: layout.stacks.verifying, remoteState: { ...prev, done: false, stackId: layout.stacks.verifying }, verifyAfter: new Date(now.getTime() + VERIFY_DELAY_MS), verifyAttempts: 0 } }),
      ]);
      stats.verifying++;
    } else if (r.stackId === layout.stacks.doing && item.status === "open") {
      await prisma.$transaction([
        prisma.actionItem.update({ where: { id: item.id }, data: { status: "in_progress" } }),
        prisma.taskLink.update({ where: { id: link.id }, data: base }),
      ]);
      stats.started++;
    } else {
      await prisma.taskLink.update({ where: { id: link.id }, data: base });
    }
  }
  return stats;
}

/** Re-check hook: given the item, re-fetches what it needs and returns whether the issue is still present. */
export type Rechecker = (site: Site, item: ActionItem) => Promise<{ ok: true; stillPresent: boolean; evidence?: string[] } | { ok: false; reason: string }>;

/** Runs due verifications (item status verifying, verifyAfter <= now). */
export async function runVerifications(ctx: TaskContext, recheck: Rechecker, now = new Date()) {
  const { site, provider, layout } = ctx;
  const t = serverT(siteLocale(site));
  const due = await prisma.taskLink.findMany({
    where: { provider: provider.id, projectId: layout.projectId, verifyAfter: { lte: now }, actionItem: { siteId: site.id, status: "verifying" } },
    include: { actionItem: true }, take: 20,
  });
  const stats = { verified: 0, reopened: 0, retried: 0 };
  for (const link of due) {
    const ref = { id: link.taskId, stackId: link.stackId };
    const result = await recheck(site, link.actionItem).catch(() => ({ ok: false as const, reason: "error" }));
    if (!result.ok) {
      const attempts = link.verifyAttempts + 1;
      if (attempts >= MAX_VERIFY_ATTEMPTS) await provider.comment(ref, t("guard.task.comment.verifyFailed", { date: today(site, now), reason: result.reason })).catch(() => undefined);
      await prisma.taskLink.update({ where: { id: link.id }, data: { verifyAttempts: attempts, verifyAfter: attempts >= MAX_VERIFY_ATTEMPTS ? new Date(now.getTime() + 6 * 3_600_000) : new Date(now.getTime() + attempts * 10 * 60_000) } });
      stats.retried++;
      continue;
    }
    const state = (link.remoteState ?? {}) as Record<string, unknown>;
    if (!result.stillPresent) {
      await provider.updateTask(layout, ref, { done: true }).catch(() => undefined);
      await provider.moveTask(layout, ref, layout.stacks.done).catch(() => undefined);
      await provider.comment(ref, t("guard.task.comment.verified", { date: today(site, now) })).catch(() => undefined);
      await prisma.$transaction([
        prisma.actionItem.update({ where: { id: link.actionItemId }, data: { status: "resolved", resolvedAt: now } }),
        prisma.taskLink.update({ where: { id: link.id }, data: { stackId: layout.stacks.done, verifyAfter: null, remoteState: { ...state, done: true, stackId: layout.stacks.done, closedByEchoRank: true } as Prisma.InputJsonValue, syncedAt: now } }),
      ]);
      await createNotification(site, { kind: "verification_passed", severity: "info", title: t("guard.notify.verification_passed.title", { title: link.actionItem.title }), body: link.taskUrl ? t("guard.notify.task", { url: link.taskUrl }) : null, actionItemIds: [link.actionItemId], link: actionsLink(site, link.actionItemId), now });
      stats.verified++;
    } else {
      const evidence = (result.evidence ?? detailsOf(link.actionItem).evidence ?? []).slice(0, 3).map((e) => `> ${e.slice(0, 300)}`).join("\n");
      await provider.updateTask(layout, ref, { done: false }).catch(() => undefined);
      await provider.moveTask(layout, ref, layout.stacks.todo).catch(() => undefined);
      await provider.comment(ref, `${t("guard.task.comment.stillPresent", { date: today(site, now) })}${evidence ? `\n${evidence}` : ""}`).catch(() => undefined);
      await prisma.$transaction([
        prisma.actionItem.update({ where: { id: link.actionItemId }, data: { status: "open" } }),
        prisma.taskLink.update({ where: { id: link.id }, data: { stackId: layout.stacks.todo, verifyAfter: null, remoteState: { ...state, done: false, stackId: layout.stacks.todo } as Prisma.InputJsonValue, syncedAt: now } }),
      ]);
      await createNotification(site, {
        kind: "verification_failed", severity: (detailsOf(link.actionItem).severity ?? "major") as Severity,
        title: t("guard.notify.verification_failed.title", { title: link.actionItem.title }),
        body: [link.actionItem.targetUrl ? t("guard.notify.page", { url: link.actionItem.targetUrl }) : "", link.taskUrl ? t("guard.notify.task", { url: link.taskUrl }) : ""].filter(Boolean).join("\n"),
        dedupKey: `verify-failed:${link.actionItemId}:${now.toISOString().slice(0, 13)}`, actionItemIds: [link.actionItemId], link: actionsLink(site, link.actionItemId), now,
      });
      stats.reopened++;
    }
  }
  return stats;
}

/** Overdue linked tasks (not done, due date passed, item still open): one summary per site and day. */
export async function notifyOverdue(ctx: TaskContext, remote: RemoteTask[], now = new Date()) {
  const { site, provider, layout } = ctx;
  const links = await prisma.taskLink.findMany({ where: { provider: provider.id, projectId: layout.projectId, actionItem: { siteId: site.id, status: { in: ["open", "in_progress"] } } }, select: { taskId: true, actionItemId: true, taskUrl: true } });
  const byTask = new Map(links.map((l) => [l.taskId, l]));
  const overdue = remote.filter((r) => byTask.has(r.id) && !r.done && !r.archived && r.dueDate && new Date(r.dueDate).getTime() < now.getTime());
  if (!overdue.length) return 0;
  const t = serverT(siteLocale(site));
  const lines = overdue.slice(0, 20).map((r) => `- ${r.title}${r.url ? ` — ${r.url}` : ""}`);
  const n = await createNotification(site, {
    kind: "task_overdue", severity: "major", title: t("guard.notify.task_overdue.title", { site: site.title, count: overdue.length }),
    body: lines.join("\n"), dedupKey: `overdue:${now.toISOString().slice(0, 10)}`,
    actionItemIds: overdue.map((r) => byTask.get(r.id)!.actionItemId), link: layout.url ?? actionsLink(site), now,
  });
  return n ? overdue.length : 0;
}

/** One sync tick: push new items, pull task changes, verify, overdue summary. */
export async function syncTasks(site: Site, recheck: Rechecker, now = new Date()) {
  const ctx = await taskContext(site);
  if (!ctx) return null;
  const pushed = await pushTasks(ctx, now);
  const pulled = await pullTasks(ctx, now);
  const verified = await runVerifications(ctx, recheck, now);
  let overdue = 0;
  try {
    overdue = await notifyOverdue(ctx, await ctx.provider.listTasks(ctx.layout), now);
  } catch { /* overdue summary is best effort */ }
  return { provider: ctx.provider.id, projectId: ctx.layout.projectId, pushed, pulled, verified, overdue };
}

export type { TaskLink };
