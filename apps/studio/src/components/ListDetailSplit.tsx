"use client";

import { useEffect, useRef, type ReactNode } from "react";

const SPACE_BELOW = 28;
const MIN_HEIGHT = 480;

/**
 * A list beside the detail of the selected row. The two share one frame, take the full page width,
 * and reach the bottom of the window. Each side scrolls on its own. Below `lg` they stack.
 */
export function ListDetailSplit({
  toolbar,
  list,
  detail,
}: {
  readonly toolbar?: ReactNode;
  readonly list: ReactNode;
  readonly detail: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  // What sits above the frame can wrap or appear later, so its height is measured, not assumed.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      const top = el.getBoundingClientRect().top + window.scrollY;
      const height = `${Math.max(MIN_HEIGHT, Math.floor(window.innerHeight - top - SPACE_BELOW))}px`;
      if (el.style.getPropertyValue("--split-height") !== height) el.style.setProperty("--split-height", height);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(document.body);
    if (el.parentElement) observer.observe(el.parentElement);
    window.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, []);

  return (
    <div
      ref={ref}
      className="grid min-w-0 overflow-hidden rounded-ds-md border border-ds-line bg-ds-card lg:h-(--split-height) lg:grid-cols-2 lg:grid-rows-[minmax(0,1fr)]"
    >
      <div className="flex min-h-0 min-w-0 flex-col border-b border-ds-line lg:border-r lg:border-b-0">
        {toolbar ? <div className="flex min-w-0 flex-col gap-3 border-b border-ds-line p-3.5">{toolbar}</div> : null}
        <div className="max-h-[28rem] min-h-0 min-w-0 flex-1 overflow-y-auto lg:max-h-none">{list}</div>
      </div>
      <div className="min-h-0 min-w-0 lg:overflow-y-auto">{detail}</div>
    </div>
  );
}
