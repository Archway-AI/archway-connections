"use client";

import { useState } from "react";
import { Ellipsis, RefreshCw } from "lucide-react";
import { Button, Popover, PopoverContent, PopoverTrigger } from "@archwayai/ui/ui";

export function MoreActions({
  actions = [],
  onRefresh,
  refreshing,
}: {
  readonly actions?: readonly { id?: string; label: string; onSelect: () => void; disabled: boolean }[];
  readonly onRefresh: () => void;
  readonly refreshing?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm" className="gap-1.5">
          <Ellipsis className="size-3.5" aria-hidden="true" />
          More
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="grid max-h-[60vh] w-auto min-w-44 max-w-[90vw] overflow-y-auto gap-1 p-1">
        {actions.map(({ id, label, onSelect, disabled }) => (
          <Button key={id ?? label} variant="ghost" size="sm" disabled={disabled} className="justify-start text-sm! font-normal! text-ds-foreground!"
            onClick={() => { setOpen(false); onSelect(); }}>
            {label}
          </Button>
        ))}
        <Button
          variant="ghost"
          size="sm"
          disabled={refreshing}
          className="justify-start text-sm! font-normal! text-ds-foreground!"
          onClick={() => {
            setOpen(false);
            onRefresh();
          }}
        >
          <RefreshCw aria-hidden className="size-3.5" /> Refresh
        </Button>
      </PopoverContent>
    </Popover>
  );
}
