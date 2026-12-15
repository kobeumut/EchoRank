// Personal API tokens: generated in Settings, stored as SHA-256 hashes, shown once. A token works like the
// API_TOKEN bearer (MCP, REST) once API_TOKEN is configured; without API_TOKEN the API is open and tokens are
// neither needed nor issued. Token management itself only accepts the dashboard session or API_TOKEN, so a leaked
// personal token cannot mint more tokens or hide itself.

import { createHash, randomBytes } from "node:crypto";
import { apiToken, isAuthorized, isSameOrigin } from "./auth";
import { prisma } from "./db";
import { HttpError } from "./http";

export const TOKEN_PREFIX = "ert_";
const DISPLAY_CHARS = TOKEN_PREFIX.length + 6;
/** lastUsedAt is refreshed at most this often per token, so busy MCP clients do not write on every call. */
const TOUCH_INTERVAL_MS = 60_000;

export const MANAGEMENT_PATH = "/api/settings/tokens";
/** Closed to personal tokens: managing tokens, and pairing devices (a device receives every prompt sent to it). */
const SESSION_ONLY_PATHS = [MANAGEMENT_PATH, "/api/settings/devices"];

const hashToken = (secret: string) => createHash("sha256").update(secret).digest("hex");

export type ApiTokenView = { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null };

const view = (t: { id: string; name: string; prefix: string; createdAt: Date; lastUsedAt: Date | null }): ApiTokenView => ({
  id: t.id,
  name: t.name,
  prefix: t.prefix,
  createdAt: t.createdAt.toISOString(),
  lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
});

export async function listApiTokens(): Promise<ApiTokenView[]> {
  const rows = await prisma.apiToken.findMany({ orderBy: { createdAt: "desc" } });
  return rows.map(view);
}

/** Creates a token and returns its secret: the only time the secret exists outside the client. */
export async function createApiToken(name: string): Promise<{ token: ApiTokenView; secret: string }> {
  const secret = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = await prisma.apiToken.create({ data: { name, prefix: `${secret.slice(0, DISPLAY_CHARS)}…`, hash: hashToken(secret) } });
  return { token: view(row), secret };
}

export async function deleteApiToken(id: string): Promise<boolean> {
  const { count } = await prisma.apiToken.deleteMany({ where: { id } });
  return count > 0;
}

/** True when `Authorization: Bearer ert_…` names a stored token. Unknown or malformed values are false. */
export async function isPersonalToken(request: Request, now = Date.now()): Promise<boolean> {
  const header = request.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer (ert_[A-Za-z0-9_-]{20,100})$/);
  if (!match) return false;
  const row = await prisma.apiToken.findUnique({ where: { hash: hashToken(match[1]) }, select: { id: true, lastUsedAt: true } });
  if (!row) return false;
  if (!row.lastUsedAt || now - row.lastUsedAt.getTime() > TOUCH_INTERVAL_MS) {
    // Best effort: a failed bookkeeping write must not fail the request.
    await prisma.apiToken.update({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } }).catch(() => undefined);
  }
  return true;
}

/**
 * The API guard with API_TOKEN set: the master bearer or dashboard session (see isAuthorized), or a personal token
 * on any path except token and device management.
 */
export async function isApiRequestAuthorized(request: Request, token: string, pathname = new URL(request.url).pathname): Promise<boolean> {
  if (await isAuthorized(request, token)) return true;
  if (SESSION_ONLY_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))) return false;
  return isPersonalToken(request);
}

/**
 * Token management: dashboard session or API_TOKEN only (the proxy already rejected everything else). Without
 * API_TOKEN, reads are allowed from the dashboard and creation is refused, because tokens would protect nothing.
 */
export async function requireTokenManagement(request: Request, { create = false } = {}) {
  const token = apiToken();
  if (!token) {
    if (!isSameOrigin(request)) throw new HttpError(403, "Without API_TOKEN, this action is only accepted from the dashboard", { code: "same_origin_required" });
    if (create) throw new HttpError(409, "Set API_TOKEN on the server first: without it the API is open and tokens are not checked", { code: "api_token_not_configured" });
    return;
  }
  if (!(await isAuthorized(request, token))) throw new HttpError(403, "Personal API tokens cannot manage tokens", { code: "token_management_forbidden" });
}
