import { MarketingView } from "@/components/dashboard/marketing-view";

// SiteShell renders pages only after its client-side site fetch, so there is no static shell to validate.
export const instant = false;

export default function MarketingPage() {
  return <MarketingView />;
}
