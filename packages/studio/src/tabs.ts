// The operator surfaces. Shared by the server renderer and the page shell.

export const STUDIO_TAB_LABELS = {
  destinations: "Destinations",
  audiences: "Groups",
  journeys: "Journeys",
  metrics: "Events",
  suppressions: "Do not contact",
  objects: "Record types",
  inspector: "Activity",
  governance: "Event rules",
} as const;

export type StudioTab = keyof typeof STUDIO_TAB_LABELS;

export const STUDIO_TABS = Object.keys(STUDIO_TAB_LABELS) as readonly StudioTab[];

export const isStudioTab = (value: unknown): value is StudioTab => typeof value === "string" && Object.hasOwn(STUDIO_TAB_LABELS, value);
