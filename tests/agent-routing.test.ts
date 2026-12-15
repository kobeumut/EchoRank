import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { askDevice } from "@/lib/agent-devices/jobs";
import { getCliModels } from "@/lib/services/app-settings";
import { askModel, providerAvailability, providerConfig, ProviderError } from "@/lib/visibility-providers";
import * as settingsRoute from "@/app/api/settings/llm/route";
import * as visibilityRoute from "@/app/api/sites/[id]/visibility/route";
import * as chatRoute from "@/app/api/sites/[id]/chat/route";
import { ctx, req, resetDb } from "./helpers";

// The daemon side of the queue is another module's business: here only what is handed to it matters.
vi.mock("@/lib/agent-devices/jobs", async (original) => ({ ...(await original<typeof import("@/lib/agent-devices/jobs")>()), askDevice: vi.fn() }));
const askDeviceMock = vi.mocked(askDevice);

const answer = "1. Acme is an option: https://example.com/item";
const deviceModels = [{ id: "device-only-model", label: "Device model" }];
const multica = (over: object = {}) => ({ version: "1.0", daemonRunning: true, enabled: true, agents: [{ id: "agent-1", name: "Researcher", provider: "claude" }], ...over });

let dir: string;
let seq = 0;
/** A paired device as a heartbeat would have left it; `lastSeenAt: null` = never connected (offline). */
function newDevice(over: { name?: string; lastSeenAt?: Date | null; clis?: object[]; multica?: object | null } = {}) {
  return prisma.agentDevice.create({ data: {
    name: over.name ?? "Mac mini", prefix: "erd_test…", hash: `routing-test-${++seq}-${Date.now()}`,
    lastSeenAt: over.lastSeenAt === undefined ? new Date() : over.lastSeenAt,
    capabilities: { clis: over.clis ?? [{ cli: "claude", version: "2.0", models: deviceModels }], multica: over.multica ?? null },
  } });
}

beforeEach(async () => {
  await resetDb();
  await prisma.agentDevice.deleteMany();
  askDeviceMock.mockReset().mockResolvedValue({ text: answer, citations: [] });
  dir = mkdtempSync(path.join(tmpdir(), "fake-cli-"));
  vi.stubEnv("API_TOKEN", "test-token");
  vi.stubEnv("LLM_TRANSPORT", "cli");
  vi.stubEnv("LLM_CLI_TIMEOUT_MS", "");
  for (const prefix of ["OPENAI", "GEMINI", "ANTHROPIC", "PERPLEXITY"]) {
    vi.stubEnv(`${prefix}_API_KEY`, "");
    vi.stubEnv(`${prefix}_MODEL`, "");
  }
  for (const name of ["CLAUDE", "CODEX", "AGY"]) {
    vi.stubEnv(`${name}_CLI_BIN`, path.join(dir, "missing", name));
    vi.stubEnv(`${name}_CLI_MODEL`, "");
  }
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });
afterAll(async () => { await prisma.agentDevice.deleteMany(); await prisma.$disconnect(); });

/** A working local `claude`: a target that is unavailable must still not fall back to it. */
function localClaude() {
  const file = path.join(dir, "claude");
  writeFileSync(file, ["#!/bin/sh", `echo ran > "${dir}/claude.rec"`, `echo '${JSON.stringify({ is_error: false, terminal_reason: "completed", result: answer })}'`, ""].join("\n"));
  chmodSync(file, 0o755);
  vi.stubEnv("CLAUDE_CLI_BIN", file);
}
// Devices and targets are device management: API_TOKEN (or the dashboard session), never a personal token.
const putSettings = (body: unknown, bearer = "test-token") => {
  const request = req("/api/settings/llm", { method: "PUT", body });
  request.headers.set("origin", "http://localhost");
  request.headers.set("authorization", `Bearer ${bearer}`);
  return settingsRoute.PUT(request, undefined as never);
};
const getSettings = (bearer = "test-token") => {
  const request = req("/api/settings/llm");
  request.headers.set("authorization", `Bearer ${bearer}`);
  return settingsRoute.GET(request, undefined as never).then((r) => r.json());
};
const notConfigured = (run: () => unknown) => {
  try { run(); } catch (error) { return error instanceof ProviderError && error.code === "not_configured"; }
  return false;
};

