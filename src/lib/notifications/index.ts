// Catalog Guard notifications: in-app rows plus outbound channels (Nextcloud Talk "Site Kontrolü",
// Nextcloud admin notifications, e-mail, webhook). Instant notifications are written immediately; their external
// delivery waits until quiet hours end, and pending ones of the same site are then merged into one message.
import type { ActionItem, Notification, Prisma, Site } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db";
import type { NotificationChannel, NotificationKind, NotificationSeverity, Severity } from "../constants";
import { readCatalogSettings, severityAtLeast, type CatalogSettings } from "../catalog/settings";
import type { ItemChange } from "../catalog/products";
import type { Locale } from "../i18n/config";
import { serverT } from "../i18n/request";
import { siteLocale } from "../services/sites";
import { nextLocalTime, quietHoursEnd } from "../monitor/window";
import { findRoomByName, listTalkRooms, nextcloudConfig, sendAdminNotification, sendTalkMessage } from "../nextcloud/client";
import { publicRequest } from "../reports/outbound";

export type Delivery = { channel: NotificationChannel; status: "sent" | "failed" | "skipped"; detail: string; at: string };

/** Server-wide address of the dashboard (ECHORANK_PUBLIC_URL); a site's own setting comes first, see siteBaseUrl. */
export const publicBaseUrl = () => (process.env.ECHORANK_PUBLIC_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
type Linked = Pick<Site, "id" | "settings">;
/** Base of the links in a site's messages and tasks: the address saved in its settings, else ECHORANK_PUBLIC_URL. */
export const siteBaseUrl = (site: Pick<Site, "settings">) => (readCatalogSettings(site.settings).notify.publicUrl ?? publicBaseUrl()).replace(/\/+$/, "");
/** The site's issue list; with `itemId` the page scrolls to that issue and highlights it. */
export const actionsLink = (site: Linked, itemId?: string) => `${siteBaseUrl(site)}/sites/${site.id}/actions${itemId ? `#${itemId}` : ""}`;
export const productsLink = (site: Linked) => `${siteBaseUrl(site)}/sites/${site.id}/products`;

const MERGE_THRESHOLD = 3;
const DIGEST_LIST = 20;
const EXTERNAL: NotificationChannel[] = ["email", "webhook", "nextcloud_talk", "nextcloud_notify"];

type ItemDetails = { severity?: Severity; evidence?: string[]; productName?: string };
const detailsOf = (item: Pick<ActionItem, "details">) => (item.details ?? {}) as ItemDetails;

/** When external channels may deliver something created at `now`. */
export function deliveryTime(settings: CatalogSettings, now: Date): Date {
  return quietHoursEnd(settings.notify.quietHours, settings.schedule.timezone, now);
}

async function recentlyNotified(siteId: string, dedupKey: string, muteHours: number, now: Date) {
  const since = new Date(now.getTime() - muteHours * 3_600_000);
  return !!(await prisma.notification.findFirst({ where: { siteId, dedupKey, createdAt: { gte: since } }, select: { id: true } }));
}

export async function createNotification(site: Pick<Site, "id" | "settings">, n: {
  kind: NotificationKind; severity: NotificationSeverity; title: string; body?: string | null; dedupKey?: string | null;
  actionItemIds?: string[]; link?: string | null; now?: Date; immediate?: boolean;
}): Promise<Notification | null> {
  const now = n.now ?? new Date();
  const settings = readCatalogSettings(site.settings);
  if (n.dedupKey && await recentlyNotified(site.id, n.dedupKey, settings.notify.muteHours, now)) return null;
  return prisma.notification.create({
    data: {
      siteId: site.id, kind: n.kind, severity: n.severity, title: n.title.slice(0, 500), body: n.body?.slice(0, 8000) ?? null,
      dedupKey: n.dedupKey ?? null, actionItemIds: (n.actionItemIds ?? []) as Prisma.InputJsonValue, link: n.link ?? null,
      deliverAfter: n.immediate ? now : deliveryTime(settings, now),
    },
  });
}

function findingBody(item: ActionItem, t: ReturnType<typeof serverT>) {
  const d = detailsOf(item);
  const lines = [];
  if (item.targetUrl) lines.push(t("guard.notify.page", { url: item.targetUrl }));
  if (d.evidence?.[0]) lines.push(t("guard.notify.evidence", { text: d.evidence[0].slice(0, 300) }));
  return lines.join("\n");
}

/** Instant notifications for new/reopened items whose severity is in `notify.instant`. */
export async function notifyItemChanges(site: Site, changes: ItemChange[], now = new Date()) {
  const settings = readCatalogSettings(site.settings);
  const t = serverT(siteLocale(site));
  let created = 0;
  for (const c of changes) {
    if (!settings.notify.instant.includes(c.severity)) continue;
    const n = await createNotification(site, {
      kind: "finding", severity: c.severity,
      title: t("guard.notify.finding.title", { severity: t(`guard.task.severity.${c.severity}` as never), title: c.item.title }),
      body: findingBody(c.item, t), dedupKey: `finding:${c.item.ruleId}:${c.item.targetUrl ?? c.item.id}`,
      actionItemIds: [c.item.id], link: actionsLink(site, c.item.id), now,
    });
    if (n) created++;
  }
  return created;
}

// ---- digests ----

/** Daily / weekly digest of items created since the previous digest (severities from notify.digest). */
export async function runDigests(site: Site, now = new Date()) {
  const settings = readCatalogSettings(site.settings);
  const state = await prisma.catalogState.upsert({ where: { siteId: site.id }, create: { siteId: site.id }, update: {} });
  const tz = settings.schedule.timezone;
  const out: string[] = [];
  for (const kind of ["daily", "weekly"] as const) {
    const severities = settings.notify.digest[kind];
    const last = kind === "daily" ? state.lastDailyDigestAt : state.lastWeeklyDigestAt;
    const since = last ?? new Date(now.getTime() - (kind === "daily" ? 1 : 7) * 86_400_000);
    // Due when the digest time passed since the last one (first run: the most recent slot before now).
    const nextSlot = nextLocalTime(settings.notify.digest.dailyAt, tz, since, kind === "weekly" ? settings.notify.digest.weeklyDay : undefined);
    if (nextSlot.getTime() > now.getTime()) continue;
    if (severities.length) {
      // JSON path filters differ between SQLite and PostgreSQL: filter the catalog items in memory.
      const items = (await prisma.actionItem.findMany({ where: { siteId: site.id, status: "open", createdAt: { gt: since, lte: now } }, orderBy: [{ priority: "desc" }, { createdAt: "asc" }] }))
        .filter((i) => (i.details as { source?: string } | null)?.source === "catalog");
      const picked = items.filter((i) => severities.includes(detailsOf(i).severity ?? "minor"));
      if (picked.length) {
        const n = await createNotification(site, {
          kind: "digest", severity: picked.some((i) => detailsOf(i).severity === "critical") ? "critical" : picked.some((i) => detailsOf(i).severity === "major") ? "major" : "minor",
          title: serverT(siteLocale(site))("guard.notify.digest.title", { site: site.title, count: picked.length }),
          body: digestBody(picked, siteLocale(site), site), actionItemIds: picked.slice(0, 200).map((i) => i.id), link: actionsLink(site), now,
        });
        if (n) out.push(n.id);
      }
    }
    await prisma.catalogState.update({ where: { siteId: site.id }, data: kind === "daily" ? { lastDailyDigestAt: now } : { lastWeeklyDigestAt: now } });
  }
  return out;
}

function digestBody(items: ActionItem[], locale: Locale, site: Linked) {
  const t = serverT(locale);
  const lines = items.slice(0, DIGEST_LIST).map((i) => `- ${t(`guard.task.severity.${detailsOf(i).severity ?? "minor"}` as never)}: ${i.title}${i.targetUrl ? ` — ${i.targetUrl}` : ""}`);
  if (items.length > DIGEST_LIST) lines.push(t("guard.notify.digest.more", { count: items.length - DIGEST_LIST }));
  lines.push("", t("guard.notify.digest.all", { url: actionsLink(site) }));
  return lines.join("\n");
}

// ---- delivery ----

export type ChannelSender = (site: Site, settings: CatalogSettings, message: { title: string; body: string; dedupKey: string }) => Promise<Delivery>;

const stamp = (channel: NotificationChannel, status: Delivery["status"], detail: string): Delivery => ({ channel, status, detail, at: new Date().toISOString() });

const talkTokenCache = new Map<string, { token: string; at: number }>();

const senders: Record<Exclude<NotificationChannel, "in_app">, ChannelSender> = {
  async nextcloud_talk(site, settings, m) {
    const cfg = nextcloudConfig(site);
    if (!cfg) return stamp("nextcloud_talk", "skipped", "Nextcloud not configured");
    let token = settings.notify.talk.roomToken;
    if (!token) {
      const cached = talkTokenCache.get(site.id);
      if (cached && Date.now() - cached.at < 10 * 60_000) token = cached.token;
      else {
        const room = findRoomByName(await listTalkRooms(cfg), settings.notify.talk.roomName);
        if (!room) return stamp("nextcloud_talk", "failed", `Talk conversation "${settings.notify.talk.roomName}" not found`);
        token = room.token;
        talkTokenCache.set(site.id, { token, at: Date.now() });
      }
    }
    await sendTalkMessage(cfg, token, `**${m.title}**\n\n${m.body}`.trim(), m.dedupKey);
    return stamp("nextcloud_talk", "sent", "Talk message posted");
  },
  async nextcloud_notify(site, settings, m) {
    const cfg = nextcloudConfig(site);
    if (!cfg) return stamp("nextcloud_notify", "skipped", "Nextcloud not configured");
    const users = settings.notify.notifyUsers.length ? settings.notify.notifyUsers : [cfg.user];
    for (const u of users) await sendAdminNotification(cfg, u, m.title, m.body);
    return stamp("nextcloud_notify", "sent", `Notified ${users.length} user(s)`);
  },
  async email(site, settings, m) {
    const to = z.array(z.email()).safeParse(settings.notify.emailRecipients);
    if (!to.success || !to.data.length) return stamp("email", "skipped", "No recipients");
    if (!process.env.RESEND_API_KEY || !process.env.REPORT_FROM_EMAIL) return stamp("email", "failed", "Configure RESEND_API_KEY and REPORT_FROM_EMAIL");
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, "content-type": "application/json", "Idempotency-Key": `guard-${m.dedupKey}`.slice(0, 256) },
      body: JSON.stringify({ from: process.env.REPORT_FROM_EMAIL, to: to.data, subject: m.title.slice(0, 200), html: `<h2>${esc(m.title)}</h2><pre style="white-space:pre-wrap;font-family:inherit">${esc(m.body)}</pre>` }),
    });
    await response.body?.cancel();
    return stamp("email", response.ok ? "sent" : "failed", `Resend HTTP ${response.status}`);
  },
  async webhook(site, settings, m) {
    if (!settings.notify.webhookUrl) return stamp("webhook", "skipped", "No webhook URL");
    const text = `${m.title}\n${m.body}`.slice(0, 1900);
    const res = await publicRequest(settings.notify.webhookUrl, JSON.stringify({ text, content: text, allowed_mentions: { parse: [] } }));
    return stamp("webhook", res.status >= 200 && res.status < 300 ? "sent" : "failed", `Webhook HTTP ${res.status}`);
  },
};

