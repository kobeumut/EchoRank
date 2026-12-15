import { authenticateDevice } from "@/lib/agent-devices/devices";
import { claimJob } from "@/lib/agent-devices/jobs";
import { handle, json } from "@/lib/http";

// A long poll: held open up to CLAIM_WAIT_MS (25 s) while nothing is queued.
export const maxDuration = 60;

/** The next prompt for the calling device, or `{ job: null }` when none arrived in time. */
export const POST = handle(async (request) => {
  const device = await authenticateDevice(request);
  return json({ job: await claimJob(device.id, { signal: request.signal }) });
});
