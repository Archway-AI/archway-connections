export function LoadingList({ label, rows = 5 }: { readonly label: string; readonly rows?: number }) {
  return (
    <div role="status" aria-label={label} data-state="loading" className="min-w-0 overflow-hidden divide-y divide-ds-line rounded-ds-md border border-ds-line">
      {["w-60", "w-48", "w-72", "w-52", "w-64"].slice(0, rows).map(width => (
        <div key={width} aria-hidden className="flex h-14 items-center gap-4 px-4 motion-safe:animate-pulse">
          <span className="size-8 shrink-0 rounded-ds-sm bg-ds-line" />
          <div className="grid min-w-0 flex-1 grid-cols-1 gap-2">
            <span className={`h-2.5 max-w-full max-sm:w-4/5 rounded-sm bg-ds-line ${width}`} />
            <span className="h-2 w-2/3 max-w-36 rounded-sm bg-ds-line" />
          </div>
          <span className="h-2.5 w-24 rounded-sm bg-ds-line max-sm:hidden" />
          <span className="h-2.5 w-16 rounded-sm bg-ds-line" />
        </div>
      ))}
    </div>
  );
}