describe("CLI targets in the LLM settings", () => {
  it("keeps a caller without API_TOKEN (a personal token) from seeing devices or choosing where a CLI runs", async () => {
    const device = await prisma.agentDevice.create({ data: { name: "laptop", prefix: "erd_abcd", hash: "h-personal", hostname: "secret-host", lastSeenAt: new Date(), capabilities: { clis: [{ cli: "claude", models: [] }], multica: null } } });
    const refused = await putSettings({ cliModels: {}, cliTargets: { claude: { deviceId: device.id, via: "direct" } } }, "ert_personal");
    expect(refused.status).toBe(403);
    expect((await putSettings({ cliModels: {} }, "ert_personal")).status).toBe(200);
    expect((await getSettings("ert_personal")).devices).toEqual([]);
    expect((await getSettings()).devices).toHaveLength(1);
  });

  it("saves a target, returns it with the devices, and keeps it when a PUT has no cliTargets", async () => {
    const device = await newDevice({ multica: multica() });
    const saved = await (await putSettings({ cliModels: { claude: "device-only-model" }, cliTargets: { claude: { deviceId: device.id, via: "direct" }, codex: null } })).json();
    expect(saved.clis[0]).toMatchObject({ cli: "claude", installed: true, model: "device-only-model", serverInstalled: false, target: { deviceId: device.id, deviceName: "Mac mini", via: "direct", available: true } });
    expect(saved.clis[1]).toMatchObject({ cli: "codex", installed: false, target: null });
    expect(saved.devices).toHaveLength(1);
    expect(saved.devices[0]).toMatchObject({ id: device.id, name: "Mac mini", online: true });
    expect(JSON.stringify(saved)).not.toContain("routing-test-");
    expect((await prisma.appSetting.findUnique({ where: { key: "llm" } }))?.value).toEqual({ cliModels: { claude: "device-only-model" }, cliTargets: { claude: { deviceId: device.id, via: "direct" } } });

    // The pre-existing clients only send cliModels.
    await putSettings({ cliModels: { claude: "opus" } });
    expect((await getSettings()).clis[0]).toMatchObject({ model: "opus", target: { deviceId: device.id, via: "direct" } });
    // A CLI left out of cliTargets keeps its target too; null moves it back to this server.
    await putSettings({ cliModels: {}, cliTargets: { codex: { deviceId: device.id, via: "multica", multicaAgentId: "agent-1" } } });
    expect((await getSettings()).clis.map((c: { target: { via: string } | null }) => c.target?.via ?? null)).toEqual(["direct", "multica", null]);
    await putSettings({ cliModels: {}, cliTargets: { claude: null } });
    expect((await getSettings()).clis[0].target).toBeNull();
  });

  it("rejects malformed targets", async () => {
    const bad = [
      { claude: { deviceId: "--evil", via: "direct" } },
      { claude: { deviceId: "abc", via: "ssh" } },
      { claude: { deviceId: "abc", via: "multica" } },
      { claude: { deviceId: "abc", via: "multica", multicaAgentId: "-rm" } },
      { claude: { deviceId: "abc", via: "direct", multicaAgentId: "agent-1" } },
      { claude: { deviceId: "abc", via: "direct", bin: "/bin/sh" } },
      { other: null },
      { claude: "abc" },
    ];
    for (const cliTargets of bad) expect((await putSettings({ cliModels: {}, cliTargets })).status, JSON.stringify(cliTargets)).toBe(400);
    expect(await prisma.appSetting.count()).toBe(0);
  });

  it("offers the device's models for a direct target and none for a multica agent", async () => {
    localClaude();
    const device = await newDevice({ multica: multica() });
    expect((await getSettings()).clis[0].options.map((o: { id: string }) => o.id)).toContain("opus");
    await putSettings({ cliModels: {}, cliTargets: { claude: { deviceId: device.id, via: "direct" } } });
    const direct = (await getSettings()).clis[0];
    expect(direct.options).toEqual(deviceModels);
    expect(direct.serverOptions.map((o: { id: string }) => o.id)).toContain("opus");
    expect(direct).toMatchObject({ installed: true, serverInstalled: true });
    await putSettings({ cliModels: {}, cliTargets: { claude: { deviceId: device.id, via: "multica", multicaAgentId: "agent-1" } } });
    expect((await getSettings()).clis[0]).toMatchObject({ installed: true, options: [], target: { via: "multica", multicaAgentId: "agent-1", available: true } });
  });

  it("does not query devices when no CLI is targeted", async () => {
    await newDevice();
    await putSettings({ cliModels: { claude: "opus" } });
    const list = vi.spyOn(prisma.agentDevice, "findMany");
    expect(await getCliModels()).toEqual({ claude: "opus" });
    expect(list).not.toHaveBeenCalled();
    const device = await prisma.agentDevice.findFirstOrThrow();
    await putSettings({ cliModels: {}, cliTargets: { claude: { deviceId: device.id, via: "direct" } } });
    list.mockClear();
    expect((await getCliModels()).targets?.claude?.available).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe("routing a CLI to a device", () => {
  it("gives a device config for an online device that reports the CLI", async () => {
    localClaude();
    const device = await newDevice({ multica: multica() });
    await putSettings({ cliModels: { claude: "opus" }, cliTargets: { claude: { deviceId: device.id, via: "direct" } } });
    const cliModels = await getCliModels();
    // Same cache id as a local run with that model; the binary is resolved on the device.
    expect(providerConfig("claude", "cli", cliModels)).toEqual({
      transport: "cli", modelId: "cli:claude:opus", cli: "claude", bin: "", model: "opus",
      device: { deviceId: device.id, deviceName: "Mac mini", via: "direct", available: true },
    });
    expect(providerAvailability(cliModels).find((p) => p.model === "claude")).toMatchObject({ cliModel: "opus", resolved: { cli: "cli", auto: "cli", api: null } });

    await putSettings({ cliModels: { claude: "opus" }, cliTargets: { claude: { deviceId: device.id, via: "multica", multicaAgentId: "agent-1" } } });
    const viaMultica = await getCliModels();
    const config = providerConfig("claude", "cli", viaMultica);
    expect(config).toMatchObject({ transport: "cli", modelId: "cli:claude:multica:agent-1", bin: "", device: { via: "multica", multicaAgentId: "agent-1", available: true } });
    expect(config).not.toHaveProperty("model");
    expect(providerAvailability(viaMultica).find((p) => p.model === "claude")?.cliModel).toBeNull();
  });

  it("is not configured when the device is offline, deleted, lost the CLI or has multica off, with no local fallback", async () => {
    localClaude();
    const direct = (id: string) => ({ claude: { deviceId: id, via: "direct" } });
    const agent = (id: string) => ({ claude: { deviceId: id, via: "multica", multicaAgentId: "agent-1" } });
    const cases: [string, Awaited<ReturnType<typeof newDevice>>, (id: string) => object][] = [
      ["never connected", await newDevice({ lastSeenAt: null }), direct],
      ["stale heartbeat", await newDevice({ lastSeenAt: new Date(Date.now() - 10 * 60_000) }), direct],
      ["CLI missing", await newDevice({ clis: [{ cli: "codex", models: [] }] }), direct],
      ["multica not installed", await newDevice(), agent],
      ["multica not enabled", await newDevice({ multica: multica({ enabled: false }) }), agent],
      ["multica daemon stopped", await newDevice({ multica: multica({ daemonRunning: false }) }), agent],
      ["multica agent gone", await newDevice({ multica: multica({ agents: [] }) }), agent],
    ];
    for (const [label, device, target] of cases) {
      await putSettings({ cliModels: {}, cliTargets: target(device.id) });
      const cliModels = await getCliModels();
      expect(cliModels.targets?.claude, label).toMatchObject({ deviceId: device.id, available: false });
      expect(notConfigured(() => providerConfig("claude", "cli", cliModels)), label).toBe(true);
      expect(providerAvailability(cliModels).find((p) => p.model === "claude")?.resolved.cli, label).toBeNull();
    }

    const removed = await newDevice({ name: "Gone" });
    await putSettings({ cliModels: {}, cliTargets: direct(removed.id) });
    await prisma.agentDevice.delete({ where: { id: removed.id } });
    const cliModels = await getCliModels();
    expect(cliModels.targets?.claude).toEqual({ deviceId: removed.id, deviceName: "", via: "direct", available: false });
    expect(notConfigured(() => providerConfig("claude", "cli", cliModels))).toBe(true);
    expect((await getSettings()).clis[0]).toMatchObject({ installed: false, serverInstalled: true, options: [], target: { deviceId: removed.id, available: false } });
    await expect(askModel("claude", "hello", "cli", { cliModels })).rejects.toMatchObject({ code: "not_configured" });
    expect(askDeviceMock).not.toHaveBeenCalled();

    // Without targets the local binary is used as before.
    expect(providerConfig("claude", "cli", { claude: "opus" })).toMatchObject({ bin: path.join(dir, "claude"), modelId: "cli:claude:opus" });
  });

  it("sends the prompt to the device with the config and the CLI timeout", async () => {
    localClaude();
    const device = await newDevice();
    await putSettings({ cliModels: { claude: "opus" }, cliTargets: { claude: { deviceId: device.id, via: "direct" } } });
    const cliModels = await getCliModels();
    const expected = expect.objectContaining({ cli: "claude", bin: "", model: "opus", device: { deviceId: device.id, deviceName: "Mac mini", via: "direct", available: true } });

    expect(await askModel("claude", "hello", "cli", { cliModels })).toEqual({ text: answer, citations: [] });
    expect(askDeviceMock).toHaveBeenLastCalledWith("hello", expected, 80_000);
    vi.stubEnv("LLM_CLI_TIMEOUT_MS", "120000");
    await askModel("claude", "hello", "cli", { cliModels });
    expect(askDeviceMock).toHaveBeenLastCalledWith("hello", expected, 120_000);
    await askModel("claude", "hello", "cli", { cliModels, cliTimeoutMs: 300_000, timeoutMs: 5_000 });
    expect(askDeviceMock).toHaveBeenLastCalledWith("hello", expected, 300_000);

    askDeviceMock.mockRejectedValueOnce(new ProviderError("timeout"));
    await expect(askModel("claude", "hello", "cli", { cliModels })).rejects.toMatchObject({ code: "timeout" });
    // The local binary never ran.
    expect(() => rmSync(path.join(dir, "claude.rec"))).toThrow();
  });

  it("serves visibility checks and the site assistant from the device when this server has no CLI", async () => {
    const device = await newDevice();
    await putSettings({ cliModels: { claude: "opus" }, cliTargets: { claude: { deviceId: device.id, via: "direct" } } });
    const site = await prisma.site.create({ data: { url: "https://example.com", title: "Acme" } });

    const run = await visibilityRoute.POST(req(`/api/sites/${site.id}/visibility`, { method: "POST", body: { queries: ["best oil"], models: ["claude"] }, token: "test-token" }), ctx(site.id));
    const body = await run.json();
    expect(body.successful).toBe(1);
    expect(body.items[0].record.responseMeta).toMatchObject({ transport: "cli", modelId: "cli:claude:opus" });
    expect(askDeviceMock.mock.calls[0][0]).toContain("best oil");
    const list = await (await visibilityRoute.GET(req(`/api/sites/${site.id}/visibility`), ctx(site.id))).json();
    expect(list.providers.find((p: { model: string }) => p.model === "claude")).toMatchObject({ cli: "claude", cliModel: "opus", resolved: { cli: "cli" } });

    expect(await (await chatRoute.GET(req(`/api/sites/${site.id}/chat`), ctx(site.id))).json()).toMatchObject({ enabled: true, defaultProvider: "claude" });
    const chat = await chatRoute.POST(req(`/api/sites/${site.id}/chat`, { method: "POST", body: { messages: [{ role: "user", content: "GEO?" }] }, token: "test-token" }), ctx(site.id));
    expect(chat.status).toBe(200);
    expect(await chat.json()).toMatchObject({ answer, provider: "claude", transport: "cli", modelId: "cli:claude:opus" });
    expect(askDeviceMock).toHaveBeenCalledTimes(2);
  });
});
