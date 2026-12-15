import { authenticateDevice, recordHeartbeat } from "@/lib/agent-devices/devices";
import { HEARTBEAT_INTERVAL_MS, heartbeatInput } from "@/lib/agent-devices/protocol";
import { handle, json, parseBody } from "@/lib/http";

/** The daemon reports its CLIs and multica agents; the device counts as online for ONLINE_WINDOW_MS after each call. */
export const POST = handle(async (request) => {
  const device = await authenticateDevice(request);
  await recordHeartbeat(device.id, await parseBody(request, heartbeatInput));
  return json({ device, heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS });
});
