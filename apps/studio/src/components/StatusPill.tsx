"use client";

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
}: {
  readonly status: string;
  readonly label?: string | undefined;
}) {
  const display =
    label ??
    status
      .replaceAll("_", " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  return <Badge tone={deliveryStatusTone(status)}>{display}</Badge>;
}

export function ConsentPill({ scope }: { readonly scope: string }) {
  return <Badge tone={consentScopeTone(scope)}>{humanizeConsentScope(scope)}</Badge>;
}
