"use client";

import { useRef, useState, type ReactNode } from "react";
import { ListFilter, Search, X } from "lucide-react";
import { Button, Input, Popover, PopoverContent, PopoverTrigger } from "@archwayai/ui/ui";

interface AppliedFilter {
  readonly id: string;
  readonly label: string;
  readonly onRemove: () => void;
}

export function FilterPopover({ title, children, onClear }: {
  readonly title: string;
  readonly children: ReactNode;
  readonly onClear?: () => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm" className="shrink-0">
          <ListFilter className="size-3.5" aria-hidden="true" />
          Filter
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={title}
        className="grid w-80 max-w-[calc(100vw-2rem)] gap-3 p-4 text-sm sm:aria-[label='Filter_sources']:w-72">
        <h2 className="font-medium">{title}</h2>
        {children}
        {onClear && (
          <Button variant="secondary" size="sm" className="justify-self-start" onClick={onClear}>
            Clear filters
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function InventoryControls({ title, inlineFilters, phoneActions, compact, label, placeholder, query, onSearch, onSubmit, filterTitle,
  filters, onClearFilters, appliedFilters, children }: {
  readonly label: string;
  readonly title?: string;
  readonly inlineFilters?: boolean;
  readonly compact?: boolean;
  readonly phoneActions?: ReactNode;
  readonly placeholder: string;
  readonly query: string;
  readonly onSearch: (value: string) => void;
  readonly onSubmit?: () => void;
  readonly filterTitle: string;
  readonly filters: ReactNode;
  readonly onClearFilters?: () => void;
  readonly appliedFilters?: readonly AppliedFilter[];
  readonly children?: ReactNode;
}) {
  const [showFilters, setShowFilters] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      {children}
      {phoneActions && <div className="flex gap-2 sm:hidden">{phoneActions}<FilterPopover title={filterTitle} onClear={onClearFilters}>{filters}</FilterPopover></div>}
      <div className={`ml-auto flex min-w-0 flex-1 basis-64 items-center gap-2 ${compact ? "sm:max-w-[325px]" : "sm:max-w-[505px]"}`}>
        <form role="search" className="relative min-w-0 flex-1"
          onSubmit={(event) => { event.preventDefault(); onSubmit?.(); }}>
          <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-dim" aria-hidden="true" />
          <Input ref={search} type="search" title={title} aria-label={label} className={compact ? "w-full border-ds-line pl-9 text-sm sm:text-[13px] [&:not(:focus)::-webkit-search-cancel-button]:hidden" : "w-full pl-9"}
            placeholder={placeholder} value={query} onChange={(event) => onSearch(event.currentTarget.value)} />
        </form>
        {inlineFilters ? <Button variant="secondary" size="sm" aria-expanded={showFilters}
          onClick={() => setShowFilters(!showFilters)}>Filter</Button> :
        <div className={phoneActions ? "hidden sm:block" : undefined}><FilterPopover title={filterTitle} onClear={onClearFilters}>{filters}</FilterPopover></div>}
      </div>
      {inlineFilters && showFilters && <section aria-label={filterTitle} className="w-full rounded-ds-md border border-ds-line p-4">
        <h2 className="mb-3 text-sm font-medium">{filterTitle}</h2>
        {filters}
      </section>}
      {appliedFilters?.length ? (
        <div role="group" aria-label="Applied filters" className="flex w-full flex-wrap gap-2">
          {appliedFilters.map((filter) => (
            <Button key={filter.id} variant="secondary" size="sm" aria-label={`Remove ${filter.label}`}
              onClick={({ currentTarget }) => {
                const sibling = currentTarget.nextElementSibling ?? currentTarget.previousElementSibling;
                (sibling instanceof HTMLElement ? sibling : search.current)?.focus();
                filter.onRemove();
              }}>
              {filter.label}
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
