import type { Metadata } from "next";
import { AgentDevicesCard } from "@/components/dashboard/agent-devices-card";
import { ApiTokensCard } from "@/components/dashboard/api-tokens-card";
import { DataTransferCard } from "@/components/dashboard/data-transfer-card";
import { SettingsHeader, SettingsView } from "@/components/dashboard/settings-view";
import { getT } from "@/lib/i18n/server";
import { APP_VERSION } from "@/lib/version";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t("settings.title") };
}

export default function SettingsPage() {
  return (
    <main className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
      <SettingsHeader version={APP_VERSION} />
      <SettingsView />
      <AgentDevicesCard />
      <ApiTokensCard />
      <DataTransferCard />
    </main>
  );
}
