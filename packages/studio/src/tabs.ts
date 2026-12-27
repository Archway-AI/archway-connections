// The operator surfaces. Shared by the server renderer and the page shell.

export const STUDIO_TAB_LABELS = {
  inspector: "Events & orders",
  destinations: "Destinations & money",
  governance: "Governance",
  audiences: "Audiences",
  journeys: "Journeys",
  objects: "Custom objects",
  suppressions: "Suppressions",
  metrics: "Metrics",
} as const;

export type StudioTab = keyof typeof STUDIO_TAB_LABELS;

export const STUDIO_TABS = Object.keys(STUDIO_TAB_LABELS) as readonly StudioTab[];

export const isStudioTab = (value: unknown): value is StudioTab => typeof value === "string" && Object.hasOwn(STUDIO_TAB_LABELS, value);