let senderOverride: Partial<Record<NotificationChannel, ChannelSender>> | null = null;
/** Test hook. */
export function setChannelSenders(override: Partial<Record<NotificationChannel, ChannelSender>> | null) {
  senderOverride = override;
}

async function sendAll(site: Site, settings: CatalogSettings, message: { title: string; body: string; dedupKey: string }) {
  const deliveries: Delivery[] = [];
  for (const channel of settings.notify.channels.filter((c) => EXTERNAL.includes(c)) as Exclude<NotificationChannel, "in_app">[]) {
    const send = senderOverride?.[channel] ?? senders[channel];
    try {
      deliveries.push(await send(site, settings, message));
    } catch (err) {
      // Never persist raw errors: they may contain URLs with tokens or response bodies.
      const code = (err as { code?: string; status?: number })?.code ?? "error";
      deliveries.push(stamp(channel, "failed", `Delivery failed (${code})`));
    }
  }
  return deliveries;
}

/**
 * Sends every due, undelivered notification of a site. More than MERGE_THRESHOLD due findings are merged into one
 * message (typical after a night window: delivered at the end of quiet hours).
 */
export async function deliverPending(site: Site, now = new Date()) {
  const settings = readCatalogSettings(site.settings);
  const due = await prisma.notification.findMany({ where: { siteId: site.id, deliveredAt: null, deliverAfter: { lte: now } }, orderBy: { createdAt: "asc" }, take: 500 });
  if (!due.length) return { delivered: 0 };
  const t = serverT(siteLocale(site));
  const external = settings.notify.channels.some((c) => EXTERNAL.includes(c));
  const findings = due.filter((n) => n.kind === "finding");
  const others = due.filter((n) => n.kind !== "finding");
  const batches: { notes: Notification[]; title: string; body: string; dedupKey: string }[] = [];
  if (findings.length > MERGE_THRESHOLD) {
    const lines = findings.slice(0, DIGEST_LIST).map((n) => `- ${n.title}${n.body ? `\n  ${n.body.split("\n")[0]}` : ""}`);
    if (findings.length > DIGEST_LIST) lines.push(t("guard.notify.digest.more", { count: findings.length - DIGEST_LIST }));
    lines.push("", t("guard.notify.digest.all", { url: actionsLink(site) }));
    batches.push({ notes: findings, title: t("guard.notify.digest.title", { site: site.title, count: findings.length }), body: lines.join("\n"), dedupKey: `batch:${findings[0].id}` });
  } else {
    for (const n of findings) batches.push({ notes: [n], title: n.title, body: [n.body ?? "", n.link ?? ""].filter(Boolean).join("\n"), dedupKey: n.id });
  }
  for (const n of others) batches.push({ notes: [n], title: n.title, body: [n.body ?? "", n.link && !n.body?.includes(n.link) ? n.link : ""].filter(Boolean).join("\n"), dedupKey: n.id });

  let delivered = 0;
  for (const b of batches) {
    // Claim first so two workers never send the same notification twice.
    const claimed = await prisma.notification.updateMany({ where: { id: { in: b.notes.map((n) => n.id) }, deliveredAt: null }, data: { deliveredAt: now } });
    if (claimed.count !== b.notes.length) continue;
    const deliveries = external ? await sendAll(site, settings, b) : [stamp("in_app", "sent", "In-app only")];
    await prisma.notification.updateMany({ where: { id: { in: b.notes.map((n) => n.id) } }, data: { deliveries: deliveries as unknown as Prisma.InputJsonValue } });
    delivered += b.notes.length;
  }
  return { delivered };
}

/** Sends one test message through the configured channels (settings screen). */
export async function sendTestNotification(site: Site) {
  const settings = readCatalogSettings(site.settings);
  const t = serverT(siteLocale(site));
  return sendAll(site, settings, { title: `EchoRank: ${site.title}`, body: t("guard.notify.digest.all", { url: actionsLink(site) }), dedupKey: `test:${Date.now()}` });
}

export { severityAtLeast };
