"use client";
import { UnsavedChanges, type UnsavedChangesHandle } from "@archwayai/ui/ui";
import { useRouter } from "next/navigation";
import { useEffect, type RefObject } from "react";

// Search results navigate programmatically and do not fire link clicks.
export function navigateFromSearch(go: () => void) {
  if (window.dispatchEvent(new CustomEvent("studio-search-navigation", { cancelable: true, detail: go })))
    go();
}
export type DraftRef = RefObject<UnsavedChangesHandle | null>;

export function DraftGuard({
  guard,
  dirty,
  discard,
}: {
  guard: DraftRef;
  dirty: boolean;
  discard: () => void;
}) {
  const router = useRouter();
  useEffect(() => {
    if (!dirty) return;
    function search(event: Event) {
      if (!guard.current) return;
      event.preventDefault();
      guard.current.requestLeave((event as CustomEvent<() => void>).detail);
    }
    window.addEventListener("studio-search-navigation", search);
    return () => window.removeEventListener("studio-search-navigation", search);
  }, [dirty, guard]);
  // Only the portalled leave dialog is needed. The page owns validation and Save.
  return dirty ? (
    <div hidden>
      <UnsavedChanges
        ref={guard}
        changes={[{ label: "Draft", before: "", after: "Changed" }]}
        leaveDialog={{ description: "Your changes on this page are not saved.", stayLabel: "Stay" }}
        onDiscard={discard}
        onNavigate={(href) => router.push(href)}
        onSave={() => {}}
      />
    </div>
  ) : null;
}
