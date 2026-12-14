import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { SESSION_COOKIE, sessionValue } from "@/lib/auth";
import * as tokensRoute from "@/app/api/settings/tokens/route";
import * as tokenRoute from "@/app/api/settings/tokens/[id]/route";
import { proxy } from "@/proxy";

const MASTER = "master-token";

function request(path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: init.method ?? "GET",
    headers: { host: "localhost:3000", ...(init.body !== undefined && { "content-type": "application/json" }), ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const passes = (res: Response) => res.headers.get("x-middleware-next") === "1";

async function createToken(name = "Claude Code") {
  const res = await tokensRoute.POST(request("/api/settings/tokens", { method: "POST", headers: bearer(MASTER), body: { name } }), undefined as never);
  expect(res.status).toBe(201);
  return (await res.json()) as { token: { id: string; prefix: string; lastUsedAt: string | null }; secret: string };
}

beforeEach(async () => {
  await prisma.apiToken.deleteMany();
  process.env.API_TOKEN = MASTER;
});
afterEach(() => { delete process.env.API_TOKEN; });
afterAll(() => prisma.$disconnect());

describe("personal API tokens", () => {
  it("are shown once, stored as a hash, and open the API and MCP endpoint", async () => {
    const { token, secret } = await createToken();
    expect(secret).toMatch(/^ert_[A-Za-z0-9_-]{43}$/);
    expect(token.prefix.startsWith(secret.slice(0, 10))).toBe(true);
    const row = await prisma.apiToken.findUniqueOrThrow({ where: { id: token.id } });
    expect(row.hash).not.toContain(secret);
    expect(JSON.stringify(await (await tokensRoute.GET(request("/api/settings/tokens", { headers: bearer(MASTER) }), undefined as never)).json())).not.toContain(secret);

    expect(passes(await proxy(request("/api/mcp", { method: "POST", headers: bearer(secret) })))).toBe(true);
    expect(passes(await proxy(request("/api/sites", { headers: bearer(secret) })))).toBe(true);
    expect((await proxy(request("/api/mcp", { method: "POST", headers: bearer(`${secret}x`) }))).status).toBe(401);
    expect((await proxy(request("/api/mcp", { method: "POST", headers: bearer("ert_unknownunknownunknownunknown") }))).status).toBe(401);
    expect((await prisma.apiToken.findUniqueOrThrow({ where: { id: token.id } })).lastUsedAt).not.toBeNull();
  });

  it("cannot manage tokens, while the master token and dashboard session can", async () => {
    const { token, secret } = await createToken();
    expect((await proxy(request("/api/settings/tokens", { headers: bearer(secret) }))).status).toBe(401);
    expect((await proxy(request(`/api/settings/tokens/${token.id}`, { method: "DELETE", headers: bearer(secret) }))).status).toBe(401);
    // Defence in depth: the route refuses a personal token even if the proxy were bypassed.
    expect((await tokensRoute.POST(request("/api/settings/tokens", { method: "POST", headers: bearer(secret), body: { name: "x" } }), undefined as never)).status).toBe(403);

    const cookie = `${SESSION_COOKIE}=${await sessionValue(MASTER)}`;
    const headers = { cookie, origin: "http://localhost:3000" };
    expect(passes(await proxy(request("/api/settings/tokens", { headers })))).toBe(true);
    const del = await tokenRoute.DELETE(request(`/api/settings/tokens/${token.id}`, { method: "DELETE", headers }), { params: Promise.resolve({ id: token.id }) });
    expect(del.status).toBe(204);
    expect((await proxy(request("/api/mcp", { method: "POST", headers: bearer(secret) }))).status).toBe(401);
    const again = await tokenRoute.DELETE(request(`/api/settings/tokens/${token.id}`, { method: "DELETE", headers }), { params: Promise.resolve({ id: token.id }) });
    expect(again.status).toBe(404);
  });

  it("are not issued without API_TOKEN (the API is open)", async () => {
    delete process.env.API_TOKEN;
    const sameOrigin = { origin: "http://localhost:3000" };
    const list = await tokensRoute.GET(request("/api/settings/tokens", { headers: sameOrigin }), undefined as never);
    expect(await list.json()).toEqual({ required: false, tokens: [] });
    const res = await tokensRoute.POST(request("/api/settings/tokens", { method: "POST", headers: sameOrigin, body: { name: "x" } }), undefined as never);
    expect(res.status).toBe(409);
    expect((await tokensRoute.GET(request("/api/settings/tokens"), undefined as never)).status).toBe(403);
  });
});
