import { DEVICE_TOKEN_PREFIX } from "../agent-devices/protocol";

/** A mistake the user can fix (a flag, a URL, a missing login): shown as one line, no stack trace. */
export class UsageError extends Error {}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The token and every prompt travel to this URL, so it must be https unless it is this machine or the user
 * said `--insecure`. Returns the URL without a trailing slash.
 */
export function checkServerUrl(value: string, insecure = false): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new UsageError(`Not a URL: ${value}`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UsageError("The server URL must start with https:// (or http:// for localhost)");
  if (url.username || url.password) throw new UsageError("The server URL must not contain credentials");
  if (url.protocol === "http:" && !LOCAL_HOSTS.has(url.hostname) && !insecure) {
    throw new UsageError(`Refusing http://${url.host}: the device token and prompts would travel unencrypted. Use https, or pass --insecure.`);
  }
  return (url.origin + url.pathname).replace(/\/+$/, "");
}

/** Device tokens only: a personal API token (`ert_…`) must never end up in a daemon's config. The value is not echoed. */
export function checkToken(value: string | undefined): string {
  const token = value?.trim();
  if (!token) throw new UsageError("Missing the device token (--token, ECHORANK_DEVICE_TOKEN, or standard input)");
  // Printable ASCII only: anything else is illegal in a header, and fetch would quote the token in its error.
  if (!token.startsWith(DEVICE_TOKEN_PREFIX) || !/^[\x21-\x7e]+$/.test(token)) throw new UsageError(`That is not a device token: it must start with "${DEVICE_TOKEN_PREFIX}" (create one in Settings -> Agent devices)`);
  return token;
}

export const DEFAULT_CONCURRENCY = 2;
/** Prompts run at the same time. Each one is a full agent CLI process, hence the low ceiling. */
export function checkConcurrency(value: string | number): number {
  const concurrency = Number(value);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new UsageError("--concurrency must be a whole number from 1 to 8");
  return concurrency;
}
