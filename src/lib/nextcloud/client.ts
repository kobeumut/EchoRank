// Minimal Nextcloud OCS client: capabilities, Talk chat messages, admin notifications and webhook_listeners
// registration. Auth is Basic with an app password (never a session); every call goes through serviceRequest, so a
// private Nextcloud (http://localhost:18081) must be listed in TRUSTED_INTERNAL_ORIGINS.
import { createHash } from "node:crypto";
import type { Site } from "@prisma/client";
import { CATALOG_SECRETS, readCatalogSettings } from "../catalog/settings";
import { readIntegrationSecret } from "../secrets";
import { ServiceError, serviceJson } from "../net/service-request";
import { foldTurkish } from "../text/turkish";

export type NextcloudConfig = { baseUrl: string; user: string; appPassword: string };

export class NextcloudNotConfigured extends Error {
  constructor() {
    super("Nextcloud is not configured (URL, user and app password)");
  }
}

/** Connection data of a site, or null when incomplete. */
export function nextcloudConfig(site: Pick<Site, "settings" | "integrations">): NextcloudConfig | null {
  const s = readCatalogSettings(site.settings).nextcloud;
  let appPassword: string | undefined;
  try {
    appPassword = readIntegrationSecret(site.integrations, CATALOG_SECRETS.nextcloudAppPassword);
  } catch {
    appPassword = undefined;
  }
  if (!s.url || !s.user || !appPassword) return null;
  return { baseUrl: s.url.replace(/\/+$/, ""), user: s.user, appPassword };
}

export function requireNextcloud(site: Pick<Site, "settings" | "integrations">): NextcloudConfig {
  const cfg = nextcloudConfig(site);
  if (!cfg) throw new NextcloudNotConfigured();
  return cfg;
}

const authHeader = (cfg: NextcloudConfig) => `Basic ${Buffer.from(`${cfg.user}:${cfg.appPassword}`).toString("base64")}`;

type OcsEnvelope<T> = { ocs?: { meta?: { status?: string; statuscode?: number; message?: string }; data?: T } };

