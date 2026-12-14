// Requests to operator-configured services (Nextcloud, Dify). These often live on a private network or on the same
// host (Nextcloud on http://localhost:18081), which the public SSRF guard rejects. Only exact origins listed in
// TRUSTED_INTERNAL_ORIGINS (scheme + host + port) may be private or plain HTTP; everything else must be a public
// HTTPS address and goes through the DNS-pinned fetch. Redirects are never followed, bodies are size-capped,
// and errors never echo credentials or response bodies.
import { pinnedFetch } from "../distribution/net";

export type ServiceErrorCode = "untrusted_origin" | "invalid_url" | "timeout" | "network" | "too_large" | "http";

export class ServiceError extends Error {
  constructor(public code: ServiceErrorCode, message: string, public status?: number) {
    super(message);
  }
}

/** Normalized origins from TRUSTED_INTERNAL_ORIGINS (comma or whitespace separated). */
export function trustedOrigins(): Set<string> {
  const out = new Set<string>();
  for (const raw of (process.env.TRUSTED_INTERNAL_ORIGINS ?? "").split(/[\s,]+/).filter(Boolean)) {
    try {
      const u = new URL(raw);
      if (u.protocol === "http:" || u.protocol === "https:") out.add(u.origin);
    } catch { /* ignore malformed entries */ }
  }
  return out;
}

export function isTrustedOrigin(raw: string): boolean {
  try {
    return trustedOrigins().has(new URL(raw).origin);
  } catch {
    return false;
  }
}

/**
 * Validates a base URL entered in the settings. Returns the normalized base (no trailing slash) or a reason the
 * value is not accepted, so the UI can tell the operator to add the origin to TRUSTED_INTERNAL_ORIGINS.
 */
export function checkServiceBaseUrl(raw: string): { ok: true; base: string } | { ok: false; reason: "invalid_url" | "credentials" | "needs_https_or_trusted" } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (!["http:", "https:"].includes(u.protocol)) return { ok: false, reason: "invalid_url" };
  if (u.username || u.password) return { ok: false, reason: "credentials" };
  if (u.protocol === "http:" && !trustedOrigins().has(u.origin)) return { ok: false, reason: "needs_https_or_trusted" };
  return { ok: true, base: `${u.origin}${u.pathname.replace(/\/+$/, "")}` };
}

export type ServiceResponse = { status: number; headers: Headers; text: string };

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ServiceError("too_large", "Service response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function serviceRequest(raw: string, init: RequestInit & { timeoutMs?: number; maxBytes?: number } = {}): Promise<ServiceResponse> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ServiceError("invalid_url", "Invalid service URL");
  }
  if (url.username || url.password) throw new ServiceError("invalid_url", "Credentials in URLs are not allowed");
  const trusted = trustedOrigins().has(url.origin);
  if (!trusted && url.protocol !== "https:") throw new ServiceError("untrusted_origin", "Plain HTTP is only allowed for TRUSTED_INTERNAL_ORIGINS");
  const { timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, ...rest } = init;
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    const requestInit: RequestInit = { ...rest, redirect: "manual", signal };
    res = trusted ? await fetch(url, requestInit) : await pinnedFetch(url.href, requestInit);
  } catch (err) {
    if ((err as Error)?.name === "TimeoutError" || signal.aborted) throw new ServiceError("timeout", "Service request timed out");
    if ((err as { status?: number })?.status === 400) throw new ServiceError("untrusted_origin", "Service must resolve to a public address or be listed in TRUSTED_INTERNAL_ORIGINS");
    throw new ServiceError("network", "Service unreachable");
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new ServiceError("http", `Service redirected (HTTP ${res.status}); use the final URL`, res.status);
  }
  return { status: res.status, headers: res.headers, text: await readCapped(res, maxBytes) };
}

/** JSON request helper: throws ServiceError("http") for non-2xx statuses with only the status in the message. */
export async function serviceJson<T = unknown>(raw: string, init: RequestInit & { timeoutMs?: number; maxBytes?: number; json?: unknown } = {}): Promise<{ status: number; headers: Headers; data: T }> {
  const { json, headers, ...rest } = init;
  const h = new Headers(headers);
  h.set("accept", "application/json");
  if (json !== undefined) h.set("content-type", "application/json");
  const res = await serviceRequest(raw, { ...rest, headers: h, body: json !== undefined ? JSON.stringify(json) : rest.body });
  if (res.status < 200 || res.status >= 300) {
    if (res.status === 304) return { status: 304, headers: res.headers, data: undefined as T };
    throw new ServiceError("http", `Service answered HTTP ${res.status}`, res.status);
  }
  try {
    return { status: res.status, headers: res.headers, data: (res.text ? JSON.parse(res.text) : undefined) as T };
  } catch {
    throw new ServiceError("http", "Service returned invalid JSON", res.status);
  }
}
