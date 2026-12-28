"use client";

import { useState } from "react";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { cdpWrite, StudioWriteError } from "../../lib/cdp-write-client.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import { ErrorAlert } from "../audiences/write-ui.tsx";

const statusLabels = {
  subscribed: "Subscribed",
  unsubscribed: "Unsubscribed",
  not_subscribed: "Not subscribed",
  pending_double_opt_in: "Awaiting confirmation",
  never_subscribed: "Never subscribed",
  suppressed: "Suppressed",
  unknown: "Unknown",
};

const states = {
  ready: { label: "Ready", tone: "neutral" },
  matched: { label: "Matched", tone: "ok" },
  blocked: { label: "Blocked", tone: "warn" },
  pending: { label: "Pending", tone: "warn" },
  uncertain: { label: "Uncertain", tone: "warn" },
} as const;

const reasons: Record<string, string> = {
  missing_endpoint: "No active contact for this channel.",
  ambiguous_endpoint: "This channel has more than one contact.",
  invalid_endpoint: "This contact is ineligible for testing.",
  no_consent: "No explicit marketing preference for this channel.",
  conflicting_consent: "Several consent records have the same timestamp. Review them before testing.",
  pending_double_opt_in: "Wait for the recipient to confirm.",
  suppressed: "Suppression protects this contact.",
  sms_proof_required: "SMS opt-in evidence is missing.",
  provider_unavailable: "The test status is unavailable. Check again later.",
  provider_unsubscribed: "The test account records an opt-out.",
  job_pending: "The test request is pending. Check status again to verify the result.",
  job_uncertain: "Delivery is uncertain. Check status before taking any further action.",
};

type Channel = {
  channel: "email" | "sms";
  consent: Exclude<keyof typeof statusLabels, "never_subscribed">;
  provider: Exclude<keyof typeof statusLabels, "not_subscribed" | "pending_double_opt_in">;
  state: keyof typeof states;
  action: "subscribe" | "unsubscribe" | null;
  revision: string;
  reason: string | null;
};

type Comparison = { test_mode: true; channels: readonly Channel[] };

function checkedChannels(result: Comparison): readonly Channel[] {
  if (result.test_mode !== true || !Array.isArray(result.channels) || result.channels.length !== 2 ||
      !result.channels.some(row => row.channel === "email") || !result.channels.some(row => row.channel === "sms")) {
    throw new Error("Invalid test comparison");
  }
  for (const row of result.channels) {
    if (!Object.hasOwn(statusLabels, row.consent) || !Object.hasOwn(statusLabels, row.provider) ||
        !Object.hasOwn(states, row.state) || !/^[a-f0-9]{64}$/.test(row.revision) ||
        (row.state === "ready" && (row.reason !== null || (row.action !== "subscribe" && row.action !== "unsubscribe")))) {
      throw new Error("Invalid channel status");
    }
  }
  return result.channels;
}

export function KlaviyoSubscriptions({ profileId, canWrite }: { profileId: string; canWrite: boolean }) {
  const { activeWorkspaceId, fetchJson } = useStudio();
  const path = `/api/studio/profiles/${encodeURIComponent(profileId)}/klaviyo-subscriptions`;
  const [channels, setChannels] = useState<readonly Channel[]>([]);
  const [review, setReview] = useState<Channel | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function checkStatus(change?: Channel) {
    if (busy || (change && (!canWrite || change !== review || !change.action || change.state !== "ready"))) return;
    setBusy(true);
    setError(null);
    setReview(null);
    try {
      const result = change
        ? await cdpWrite<Comparison>(path, {
            workspaceId: activeWorkspaceId,
            method: "POST",
            json: { channel: change.channel, action: change.action, revision: change.revision, confirm: true },
          })
        : await fetchJson<Comparison>(path);
      const rows = checkedChannels(result);
      if (change && rows.some(row => row.channel === change.channel && row.state === "ready")) {
        throw new Error("Unconfirmed request");
      }
      setChannels(rows);
    } catch (err) {
      setChannels([]);
      const status = err instanceof StudioWriteError || err instanceof StudioApiError ? err.status : null;
      if (status === 409) setError("Consent or test status changed. Check status again before confirming.");
      else if (status === 403) setError("You do not have permission for this test.");
      else if (status === 428) setError("Action Ledger requires a warrant for this test.");
      else setError(change
        ? "The test request could not be confirmed. Check status before taking any further action."
        : "Could not read test subscriptions. Check status again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Klaviyo subscriptions">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>Klaviyo subscriptions</CardTitle>
              <Badge tone="neutral">Test only</Badge>
            </div>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void checkStatus()}>Check status</Button>
          </div>
          <CardDescription>Compare marketing consent with the local test receiver. Changes here leave saved consent and live Klaviyo subscriptions untouched.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-[13px] text-ds-muted">
          {busy && <p role="status">Checking test subscriptions…</p>}
          <ErrorAlert message={error} />
          <div aria-live="polite" className="grid gap-3 md:grid-cols-2">
            {channels.map(row => {
              const email = row.channel === "email";
              const title = email ? "Email" : "Text";
              const name = email ? "email" : "SMS";
              const subscribe = row.action === "subscribe";
              const ready = canWrite && row.state === "ready";
              return (
                <div key={row.channel} role="group" aria-label={title} className="min-w-0 space-y-2">
                  <div className="flex items-center gap-2">
                    <Badge tone={states[row.state].tone}>{states[row.state].label}</Badge>
                    <h3 className="font-medium text-ds-foreground">{title}</h3>
                  </div>
                  <dl className="grid gap-2 rounded-ds-sm border border-ds-line p-3 [&_div]:flex [&_div]:justify-between [&_dd]:text-right">
                    <div><dt>Saved consent</dt><dd className="text-ds-foreground">{statusLabels[row.consent]}</dd></div>
                    <div><dt>Test receiver</dt><dd className="text-ds-foreground">{statusLabels[row.provider]}</dd></div>
                  </dl>
                  {row.reason && <p>{Object.hasOwn(reasons, row.reason) ? reasons[row.reason] : "Check status again before making changes."}</p>}
                  {ready && review !== row && (
                    <Button variant="secondary" size="sm" disabled={busy || review !== null} onClick={() => setReview(row)}>
                      {subscribe ? "Subscribe" : "Unsubscribe"} {name}
                    </Button>
                  )}
                  {ready && review === row && (
                    <>
                      <p className="text-ds-foreground">
                        {subscribe ? `Subscribe this test profile to ${name} marketing?` : `Unsubscribe this test profile from ${name} marketing?`}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button variant="ink" size="sm" disabled={busy} onClick={() => void checkStatus(row)}>
                          {subscribe ? "Confirm subscription" : "Confirm unsubscribe"}
                        </Button>
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => setReview(null)}>Go back</Button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>
    </section>
  );
}
