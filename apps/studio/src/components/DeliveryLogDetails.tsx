import { Disclosure } from "@archwayai/ui/ui";
import type { deliveryLogFacts } from "../lib/delivery-log.ts";

interface DeliveryLogDetailsProps {
  facts: ReturnType<typeof deliveryLogFacts>;
  rowNumber: number;
  showHttp?: boolean;
}

export function DeliveryLogDetails({ facts, rowNumber, showHttp }: DeliveryLogDetailsProps) {
  return (
    <Disclosure summary={<>For developers<span className="sr-only">, delivery log row {rowNumber}</span></>}>
      <div className="grid gap-1 pt-2 wrap-anywhere">
        <span>Event ID {facts.eventId ?? "unavailable"}</span>
        <span>Log entry {facts.logId ?? "unavailable"}</span>
        {facts.attempt !== null && <span>Attempt {facts.attempt}</span>}
        {showHttp && facts.http !== null && <span>HTTP {facts.http}</span>}
      </div>
    </Disclosure>
  );
}
