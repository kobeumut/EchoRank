import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { SESSION_COOKIE, sessionValue } from "@/lib/auth";
import { createApiToken } from "@/lib/api-tokens";
import { authenticateDevice, createDevice, listDevices } from "@/lib/agent-devices/devices";
import { askDevice, claimJob, completeJob, sweepExpiredJobs } from "@/lib/agent-devices/jobs";
import { HEARTBEAT_INTERVAL_MS, ONLINE_WINDOW_MS, type HeartbeatInput, type JobResult } from "@/lib/agent-devices/protocol";
import type { CliConfig, CliTarget } from "@/lib/visibility-cli";
import * as heartbeatRoute from "@/app/api/daemon/heartbeat/route";
import * as claimRoute from "@/app/api/daemon/jobs/claim/route";
import * as resultRoute from "@/app/api/daemon/jobs/[id]/result/route";
import * as devicesRoute from "@/app/api/settings/devices/route";
import * as deviceRoute from "@/app/api/settings/devices/[id]/route";
import { proxy } from "@/proxy";
import { ctx, resetDb } from "./helpers";

const MASTER = "master-token";
const ORIGIN = { origin: "http://localhost:3000" };

function request(path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: init.method ?? "GET",
    headers: { host: "localhost:3000", ...(init.body !== undefined && { "content-type": "application/json" }), ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const passes = (res: Response) => res.headers.get("x-middleware-next") === "1";
const none = undefined as never;

const HEARTBEAT: HeartbeatInput = {
  hostname: "studio.local",
  platform: "darwin",
  daemonVersion: "0.1.0",
  clis: [{ cli: "claude", version: "2.1.0", models: [{ id: "sonnet", label: "Sonnet" }] }],
  multica: { daemonRunning: true, enabled: true, agents: [{ id: "writer", name: "Writer", provider: "claude" }] },
};
const beat = (secret: string, body: unknown = HEARTBEAT) => heartbeatRoute.POST(request("/api/daemon/heartbeat", { method: "POST", headers: bearer(secret), body }), none);

/** A paired device that has just sent a heartbeat. */
async function onlineDevice(name = "Studio") {
  const { device, secret } = await createDevice(name);
  expect((await beat(secret)).status).toBe(200);
  return { id: device.id, secret };
}
const target = (deviceId: string, extra: Partial<CliTarget> = {}): CliTarget => ({ deviceId, deviceName: "Studio", via: "direct", available: true, ...extra });
const config = (deviceId: string, extra: Partial<CliTarget> = {}, model?: string): CliConfig & { device: CliTarget } => ({ cli: "claude", bin: "", model, device: target(deviceId, extra) });
const FAST = { pollMs: 10 };
const code = (promise: Promise<unknown>) => promise.then(() => "resolved", (error: { code?: string }) => error.code);

/** Plays the daemon once: claims the next job and reports `result`. */
async function answerNext(deviceId: string, result: JobResult) {
  const job = await claimJob(deviceId, { waitMs: 2_000, pollMs: 10 });
  if (!job) throw new Error("no job was queued");
  expect(await completeJob(deviceId, job.id, result)).toBe(true);
  return job;
}

beforeEach(async () => {
  await resetDb();
  await prisma.apiToken.deleteMany();
  delete process.env.API_TOKEN;
});
afterEach(() => { delete process.env.API_TOKEN; });
afterAll(() => prisma.$disconnect());

describe("device tokens", () => {
  it("are shown once, stored as a hash, and required even without API_TOKEN", async () => {
    const { device, secret } = await createDevice("Studio");
    expect(secret).toMatch(/^erd_[A-Za-z0-9_-]{43}$/);
    expect(device.prefix.startsWith(secret.slice(0, 10))).toBe(true);
    expect(device).toMatchObject({ online: false, lastSeenAt: null, capabilities: { clis: [], multica: null } });
    expect((await prisma.agentDevice.findUniqueOrThrow({ where: { id: device.id } })).hash).not.toContain(secret);
    expect(JSON.stringify(await listDevices())).not.toContain(secret);

    expect(await authenticateDevice(request("/api/daemon/heartbeat", { headers: bearer(secret) }))).toEqual({ id: device.id, name: "Studio" });
    const { secret: personal } = await createApiToken("Claude Code");
    for (const headers of [bearer(`${secret}x`), bearer("erd_unknownunknownunknownunknown"), bearer(personal), bearer(MASTER), { authorization: secret }, {}]) {
      for (const apiToken of ["", MASTER]) {
        process.env.API_TOKEN = apiToken;
        expect((await heartbeatRoute.POST(request("/api/daemon/heartbeat", { method: "POST", headers, body: HEARTBEAT }), none)).status).toBe(401);
        expect((await claimRoute.POST(request("/api/daemon/jobs/claim", { method: "POST", headers, body: {} }), none)).status).toBe(401);
        expect((await resultRoute.POST(request("/api/daemon/jobs/x/result", { method: "POST", headers, body: { kind: "text", text: "hi" } }), ctx("x"))).status).toBe(401);
      }
    }
  });

  it("pass the proxy on /api/daemon only, and stop working when the device is removed", async () => {
    process.env.API_TOKEN = MASTER;
    const { device, secret } = await createDevice("Studio");
    // The proxy lets daemon calls through to the route (which authenticates them), with or without a token.
    expect(passes(await proxy(request("/api/daemon/heartbeat", { method: "POST", headers: bearer(secret) })))).toBe(true);
    expect(passes(await proxy(request("/api/daemon/jobs/claim", { method: "POST" })))).toBe(true);
    expect((await proxy(request("/api/sites", { headers: bearer(secret) }))).status).toBe(401);
    expect((await proxy(request("/api/settings/devices", { headers: bearer(secret) }))).status).toBe(401);
    expect((await proxy(request("/api/daemonx", { headers: bearer(secret) }))).status).toBe(401);

    const del = await deviceRoute.DELETE(request(`/api/settings/devices/${device.id}`, { method: "DELETE", headers: bearer(MASTER) }), ctx(device.id));
    expect(del.status).toBe(204);
    expect((await beat(secret)).status).toBe(401);
    expect((await deviceRoute.DELETE(request(`/api/settings/devices/${device.id}`, { method: "DELETE", headers: bearer(MASTER) }), ctx(device.id))).status).toBe(404);
  });
});

describe("device management", () => {
  it("accepts the master token and the dashboard session, never a personal token", async () => {
    process.env.API_TOKEN = MASTER;
    const { secret: personal } = await createApiToken("Claude Code");
    expect(passes(await proxy(request("/api/sites", { headers: bearer(personal) })))).toBe(true);
    expect((await proxy(request("/api/settings/devices", { headers: bearer(personal) }))).status).toBe(401);
    expect((await proxy(request("/api/settings/devices/abc", { method: "DELETE", headers: bearer(personal) }))).status).toBe(401);
    // Defence in depth: the routes refuse a personal token even if the proxy were bypassed.
    expect((await devicesRoute.GET(request("/api/settings/devices", { headers: bearer(personal) }), none)).status).toBe(403);
    expect((await devicesRoute.POST(request("/api/settings/devices", { method: "POST", headers: bearer(personal), body: { name: "x" } }), none)).status).toBe(403);
    expect((await deviceRoute.DELETE(request("/api/settings/devices/abc", { method: "DELETE", headers: bearer(personal) }), ctx("abc"))).status).toBe(403);
    expect((await devicesRoute.GET(request("/api/settings/devices"), none)).status).toBe(403);

    const created = await devicesRoute.POST(request("/api/settings/devices", { method: "POST", headers: bearer(MASTER), body: { name: "  Studio  " } }), none);
    expect(created.status).toBe(201);
    const { device, secret } = (await created.json()) as { device: { id: string; name: string }; secret: string };
    expect(device.name).toBe("Studio");
    expect(secret.startsWith("erd_")).toBe(true);
    expect((await devicesRoute.POST(request("/api/settings/devices", { method: "POST", headers: bearer(MASTER), body: { name: "" } }), none)).status).toBe(400);

    const headers = { cookie: `${SESSION_COOKIE}=${await sessionValue(MASTER)}`, ...ORIGIN };
    expect(passes(await proxy(request("/api/settings/devices", { headers })))).toBe(true);
    const list = (await (await devicesRoute.GET(request("/api/settings/devices", { headers }), none)).json()) as { devices: { id: string }[] };
    expect(list.devices.map((d) => d.id)).toEqual([device.id]);
    expect(JSON.stringify(list)).not.toContain(secret);
    // A session cookie only counts on same-origin writes.
    expect((await deviceRoute.DELETE(request(`/api/settings/devices/${device.id}`, { method: "DELETE", headers: { cookie: headers.cookie } }), ctx(device.id))).status).toBe(403);
    expect((await deviceRoute.DELETE(request(`/api/settings/devices/${device.id}`, { method: "DELETE", headers }), ctx(device.id))).status).toBe(204);
  });

  it("without API_TOKEN works from the dashboard only, creation included", async () => {
    expect((await devicesRoute.GET(request("/api/settings/devices"), none)).status).toBe(403);
    expect((await devicesRoute.POST(request("/api/settings/devices", { method: "POST", headers: { origin: "https://evil.example" }, body: { name: "x" } }), none)).status).toBe(403);
    const created = await devicesRoute.POST(request("/api/settings/devices", { method: "POST", headers: ORIGIN, body: { name: "Laptop" } }), none);
    expect(created.status).toBe(201);
    const { device } = (await created.json()) as { device: { id: string } };
    expect(((await (await devicesRoute.GET(request("/api/settings/devices", { headers: ORIGIN }), none)).json()) as { devices: unknown[] }).devices).toHaveLength(1);
    expect((await deviceRoute.DELETE(request(`/api/settings/devices/${device.id}`, { method: "DELETE" }), ctx(device.id))).status).toBe(403);
    expect((await deviceRoute.DELETE(request(`/api/settings/devices/${device.id}`, { method: "DELETE", headers: ORIGIN }), ctx(device.id))).status).toBe(204);
  });
});

describe("heartbeat", () => {
  it("stores what the device reports and marks it online for the window", async () => {
    const { device, secret } = await createDevice("Studio");
    const res = await beat(secret);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ device: { id: device.id, name: "Studio" }, heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS });

    const [seen] = await listDevices();
    expect(seen).toMatchObject({ hostname: "studio.local", platform: "darwin", daemonVersion: "0.1.0", online: true, capabilities: { clis: HEARTBEAT.clis, multica: HEARTBEAT.multica } });
    expect(seen.lastSeenAt).not.toBeNull();

    await prisma.agentDevice.update({ where: { id: device.id }, data: { lastSeenAt: new Date(Date.now() - ONLINE_WINDOW_MS - 1_000) } });
    expect((await listDevices())[0].online).toBe(false);
    // A report this server cannot read (older or newer daemon) lists as "nothing available" instead of failing.
    await prisma.agentDevice.update({ where: { id: device.id }, data: { capabilities: { clis: "claude" } } });
    expect((await listDevices())[0].capabilities).toEqual({ clis: [], multica: null });
  });

  it("rejects a malformed report", async () => {
    const { device, secret } = await createDevice("Studio");
    expect((await beat(secret, { ...HEARTBEAT, clis: [{ cli: "bash", models: [] }] })).status).toBe(400);
    expect((await beat(secret, { ...HEARTBEAT, clis: [{ cli: "claude", models: [{ id: "--dangerous", label: "x" }] }] })).status).toBe(400);
    expect((await beat(secret, {})).status).toBe(400);
    expect((await prisma.agentDevice.findUniqueOrThrow({ where: { id: device.id } })).lastSeenAt).toBeNull();
  });
});