/** OCS call; returns `ocs.data`. Non-2xx and OCS failure statuses raise ServiceError("http"). */
export async function ocs<T>(cfg: NextcloudConfig, method: string, path: string, opts: { json?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<T> {
  const url = new URL(`${cfg.baseUrl}${path}`);
  if (!url.searchParams.has("format")) url.searchParams.set("format", "json");
  const { data } = await serviceJson<OcsEnvelope<T>>(url.href, {
    method,
    json: opts.json,
    timeoutMs: opts.timeoutMs,
    headers: { authorization: authHeader(cfg), "OCS-APIRequest": "true", ...opts.headers },
  });
  const code = data?.ocs?.meta?.statuscode;
  if (code !== undefined && code !== 100 && code !== 200 && !(code >= 200 && code < 300)) {
    throw new ServiceError("http", `Nextcloud OCS status ${code}`, code);
  }
  return data?.ocs?.data as T;
}

/** Plain JSON call to an app REST API (Deck) with the same credentials. */
export async function ncJson<T>(cfg: NextcloudConfig, method: string, path: string, opts: { json?: unknown; headers?: Record<string, string> } = {}) {
  return serviceJson<T>(`${cfg.baseUrl}${path}`, {
    method,
    json: opts.json,
    headers: { authorization: authHeader(cfg), "OCS-APIRequest": "true", ...opts.headers },
  });
}

export type WorkhubCapability = { version: string; apiVersion: string; taskBackend: string; deckSupported: boolean; modules: Record<string, boolean> };
export type NextcloudCapabilities = {
  version: string;
  workhub: WorkhubCapability | null;
  deck: { version: string; apiVersions: string[] } | null;
  talk: { chat: boolean; bots: boolean; markdown: boolean } | null;
  adminNotifications: boolean;
};

type RawCapabilities = {
  version?: { string?: string };
  capabilities?: {
    workhub?: WorkhubCapability;
    deck?: { version?: string; apiVersions?: string[] };
    spreed?: { features?: string[] };
    notifications?: { "admin-notifications"?: string[] };
  };
};

export async function getCapabilities(cfg: NextcloudConfig): Promise<NextcloudCapabilities> {
  const data = await ocs<RawCapabilities>(cfg, "GET", "/ocs/v2.php/cloud/capabilities");
  const caps = data?.capabilities ?? {};
  const features = caps.spreed?.features ?? [];
  return {
    version: data?.version?.string ?? "",
    workhub: caps.workhub ? { ...caps.workhub, modules: caps.workhub.modules ?? {} } : null,
    deck: caps.deck ? { version: caps.deck.version ?? "", apiVersions: caps.deck.apiVersions ?? [] } : null,
    talk: caps.spreed ? { chat: features.includes("chat-v2"), bots: features.includes("bots-v1"), markdown: features.includes("markdown-messages") } : null,
    adminNotifications: (caps.notifications?.["admin-notifications"] ?? []).includes("ocs"),
  };
}

/** a >= b for dotted versions ("1.19.2" >= "1.18"). */
export function versionAtLeast(a: string, b: string): boolean {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

// ---- Talk ----

export type TalkRoom = { token: string; displayName: string; type: number };

export async function listTalkRooms(cfg: NextcloudConfig): Promise<TalkRoom[]> {
  const rooms = await ocs<{ token: string; displayName: string; type: number }[]>(cfg, "GET", "/ocs/v2.php/apps/spreed/api/v4/room");
  return (rooms ?? []).map((r) => ({ token: r.token, displayName: r.displayName, type: r.type }));
}

/** Finds a conversation by name, case- and Turkish-diacritics-insensitive ("Site Kontrolu" matches "Site Kontrolü"). */
export function findRoomByName(rooms: TalkRoom[], name: string): TalkRoom | null {
  const want = foldTurkish(name);
  return rooms.find((r) => foldTurkish(r.displayName) === want) ?? null;
}

const TALK_MAX = 32_000;

/**
 * Posts a chat message as the configured user. `dedupKey` becomes Talk's referenceId (sha256), so a retried send is
 * recognisable in the conversation.
 */
export async function sendTalkMessage(cfg: NextcloudConfig, token: string, message: string, dedupKey?: string) {
  if (!/^[a-z0-9]{4,32}$/i.test(token)) throw new ServiceError("invalid_url", "Invalid Talk conversation token");
  const referenceId = dedupKey ? createHash("sha256").update(dedupKey).digest("hex") : undefined;
  await ocs(cfg, "POST", `/ocs/v2.php/apps/spreed/api/v1/chat/${token}`, {
    json: { message: message.slice(0, TALK_MAX), ...(referenceId ? { referenceId } : {}) },
  });
}

// ---- Notifications app (admin notifications) ----

export async function sendAdminNotification(cfg: NextcloudConfig, userId: string, shortMessage: string, longMessage?: string) {
  await ocs(cfg, "POST", `/ocs/v2.php/apps/notifications/api/v2/admin_notifications/${encodeURIComponent(userId)}`, {
    json: { shortMessage: shortMessage.slice(0, 255), ...(longMessage ? { longMessage: longMessage.slice(0, 4000) } : {}) },
  });
}

// ---- webhook_listeners (NC 30+, Deck card events need Deck >= 1.18) ----

export type WebhookRegistration = { id: number; uri: string; event: string };

export async function listWebhooks(cfg: NextcloudConfig): Promise<WebhookRegistration[]> {
  return (await ocs<WebhookRegistration[]>(cfg, "GET", "/ocs/v2.php/apps/webhook_listeners/api/v1/webhooks")) ?? [];
}

export async function registerWebhook(cfg: NextcloudConfig, opts: { uri: string; event: string; secretHeader: string; secret: string; eventFilter?: unknown }) {
  return ocs<WebhookRegistration>(cfg, "POST", "/ocs/v2.php/apps/webhook_listeners/api/v1/webhooks", {
    json: {
      httpMethod: "POST",
      uri: opts.uri,
      event: opts.event,
      authMethod: "header",
      authData: { [opts.secretHeader]: opts.secret },
      ...(opts.eventFilter ? { eventFilter: opts.eventFilter } : {}),
    },
  });
}

export async function deleteWebhook(cfg: NextcloudConfig, id: number) {
  await ocs(cfg, "DELETE", `/ocs/v2.php/apps/webhook_listeners/api/v1/webhooks/${id}`);
}
