import type { FrameNavGroup } from "@archwayai/ui/frame";

export const settingsSections = [
  { id: "general", label: "General", href: "/settings", icon: "gear" },
  { id: "safety", label: "Safety", href: "/settings?section=safety", icon: "lock" },
  { id: "matching", label: "Matching people", href: "/settings?section=matching", icon: "people" },
  { id: "transfer", label: "Import and export", href: "/settings?section=transfer", icon: "page" },
] as const satisfies FrameNavGroup["items"];

export function settingsSection(value: string | null) {
  return settingsSections.find((section) => section.id === value) ?? settingsSections[0];
}
