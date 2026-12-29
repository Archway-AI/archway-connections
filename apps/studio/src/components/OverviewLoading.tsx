import { LoadingList } from "./LoadingList.tsx";
import { PageActions } from "@archwayai/ui/frame";
import { AlertTriangle } from "lucide-react";
import { MetricStrip } from "@archwayai/ui/ui";

export function OverviewRange() {
  return <span className="rounded-ds-sm border border-ds-line px-3 py-1.5 text-[13px] font-medium">Last 24 hours</span>;
}

export function OverviewLoading({ message, waiting = false }: { readonly message: string; readonly waiting?: boolean }) {
  return (
    <div role="status" className="grid min-w-0 grid-cols-1 gap-4">
      <PageActions><OverviewRange /></PageActions>
      <div className="grid gap-2 text-[13px] text-ds-muted lg:w-[calc(50%-0.5rem)]">
        {waiting ? "Connecting to Console" : "Starting Connections"}
        <div className="rounded-ds-md border border-ds-line p-4">
          <div className="flex flex-wrap items-center gap-2.5 rounded-ds-sm border border-ds-line bg-ds-subtle px-4 py-3 text-sm font-medium text-ds-foreground">
            <AlertTriangle className="size-4 shrink-0 text-ds-warning" aria-hidden="true" />
            {message}
            {waiting && <a className="ml-auto rounded-ds-sm border border-ds-line bg-ds-card px-3 py-1.5 text-[13px] leading-[18px]" href="/?signed_out=1">Back to sign-in</a>}
          </div>
        </div>
      </div>
      <MetricStrip label="Overview figures" items={["Events received", "Failed to send", "Waiting to send", "People"]
        .map((label) => ({ label, value: "—" }))} />
      <LoadingList label="Connections data" rows={5} />
    </div>
  );
}
