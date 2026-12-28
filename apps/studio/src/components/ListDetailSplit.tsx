import type { ReactNode } from "react";

export function ListDetailSplit({ label, toolbar, list, detail }: {
  readonly label: string;
  readonly toolbar?: ReactNode;
  readonly list: ReactNode;
  readonly detail: ReactNode;
}) {
  return (
    <div className={detail ? "grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]" : "grid min-w-0 gap-4"}>
      <section aria-label={label} className="grid min-w-0 gap-3">
        {toolbar ? <div className="grid min-w-0 gap-3">{toolbar}</div> : null}
        <div className="max-h-[36vh] min-w-0 overflow-y-auto">{list}</div>
      </section>
      {detail && <div className="max-h-[48vh] min-w-0 overflow-y-auto rounded-ds-md border border-ds-line bg-ds-card">{detail}</div>}
    </div>
  );
}
