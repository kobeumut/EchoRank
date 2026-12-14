import cron from "node-cron";
import { parseArgs } from "node:util";
import { prisma } from "../src/lib/db";
import { drain, step } from "../src/lib/marketing/engine";
import { beat } from "../src/lib/marketing/service";

// Marketing Hub worker: replaces an n8n instance. A dedicated foreground process that plans runs, executes agent
// tasks and finalizes runs; every claim is a conditional DB update, so several workers can run side by side.
//   npm run marketing:worker                  ticks every 10 s, MARKETING_CONCURRENCY parallel agents (default 2)
//   npm run marketing:run [-- --run <id>]     drains once (all runs or one run) and exits
async function main() {
  const { values } = parseArgs({ options: { once: { type: "boolean" }, run: { type: "string" }, steps: { type: "string" } } });
  if (values.once || values.run) {
    const results = await drain({}, { runId: values.run, maxSteps: Math.min(500, Math.max(1, Number(values.steps ?? 100) || 100)) });
    console.log(JSON.stringify({ steps: results.length, results }));
    await prisma.$disconnect();
    return;
  }
  const concurrency = Math.min(8, Math.max(1, Number(process.env.MARKETING_CONCURRENCY ?? 2) || 2));
  let stopping = false;
  let current: Promise<unknown> = Promise.resolve();
  const lane = async () => {
    // Keep stepping while there is work; a lane ends on idle so the tick stays short when nothing is due.
    for (let i = 0; i < 50 && !stopping; i++) {
      const r = await step();
      if (r.kind === "idle") return;
      console.log(JSON.stringify(r)); // ids and kinds only: no prompts or outputs in process logs
    }
  };
  const tick = async () => {
    if (stopping) return;
    await beat().catch(() => undefined);
    current = Promise.all(Array.from({ length: concurrency }, () => lane().catch(() => console.error("Marketing step failed; check configuration"))));
    await current;
  };
  const task = cron.schedule("*/10 * * * * *", tick, { timezone: "UTC", noOverlap: true });
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await task.stop();
    await current;
    await task.destroy();
    await prisma.$disconnect();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  console.log(`Marketing worker ready: ${concurrency} agent lane(s), ticks every 10 s`);
  await tick();
}
main().catch(async (err) => {
  console.error(`Marketing worker failed: ${err instanceof Error ? err.message : "error"}`);
  process.exitCode = 1;
  await prisma.$disconnect();
});
