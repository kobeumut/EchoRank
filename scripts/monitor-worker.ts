import cron from "node-cron";
import { parseArgs } from "node:util";
import { prisma } from "../src/lib/db";
import { drainMonitor, monitorTick, runSequence } from "../src/lib/monitor/runner";

// Catalog Guard worker: a dedicated foreground process (never started from Next request handlers).
//   npm run monitor:worker                     minute ticks (windows, notifications, digests, task sync)
//   npm run monitor:run                        one tick, waiting for heavy work started by it
//   npm run monitor:run -- --site <id> --ignore-window [--minutes 60]
//                                              one heavy sequence now, regardless of the window
async function main() {
  const { values } = parseArgs({ options: { once: { type: "boolean" }, site: { type: "string" }, "ignore-window": { type: "boolean" }, minutes: { type: "string" } } });
  if (values["ignore-window"]) {
    if (!values.site) throw new Error("--ignore-window requires --site <id>");
    const site = await prisma.site.findUniqueOrThrow({ where: { id: values.site } });
    const minutes = Math.min(24 * 60, Math.max(1, Number(values.minutes ?? 60) || 60));
    const result = await runSequence(site, { deadline: new Date(Date.now() + minutes * 60_000), trigger: "cli" });
    console.log(JSON.stringify(result ?? { started: false, reason: "engine not configured or another run holds the lease" }));
    await prisma.$disconnect();
    return;
  }
  if (values.once) {
    console.log(JSON.stringify(await monitorTick({ wait: true })));
    await prisma.$disconnect();
    return;
  }
  let stopping = false;
  let busy = false;
  let current: Promise<unknown> = Promise.resolve();
  const tick = () => {
    if (stopping || busy) return current;
    busy = true;
    // Results carry ids and counters only: no secrets, URLs with tokens or page content in process logs.
    current = monitorTick().then((r) => console.log(JSON.stringify(r))).catch(() => console.error("Monitor tick failed; check configuration")).finally(() => { busy = false; });
    return current;
  };
  const task = cron.schedule("* * * * *", tick, { timezone: "UTC", noOverlap: true });
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await task.stop();
    await current;
    await drainMonitor();
    await task.destroy();
    await prisma.$disconnect();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  console.log("Monitor worker ready: minute ticks (windows, notifications, digests, Nextcloud task sync)");
  await tick();
}
main().catch(async (err) => {
  console.error(`Monitor worker failed: ${err instanceof Error ? err.message : "error"}`);
  process.exitCode = 1;
  await prisma.$disconnect();
});
