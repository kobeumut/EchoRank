import { z } from "zod";
import { createDevice, listDevices, requireDeviceManagement } from "@/lib/agent-devices/devices";
import { handle, json, parseBody } from "@/lib/http";

const createInput = z.object({ name: z.string().trim().min(1).max(60) });

/** Paired devices with what they last reported. Secrets are never listed. */
export const GET = handle(async (request) => {
  await requireDeviceManagement(request);
  return json({ devices: await listDevices() });
});

/** Returns the new device's token once; only its hash is stored. */
export const POST = handle(async (request) => {
  await requireDeviceManagement(request);
  const { name } = await parseBody(request, createInput);
  return json(await createDevice(name), 201);
});