describe("jobs", () => {
  const claudeOut = (text: string) => JSON.stringify({ type: "result", is_error: false, result: text });

  it("round-trips a direct CLI run through claim and result, then forgets the prompt", async () => {
    const { id, secret } = await onlineDevice();
    const asked = askDevice("best running shoes?", config(id, {}, "sonnet"), 5_000, FAST);

    let job: { id: string; timeoutMs: number } | null = null;
    for (let i = 0; i < 100 && !job; i++) {
      const res = await claimRoute.POST(request("/api/daemon/jobs/claim", { method: "POST", headers: bearer(secret), body: {} }), none);
      expect(res.status).toBe(200);
      ({ job } = (await res.json()) as { job: { id: string; timeoutMs: number } | null });
      if (job) expect(job).toMatchObject({ cli: "claude", via: "direct", model: "sonnet", prompt: "best running shoes?" });
    }
    expect(job).not.toBeNull();
    expect(job).not.toHaveProperty("multicaAgentId");
    // What is left of the asker's budget, not more.
    expect(job!.timeoutMs).toBeGreaterThan(1_000);
    expect(job!.timeoutMs).toBeLessThanOrEqual(5_000);
    expect((await prisma.agentJob.findUniqueOrThrow({ where: { id: job!.id } })).status).toBe("running");

    const body = { kind: "cli", stdout: claudeOut("Try the Pegasus."), stderr: "", code: 0 };
    const res = await resultRoute.POST(request(`/api/daemon/jobs/${job!.id}/result`, { method: "POST", headers: bearer(secret), body }), ctx(job!.id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await asked).toEqual({ text: "Try the Pegasus.", citations: [] });
    expect(await prisma.agentJob.count()).toBe(0);
    // A second report for the same job has nothing to land on.
    expect((await resultRoute.POST(request(`/api/daemon/jobs/${job!.id}/result`, { method: "POST", headers: bearer(secret), body }), ctx(job!.id))).status).toBe(404);
  });

  it("returns multica text as the answer and passes the agent id along", async () => {
    const { id } = await onlineDevice();
    const asked = askDevice("write a post", config(id, { via: "multica", multicaAgentId: "writer" }), 5_000, FAST);
    const job = await answerNext(id, { kind: "text", text: "Here is the post." });
    expect(job).toMatchObject({ via: "multica", multicaAgentId: "writer", prompt: "write a post" });
    expect(job).not.toHaveProperty("model");
    expect(await asked).toEqual({ text: "Here is the post.", citations: [] });
    expect(await prisma.agentJob.count()).toBe(0);
  });

  it("turns error results and failed CLI runs into ProviderErrors", async () => {
    const { id } = await onlineDevice();
    const limited = code(askDevice("q", config(id), 5_000, FAST));
    await answerNext(id, { kind: "error", code: "rate_limited" });
    expect(await limited).toBe("rate_limited");

    const garbage = code(askDevice("q", config(id), 5_000, FAST));
    await answerNext(id, { kind: "cli", stdout: "not json", stderr: "", code: 0 });
    expect(await garbage).toBe("invalid_response");

    const crashed = code(askDevice("q", config(id), 5_000, FAST));
    await answerNext(id, { kind: "cli", stdout: "", stderr: "boom", code: 1 });
    expect(await crashed).toBe("provider_error");
    expect(await prisma.agentJob.count()).toBe(0);
  });

  it("times out when nobody answers, and drops the late result", async () => {
    const { id } = await onlineDevice();
    const unclaimed = code(askDevice("q", config(id), 80, FAST));
    expect(await unclaimed).toBe("timeout");
    expect(await prisma.agentJob.count()).toBe(0);

    // Claimed but never finished in time: the daemon's late report is refused.
    const row = await prisma.agentJob.create({ data: { deviceId: id, cli: "claude", prompt: "q", timeoutMs: 60_000, expiresAt: new Date(Date.now() + 75_000) } });
    const job = await claimJob(id, { waitMs: 0 });
    expect(job?.id).toBe(row.id);
    await prisma.agentJob.delete({ where: { id: row.id } });
    expect(await completeJob(id, row.id, { kind: "text", text: "late" })).toBe(false);
  });

  it("does not queue for a missing, offline or unavailable device", async () => {
    const { device } = await createDevice("Never seen");
    const stale = await onlineDevice("Stale");
    await prisma.agentDevice.update({ where: { id: stale.id }, data: { lastSeenAt: new Date(Date.now() - ONLINE_WINDOW_MS - 1_000) } });
    const online = await onlineDevice("Online");

    expect(await code(askDevice("q", config("missing"), 5_000, FAST))).toBe("not_configured");
    expect(await code(askDevice("q", config(device.id), 5_000, FAST))).toBe("not_configured");
    expect(await code(askDevice("q", config(stale.id), 5_000, FAST))).toBe("not_configured");
    expect(await code(askDevice("q", config(online.id, { available: false }), 5_000, FAST))).toBe("not_configured");
    expect(await code(askDevice("q", config(online.id, { via: "multica" }), 5_000, FAST))).toBe("not_configured");
    expect(await prisma.agentJob.count()).toBe(0);
  });

  it("fails the asker when the device is removed mid-flight", async () => {
    const { id } = await onlineDevice();
    const asked = code(askDevice("q", config(id), 5_000, FAST));
    expect(await claimJob(id, { waitMs: 2_000, pollMs: 10 })).not.toBeNull();
    await prisma.agentDevice.delete({ where: { id } });
    expect(await asked).toBe("not_configured");
  });

  it("gives a job to exactly one of several concurrent claims, oldest first", async () => {
    const { id } = await onlineDevice();
    const expiresAt = new Date(Date.now() + 60_000);
    const first = await prisma.agentJob.create({ data: { deviceId: id, cli: "claude", prompt: "first", timeoutMs: 45_000, expiresAt, createdAt: new Date(Date.now() - 2_000) } });
    const claims = await Promise.all(Array.from({ length: 6 }, () => claimJob(id, { waitMs: 0 })));
    expect(claims.filter(Boolean).map((job) => job!.id)).toEqual([first.id]);

    const third = await prisma.agentJob.create({ data: { deviceId: id, cli: "codex", prompt: "third", timeoutMs: 45_000, expiresAt } });
    const second = await prisma.agentJob.create({ data: { deviceId: id, cli: "agy", prompt: "second", timeoutMs: 45_000, expiresAt, createdAt: new Date(Date.now() - 1_000) } });
    expect((await claimJob(id, { waitMs: 0 }))?.id).toBe(second.id);
    expect((await claimJob(id, { waitMs: 0 }))?.id).toBe(third.id);
    expect(await claimJob(id, { waitMs: 0 })).toBeNull();
  });

  it("waits for a job that arrives during the long poll, and returns null when none does", async () => {
    const { id } = await onlineDevice();
    const started = Date.now();
    expect(await claimJob(id, { waitMs: 60, pollMs: 10 })).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);

    const waiting = claimJob(id, { waitMs: 3_000, pollMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const row = await prisma.agentJob.create({ data: { deviceId: id, cli: "claude", prompt: "late arrival", timeoutMs: 45_000, expiresAt: new Date(Date.now() + 60_000) } });
    expect((await waiting)?.id).toBe(row.id);

    // A daemon that hung up gets nothing, and the job stays queued for its next call.
    const next = await prisma.agentJob.create({ data: { deviceId: id, cli: "claude", prompt: "next", timeoutMs: 45_000, expiresAt: new Date(Date.now() + 60_000) } });
    expect(await claimJob(id, { waitMs: 0, signal: AbortSignal.abort() })).toBeNull();
    expect((await prisma.agentJob.findUniqueOrThrow({ where: { id: next.id } })).status).toBe("queued");
  });

  it("keeps devices apart: no claiming or completing another device's job", async () => {
    const mine = await onlineDevice("Mine");
    const other = await onlineDevice("Other");
    const asked = askDevice("for mine", config(mine.id), 5_000, FAST);
    expect(await claimJob(other.id, { waitMs: 100, pollMs: 10 })).toBeNull();
    const job = await claimJob(mine.id, { waitMs: 2_000, pollMs: 10 });
    expect(job?.prompt).toBe("for mine");

    expect(await completeJob(other.id, job!.id, { kind: "text", text: "hijacked" })).toBe(false);
    const res = await resultRoute.POST(request(`/api/daemon/jobs/${job!.id}/result`, { method: "POST", headers: bearer(other.secret), body: { kind: "text", text: "hijacked" } }), ctx(job!.id));
    expect(res.status).toBe(404);
    expect(await completeJob(mine.id, job!.id, { kind: "text", text: "genuine" })).toBe(true);
    expect(await asked).toEqual({ text: "genuine", citations: [] });
  });

  it("only completes running jobs, and validates the result body", async () => {
    const { id, secret } = await onlineDevice();
    const row = await prisma.agentJob.create({ data: { deviceId: id, cli: "claude", prompt: "q", timeoutMs: 45_000, expiresAt: new Date(Date.now() + 60_000) } });
    expect(await completeJob(id, row.id, { kind: "text", text: "too early" })).toBe(false);
    expect(await completeJob(id, "missing", { kind: "text", text: "x" })).toBe(false);
    await claimJob(id, { waitMs: 0 });
    for (const body of [{ kind: "error", code: "rm -rf" }, { kind: "text", text: "" }, { kind: "shell", stdout: "x" }, undefined]) {
      expect((await resultRoute.POST(request(`/api/daemon/jobs/${row.id}/result`, { method: "POST", headers: bearer(secret), body }), ctx(row.id))).status).toBe(400);
    }
    expect(await completeJob(id, row.id, { kind: "error", code: "timeout" })).toBe(true);
    expect((await prisma.agentJob.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("failed");
    expect(await completeJob(id, row.id, { kind: "text", text: "again" })).toBe(false);
  });

  it("never hands out jobs the asker has given up on, and sweeps expired ones", async () => {
    const { id } = await onlineDevice();
    const now = Date.now();
    const data = { deviceId: id, cli: "claude", prompt: "q", timeoutMs: 1_000 };
    // Past its expiry; inside the grace (the asker already timed out); half a second left (not worth starting).
    const expired = await prisma.agentJob.create({ data: { ...data, expiresAt: new Date(now - 1_000) } });
    const abandoned = await prisma.agentJob.create({ data: { ...data, expiresAt: new Date(now + 10_000) } });
    const tooLate = await prisma.agentJob.create({ data: { ...data, expiresAt: new Date(now + 15_500) } });
    expect(await claimJob(id, { waitMs: 0 })).toBeNull();
    // claimJob swept the expired row; the others wait for their own expiry.
    expect((await prisma.agentJob.findMany({ orderBy: { expiresAt: "asc" } })).map((job) => job.id)).toEqual([abandoned.id, tooLate.id]);
    expect(await prisma.agentJob.findUnique({ where: { id: expired.id } })).toBeNull();
    expect(await sweepExpiredJobs(now + 20_000)).toBe(2);

    const fresh = await prisma.agentJob.create({ data: { ...data, expiresAt: new Date(Date.now() + 25_000) } });
    const job = await claimJob(id, { waitMs: 0 });
    expect(job?.id).toBe(fresh.id);
    // The run budget starts at the claim: the time spent queued is not taken off it, and the row's expiry moves with it.
    expect(job!.timeoutMs).toBe(1_000);
    const claimed = await prisma.agentJob.findUniqueOrThrow({ where: { id: fresh.id } });
    expect(claimed.expiresAt.getTime() - claimed.claimedAt!.getTime()).toBe(16_000);
  });

  it("gives a job that waited in the queue its whole budget, and hands a claim back when the daemon hung up", async () => {
    const { id } = await onlineDevice();
    const expiresAt = new Date(Date.now() + 20_000);
    const waited = await prisma.agentJob.create({ data: { deviceId: id, cli: "claude", prompt: "q", timeoutMs: 80_000, expiresAt, createdAt: new Date(Date.now() - 75_000) } });
    // The signal aborts between the lookup and the claim.
    const gone = new AbortController();
    const signal = { get aborted() { const was = gone.signal.aborted; gone.abort(); return was; } } as AbortSignal;
    expect(await claimJob(id, { waitMs: 0, signal })).toBeNull();
    expect(await prisma.agentJob.findUniqueOrThrow({ where: { id: waited.id } })).toMatchObject({ status: "queued", claimedAt: null, expiresAt });
    expect((await claimJob(id, { waitMs: 0 }))?.timeoutMs).toBe(80_000);
  });
});
