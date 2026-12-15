import { CLAIM_WAIT_MS, DAEMON_API_PATH, claimResponse, heartbeatInput, heartbeatResponse, jobResult, type DaemonJob, type HeartbeatInput, type JobResult } from "../agent-devices/protocol";
import type { z } from "zod";

/** The server rejected the device token (revoked or mistyped): retrying cannot help. */
export class UnauthorizedError extends Error {
  constructor() { super("unauthorized"); }
}
/** Any other non-2xx answer, or a 2xx body that does not match the protocol (`status` 0). */
export class DaemonHttpError extends Error {
  constructor(public status: number) { super(`http_${status}`); }
}

export type DaemonClient = {
  heartbeat(input: HeartbeatInput): Promise<z.infer<typeof heartbeatResponse>>;
  /** Long poll; `signal` aborts it when the daemon stops. */
  claim(signal?: AbortSignal): Promise<DaemonJob | null>;
  result(jobId: string, result: JobResult): Promise<void>;
};

/** Outbound-only client for the three daemon endpoints. Errors carry a status, never a response body. */
export function createClient({ server, token, fetch: doFetch = fetch }: { server: string; token: string; fetch?: typeof fetch }): DaemonClient {
  const base = server.replace(/\/+$/, "") + DAEMON_API_PATH;
  async function post(path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await doFetch(base + path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      // A redirect could carry prompts to another origin.
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status === 401) throw new UnauthorizedError();
    if (!res.ok) throw new DaemonHttpError(res.status);
    return res.json().catch(() => undefined);
  }
  const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new DaemonHttpError(0);
    return parsed.data;
  };
  return {
    heartbeat: async (input) => parse(heartbeatResponse, await post("/heartbeat", heartbeatInput.parse(input), 15_000)),
    claim: async (signal) => parse(claimResponse, await post("/jobs/claim", {}, CLAIM_WAIT_MS + 10_000, signal)).job,
    result: async (jobId, result) => { await post(`/jobs/${encodeURIComponent(jobId)}/result`, jobResult.parse(result), 30_000); },
  };
}
