import { LoadingList } from "./LoadingList.tsx";
import { PageActions } from "@archwayai/ui/frame";
import { MetricStrip } from "@archwayai/ui/ui";

export function OverviewRange() {
  return <span className="rounded-ds-sm border border-ds-line px-3 py-1.5 text-[13px] font-medium">Last 24 hours</span>;
}

export function OverviewLoading({ message }: { readonly message: string }) {
  return (
    <div role="status" className="grid min-w-0 grid-cols-1 gap-4">
      <PageActions><OverviewRange /></PageActions>
      <p className="text-sm text-ds-muted">{message}</p>
      <MetricStrip label="Overview figures" items={["Events received", "Failed to send", "Waiting to send", "People"]
        .map((label) => ({ label, value: "—" }))} />
      <LoadingList label="Connections data" rows={5} />
    </div>
  );
}
