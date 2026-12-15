import { deleteDevice, requireDeviceManagement } from "@/lib/agent-devices/devices";
import { handle, notFound } from "@/lib/http";

/** Unpairs a device: its token stops working immediately and its queued jobs are dropped. */
export const DELETE = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  await requireDeviceManagement(request);
  const { id } = await params;
  if (!(await deleteDevice(id))) throw notFound("Device");
  return new Response(null, { status: 204 });
});
