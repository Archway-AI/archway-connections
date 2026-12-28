"use client";

import type { StudioDestinationSummary } from "../lib/types.ts";
import { Badge, type BadgeTone } from "@archwayai/ui/ui";
import { humanizeConsentScope } from "../lib/format.ts";

export function deliveryStatusTone(status: string): BadgeTone {
  switch (status.toLowerCase()) {
    case "delivered":
    case "ok":
    case "completed":
    case "active":
    case "live":
    case "closed":
    case "subscribed":
      return "ok";
    case "pending":
    case "in_flight":
    case "leased":
    case "maybe_delivered":
    case "retry":
    case "half_open":
    case "paused":
    case "pending_double_opt_in":
    case "warning":
      return "warn";
    case "dead":
    case "dropped":
    case "dead_letter":
    case "failed":
    case "open":
    case "reauth":
    case "suppressed":
    case "unsubscribed":
    case "bounced":
    case "revoked":
      return "err";
    case "blocked_consent":
    case "skipped":
    case "draft":
    case "disabled":
    case "archived":
    default:
      return "neutral";
  }
}

export function consentScopeTone(scope: string): BadgeTone {
  switch (scope.toLowerCase()) {
    case "marketing":
      return "ok";
    case "analytics":
      return "accent";
    case "denied":
      return "err";
    case "unknown":
    case "none":
    default:
      return "neutral";
  }
}

export function StatusPill({
  status,
  label,
  quiet,
}: {
  readonly quiet?: boolean;
  readonly status: string;
  readonly label?: string | undefined;
}) {
  const display = label ?? (status === "delivered" ? "Accepted" : status === "maybe_delivered" ? "Unconfirmed" : status.replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase()));
  const tone = deliveryStatusTone(status);
  return <Badge className={quiet ? "text-[13px]! font-normal! text-ds-muted!" : ""} tone={quiet && tone === "err" ? "bad" : tone}>{display}</Badge>;
}

export function ConsentPill({ scope }: { readonly scope: string }) {
  return <Badge tone={consentScopeTone(scope)}>{humanizeConsentScope(scope)}</Badge>;
}

export function DestinationStatus({
  destination: d,
}: {
  destination: Pick<StudioDestinationSummary, "enabled" | "needs_reauth" | "paused_reason" | "test_mode"> & {
    breaker_state?: string;
  };
}) {
  return d.needs_reauth ? (
    <SignedOut />
  ) : d.paused_reason ? (
    <Badge tone="warn">Paused</Badge>
  ) : !d.enabled ? (
    <Badge tone="idle">Off</Badge>
  ) : d.breaker_state === "open" ? (
    <Badge tone="err">Delivery stopped</Badge>
  ) : d.test_mode ? (
    <Badge tone="idle">Test mode</Badge>
  ) : (
    <Badge tone="ok">On</Badge>
  );
}

export function SignedOut() {
  return <Badge tone="bad" className="text-[13px] font-normal">Signed out</Badge>;
}
