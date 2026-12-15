import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { readCatalogSettings } from "@/lib/catalog/settings";
import { saveCatalogSettings } from "@/lib/catalog/store";
import { actionsLink, sendTestNotification, setChannelSenders, siteBaseUrl, type Delivery } from "@/lib/notifications";
import * as actionsRoute from "@/app/api/sites/[id]/actions/route";
import * as testRoute from "@/app/api/sites/[id]/notifications/test/route";
import { ctx, req, resetDb } from "./helpers";

let sent: string[];
beforeEach(async () => {
  await resetDb();
  sent = [];
  vi.stubEnv("ECHORANK_PUBLIC_URL", "");
  setChannelSenders({ webhook: async (_site, _settings, message) => (sent.push(message.body), { channel: "webhook", status: "sent", detail: "ok", at: "" } as Delivery) });
});
afterEach(() => { vi.unstubAllEnvs(); setChannelSenders(null); });
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });

async function newSite() {
  const site = await prisma.site.create({ data: { url: "https://shop.example", title: "Shop" } });
  await saveCatalogSettings(site.id, { notify: { channels: ["webhook"], webhookUrl: "https://hooks.example/x" } });
  return prisma.site.findUniqueOrThrow({ where: { id: site.id } });
}

describe("links in messages", () => {
  it("start with the site's saved address, then ECHORANK_PUBLIC_URL, then localhost", async () => {
    let site = await newSite();
    expect(actionsLink(site)).toBe(`http://localhost:3000/sites/${site.id}/actions`);
    vi.stubEnv("ECHORANK_PUBLIC_URL", "https://env.example/");
    expect(siteBaseUrl(site)).toBe("https://env.example");
    await saveCatalogSettings(site.id, { notify: { publicUrl: "https://echorank.example.com/" } });
    site = await prisma.site.findUniqueOrThrow({ where: { id: site.id } });
    expect(actionsLink(site)).toBe(`https://echorank.example.com/sites/${site.id}/actions`);
    // One issue: the page scrolls to it and highlights it.
    expect(actionsLink(site, "abc12345")).toBe(`https://echorank.example.com/sites/${site.id}/actions#abc12345`);
    await expect(saveCatalogSettings(site.id, { notify: { publicUrl: "javascript:alert(1)" } })).rejects.toThrow();
  });

  it("a test message from the dashboard learns the address it was sent from", async () => {
    const site = await newSite();
    const post = (headers: Record<string, string>) => testRoute.POST(new Request(`http://internal:3333/api/sites/${site.id}/notifications/test`, { method: "POST", headers }), ctx(site.id));
    const res = await post({ origin: "https://echorank.example.com", host: "echorank.example.com" });
    expect(res.status).toBe(200);
    expect(sent[0]).toContain(`https://echorank.example.com/sites/${site.id}/actions`);
    expect(readCatalogSettings((await prisma.site.findUniqueOrThrow({ where: { id: site.id } })).settings).notify.publicUrl).toBe("https://echorank.example.com");

    // An address that is already saved is not replaced by wherever the next request comes from.
    await post({ origin: "http://localhost:3000", host: "localhost:3000" });
    expect(sent[1]).toContain("https://echorank.example.com/sites/");
  });

  it("without a dashboard origin falls back to the configured default", async () => {
    const site = await newSite();
    await sendTestNotification(site);
    expect(sent[0]).toContain(`http://localhost:3000/sites/${site.id}/actions`);
  });
});

describe("the linked issue", () => {
  it("is returned even when it is closed or past the limit", async () => {
    const site = await newSite();
    const make = (title: string, priority: number, status = "open") => prisma.actionItem.create({ data: { siteId: site.id, title, category: "schema", impact: "high", priority, status } });
    await make("top", 9);
    const low = await make("low", 1);
    const closed = await make("closed", 5, "resolved");
    const other = await prisma.site.create({ data: { url: "https://other.example", title: "Other" } });
    const foreign = await prisma.actionItem.create({ data: { siteId: other.id, title: "foreign", category: "schema", impact: "high" } });
    const titles = async (query: string) => ((await (await actionsRoute.GET(req(`/api/sites/${site.id}/actions?${query}`), ctx(site.id))).json()).items as { title: string }[]).map((item) => item.title);

    expect(await titles("limit=1")).toEqual(["top"]);
    expect(await titles(`limit=1&include=${low.id}`)).toEqual(["low", "top"]);
    expect(await titles(`limit=5&include=${closed.id}`)).toEqual(["closed", "top", "low"]);
    // Already in the list: not repeated. Another site's issue: never returned.
    expect(await titles(`limit=5&include=${low.id}`)).toEqual(["top", "low"]);
    expect(await titles(`limit=5&include=${foreign.id}`)).toEqual(["top", "low"]);
  });
});
