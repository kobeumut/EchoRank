// Settings screen helpers: connection test (version, Workhub/Deck, Talk room) and webhook_listeners registration.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Site } from "@prisma/client";
import { prisma } from "../db";
import { HttpError } from "../http";
import { asIntegrationRecord, readIntegrationSecret, sealIntegrations } from "../secrets";
import { CATALOG_SECRETS, readCatalogSettings } from "../catalog/settings";
import { siteBaseUrl } from "../notifications";
import { chooseProvider, taskContext, clearTaskContextCache } from "../tasks/sync";
import { ServiceError } from "../net/service-request";
import { findRoomByName, getCapabilities, listTalkRooms, listWebhooks, nextcloudConfig, registerWebhook, versionAtLeast } from "./client";

export const WEBHOOK_SECRET_HEADER = "X-EchoRank-Secret";
export const DECK_CARD_UPDATED = "OCA\\Deck\\Event\\CardUpdatedEvent";

const errorCode = (err: unknown) => (err instanceof ServiceError ? (err.status ? `${err.code}_${err.status}` : err.code) : "error");

export async function testNextcloud(site: Site) {
  const cfg = nextcloudConfig(site);
  if (!cfg) return { ok: false, error: "not_configured" as const };
  const settings = readCatalogSettings(site.settings);
  try {
    const caps = await getCapabilities(cfg);
    const provider = chooseProvider(caps, settings.tasks.provider);
    let room: { token: string; displayName: string } | null = null;
    let roomError: string | null = null;
    if (caps.talk) {
      try {
        room = findRoomByName(await listTalkRooms(cfg), settings.notify.talk.roomName);
      } catch (err) {
        roomError = errorCode(err);
      }
    }
    let project: { id: number; url: string | null } | null = null;
    let projectError: string | null = null;
    if (settings.tasks.enabled && provider) {
      try {
        clearTaskContextCache();
        const ctx = await taskContext(site);
        if (ctx) project = { id: ctx.layout.projectId, url: ctx.layout.url ?? null };
      } catch (err) {
        projectError = errorCode(err);
      }
    }
    return {
      ok: true,
      version: caps.version,
      workhub: caps.workhub ? { version: caps.workhub.version, taskBackend: caps.workhub.taskBackend, projects: caps.workhub.modules.projects !== false } : null,
      deck: caps.deck ? { version: caps.deck.version, doneField: versionAtLeast(caps.deck.version, "1.12"), webhookEvents: versionAtLeast(caps.deck.version, "1.18") } : null,
      provider,
      talk: caps.talk ? { available: true, roomName: settings.notify.talk.roomName, room, error: roomError } : { available: false, roomName: settings.notify.talk.roomName, room: null, error: null },
      adminNotifications: caps.adminNotifications,
      project,
      projectError,
    };
  } catch (err) {
    return { ok: false, error: errorCode(err) };
  }
}

/** Registers (or reuses) a webhook_listeners hook for Deck card updates that points at this server. */
export async function setupNextcloudWebhook(site: Site, opts: { callbackBase?: string } = {}) {
  const cfg = nextcloudConfig(site);
  if (!cfg) throw new HttpError(400, "Nextcloud is not configured", { code: "not_configured" });
  const caps = await getCapabilities(cfg);
  if (!caps.deck || !versionAtLeast(caps.deck.version, "1.18")) throw new HttpError(409, "Deck 1.18+ is required for card webhooks; polling stays active", { code: "deck_too_old" });
  const base = (opts.callbackBase ?? siteBaseUrl(site)).replace(/\/+$/, "");
  const uri = `${base}/api/integrations/nextcloud/webhook/${site.id}`;
  let secret: string | undefined;
  try {
    secret = readIntegrationSecret(site.integrations, CATALOG_SECRETS.nextcloudWebhookSecret);
  } catch { /* regenerate */ }
  if (!secret) {
    secret = randomBytes(24).toString("hex");
    const record = asIntegrationRecord(site.integrations);
    record[CATALOG_SECRETS.nextcloudWebhookSecret] = secret;
    await prisma.site.update({ where: { id: site.id }, data: { integrations: sealIntegrations(record) } });
  }
  try {
    const existing = (await listWebhooks(cfg)).find((w) => w.uri === uri && w.event === DECK_CARD_UPDATED);
    if (existing) return { id: existing.id, uri, reused: true };
    const created = await registerWebhook(cfg, { uri, event: DECK_CARD_UPDATED, secretHeader: WEBHOOK_SECRET_HEADER, secret });
    return { id: created?.id ?? null, uri, reused: false };
  } catch (err) {
    throw new HttpError(502, "Nextcloud refused the webhook registration (admin rights and the webhook_listeners app are required)", { code: errorCode(err) });
  }
}

/** Constant-time check of the shared secret header of an incoming Nextcloud webhook. */
export function verifyWebhookSecret(site: Pick<Site, "integrations">, presented: string | null): boolean {
  let secret: string | undefined;
  try {
    secret = readIntegrationSecret(site.integrations, CATALOG_SECRETS.nextcloudWebhookSecret);
  } catch {
    return false;
  }
  if (!secret || !presented) return false;
  const a = Buffer.from(secret);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}
