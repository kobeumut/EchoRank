import { authenticateDevice } from "@/lib/agent-devices/devices";
import { completeJob } from "@/lib/agent-devices/jobs";
import { jobResult } from "@/lib/agent-devices/protocol";
import { handle, json, notFound, parseBody } from "@/lib/http";

/** The result of a job this device claimed. 404 when it is not (or no longer) running: the asker timed out, or it is another device's. */
export const POST = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  const device = await authenticateDevice(request);
  const { id } = await params;
  const result = await parseBody(request, jobResult);
  if (!(await completeJob(device.id, id, result))) throw notFound("Job");
  return json({ ok: true });
});
