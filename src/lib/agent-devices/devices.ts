// Agent devices: machines paired with this server through a device token (`erd_…`) created in Settings. Like
// personal API tokens (src/lib/api-tokens.ts) the secret is shown once and only its SHA-256 hash is stored, but a
// device token opens nothing except /api/daemon/*, and it is checked even when API_TOKEN is not set: a daemon
// receives prompts, so an open local install must still not hand them to any caller.

import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { apiToken, isAuthorized, isSameOrigin } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../http";
import { DEVICE_TOKEN_PREFIX, ONLINE_WINDOW_MS, deviceCapabilities, type DeviceCapabilities, type HeartbeatInput } from "./protocol";

const DISPLAY_CHARS = DEVICE_TOKEN_PREFIX.length + 6;
const BEARER = new RegExp(`^Bearer (${DEVICE_TOKEN_PREFIX}[A-Za-z0-9_-]{20,100})$`);

const hashToken = (secret: string) => createHash("sha256").update(secret).digest("hex");

export type DeviceView = {
  id: string;
  name: string;
  prefix: string;
  hostname: string | null;
  platform: string | null;
  daemonVersion: string | null;
  online: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  capabilities: DeviceCapabilities;
};

/** A device is online while its last heartbeat is younger than ONLINE_WINDOW_MS. */
export const isOnline = (lastSeenAt: Date | null, now = Date.now()) => !!lastSeenAt && now - lastSeenAt.getTime() < ONLINE_WINDOW_MS;

type DeviceRow = Prisma.AgentDeviceGetPayload<object>;

function view(d: DeviceRow, now = Date.now()): DeviceView {
  // Never trust the stored report blindly: a row written by an older daemon must not break the list.
  const capabilities = deviceCapabilities.safeParse(d.capabilities);
  return {
    id: d.id,
    name: d.name,
    prefix: d.prefix,
    hostname: d.hostname,
    platform: d.platform,
    daemonVersion: d.daemonVersion,
    online: isOnline(d.lastSeenAt, now),
    lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
    createdAt: d.createdAt.toISOString(),
    capabilities: capabilities.success ? capabilities.data : { clis: [], multica: null },
  };
}

export async function listDevices(): Promise<DeviceView[]> {
  const rows = await prisma.agentDevice.findMany({ orderBy: { createdAt: "desc" } });
  return rows.map((row) => view(row));
}

/** Creates a device and returns its token: the only time the secret exists outside the daemon's machine. */
export async function createDevice(name: string): Promise<{ device: DeviceView; secret: string }> {
  const secret = `${DEVICE_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = await prisma.agentDevice.create({ data: { name, prefix: `${secret.slice(0, DISPLAY_CHARS)}…`, hash: hashToken(secret) } });
  return { device: view(row), secret };
}

/** Unpairs a device: its token stops working at once and its queued jobs go with it (cascade). */
export async function deleteDevice(id: string): Promise<boolean> {
  const { count } = await prisma.agentDevice.deleteMany({ where: { id } });
  return count > 0;
}

/** The device named by `Authorization: Bearer erd_…`. Always required, also without API_TOKEN. */
export async function authenticateDevice(request: Request): Promise<{ id: string; name: string }> {
  const match = (request.headers.get("authorization") ?? "").match(BEARER);
  const device = match && (await prisma.agentDevice.findUnique({ where: { hash: hashToken(match[1]) }, select: { id: true, name: true } }));
  if (!device) throw new HttpError(401, "Unauthorized");
  return device;
}

/** Stores what the device reports about itself and marks it as seen now. */
export async function recordHeartbeat(deviceId: string, input: HeartbeatInput): Promise<void> {
  await prisma.agentDevice.update({
    where: { id: deviceId },
    data: {
      hostname: input.hostname,
      platform: input.platform,
      daemonVersion: input.daemonVersion,
      capabilities: { clis: input.clis, multica: input.multica },
      lastSeenAt: new Date(),
    },
  });
}

/**
 * Device management: dashboard session or API_TOKEN only, never a personal `ert_` token (a leaked one must not be
 * able to pair a machine that then receives every prompt). Without API_TOKEN only the dashboard itself; creating a
 * device stays allowed there, because device tokens are checked either way.
 */
/** Whether the caller may see devices: everyone without API_TOKEN, otherwise API_TOKEN or the dashboard session (not a personal token). */
export async function canSeeDevices(request: Request): Promise<boolean> {
  const token = apiToken();
  return !token || isAuthorized(request, token);
}

export async function requireDeviceManagement(request: Request) {
  const token = apiToken();
  if (!token) {
    if (!isSameOrigin(request)) throw new HttpError(403, "Without API_TOKEN, this action is only accepted from the dashboard", { code: "same_origin_required" });
    return;
  }
  if (!(await isAuthorized(request, token))) throw new HttpError(403, "Personal API tokens cannot manage devices", { code: "device_management_forbidden" });
}
