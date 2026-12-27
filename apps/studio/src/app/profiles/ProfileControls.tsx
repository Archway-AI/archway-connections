"use client";

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Badge, Button, Input } from "@archwayai/ui/ui";
import type { ProfileDetailResponse } from "../../lib/types.ts";
import {
  SPLIT_ID_TYPES,
  type ProfileMergeBody,
  type ProfileMergeResponse,
  type ProfilePatchBody,
  type ProfilePatchOp,
  type ProfileSplitBody,
  type SuppressionChannel,
  type SuppressionsBulkBody,
  type SuppressionsBulkResponse,
  type UnsuppressBody,
} from "../../lib/cdp-types.ts";
import { cdpWrite, newIdempotencyKey, validateAuditReason } from "../../lib/cdp-write-client.ts";
import {
  ConfirmDialog,
  ErrorAlert,
  Field,
  Modal,
  NativeSelect,
  parseLooseValue,
  ReasonField,
  useAction,
  WriteButton,
} from "../audiences/write-ui.tsx";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MERGE_REASONS = ["governed_manual_merge", "anon_to_known", "priority_demotion"] as const;
type MergeReason = (typeof MERGE_REASONS)[number];

interface ControlProps {
  readonly detail: ProfileDetailResponse;
  readonly canWrite: boolean;
  readonly workspaceId: string | null;
  readonly onChanged: () => void;
  readonly onMerged: (survivingProfileId: string) => void;
}

type Open = "attributes" | "merge" | "split" | null;
type SuppressionTarget = { readonly channel: SuppressionChannel; readonly suppress: boolean };

const CHANNEL_ROWS: readonly { readonly channel: SuppressionChannel; readonly label: string }[] = [
  { channel: "email", label: "Email" },
  { channel: "sms", label: "SMS" },
  { channel: "push", label: "Push" },
  { channel: "all", label: "All channels" },
];

function endpointAddress(detail: ProfileDetailResponse, channel: string): string | null {
  const ep = detail.endpoints.find((e) => e.channel.toLowerCase() === channel && e.address_or_token.trim() !== "");
  return ep ? ep.address_or_token : null;
}

function channelSuppressed(detail: ProfileDetailResponse, channel: SuppressionChannel): boolean | null {
  if (channel === "all") return detail.suppressed;
  const ledgerKey = `${channel}:marketing`;
  const ledgerVal = detail.consent_state?.[ledgerKey];
  const ledgerSuppressed =
    typeof ledgerVal === "string"
      ? ledgerVal.toLowerCase() === "suppressed"
      : typeof ledgerVal === "object" && ledgerVal !== null && typeof (ledgerVal as Record<string, unknown>)["status"] === "string"
        ? String((ledgerVal as Record<string, unknown>)["status"]).toLowerCase() === "suppressed"
        : false;
  const eps = detail.endpoints.filter((e) => {
    const ch = e.channel.toLowerCase();
    return channel === "push" ? ch === "push" || ch.startsWith("push_") : ch === channel;
  });
  if (ledgerSuppressed) return true;
  if (eps.length === 0) return null;
  return eps.some((e) => e.status.toLowerCase().includes("suppress"));
}

export function ProfileControls(props: ControlProps) {
  const { detail, canWrite, workspaceId, onChanged } = props;
  const [open, setOpen] = useState<Open>(null);
  const [target, setTarget] = useState<SuppressionTarget | null>(null);

  const close = () => setOpen(null);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <WriteButton canWrite={canWrite} variant="secondary" size="sm" onClick={() => setOpen("attributes")}>
          Edit attributes
        </WriteButton>
        <WriteButton canWrite={canWrite} variant="secondary" size="sm" onClick={() => setOpen("merge")}>
          Merge profile
        </WriteButton>
        <WriteButton canWrite={canWrite} variant="secondary" size="sm" onClick={() => setOpen("split")}>
          Split identity
        </WriteButton>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[30rem] text-left text-xs">
          <thead>
            <tr className="border-b border-ds-line text-ds-muted">
              <th className="py-2 pr-3 font-medium">Channel</th>
              <th className="py-2 pr-3 font-medium">State</th>
              <th className="py-2 text-right font-medium">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ds-line-soft">
            {CHANNEL_ROWS.map(({ channel, label }) => {
              const state = channelSuppressed(detail, channel);
              const address = channel === "email" || channel === "sms" ? endpointAddress(detail, channel) : null;
              let blocked: string | null = null;
              if (channel === "push") {
                blocked = "Push has no per-profile address to suppress. Use All channels instead.";
              } else if ((channel === "email" || channel === "sms") && !address && state !== true) {
                blocked = `This profile has no ${label.toLowerCase()} address to suppress.`;
              }
              return (
                <tr key={channel}>
                  <td className="py-2.5 pr-3 font-medium text-ds-foreground">{label}</td>
                  <td className="py-2.5 pr-3">
                    <Badge tone={state === true ? "err" : "neutral"}>
                      {state === true ? "Suppressed" : state === false ? "Not suppressed" : "No endpoint"}
                    </Badge>
                    {blocked ? <p className="mt-1 text-[0.6875rem] text-ds-muted">{blocked}</p> : null}
                  </td>
                  <td className="py-2.5 text-right">
                    <WriteButton
                      canWrite={canWrite}
                      variant={state === true ? "secondary" : "danger"}
                      size="sm"
                      disabled={state !== true && blocked !== null}
                      aria-label={`${state === true ? "Unsuppress" : "Suppress"} ${label}`}
                      onClick={() => setTarget({ channel, suppress: state !== true })}
                    >
                      {state === true ? "Unsuppress" : "Suppress"}
                    </WriteButton>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {open === "attributes" ? (
        <AttributesDialog detail={detail} workspaceId={workspaceId} onClose={close} onDone={() => { close(); onChanged(); }} />
      ) : null}
      {open === "merge" ? (
        <MergeDialog
          detail={detail}
          workspaceId={workspaceId}
          onClose={close}
          onMerged={(id) => {
            close();
            props.onMerged(id);
          }}
        />
      ) : null}
      {open === "split" ? (
        <SplitDialog detail={detail} workspaceId={workspaceId} onClose={close} onDone={() => { onChanged(); }} />
      ) : null}
      {target ? (
        <ConfirmDialog
          open
          onClose={() => setTarget(null)}
          title={`${target.suppress ? "Suppress" : "Unsuppress"} ${target.channel === "all" ? "all channels" : target.channel}?`}
          description={
            target.suppress
              ? "This profile will stop receiving messages on this channel."
              : "This profile may receive messages on this channel again, if consent allows."
          }
          confirmLabel={target.suppress ? "Suppress" : "Unsuppress"}
          destructive={target.suppress}
          requireReason
          onConfirm={async (reason) => {
            await applySuppression(detail, target, workspaceId, reason);
            onChanged();
          }}
        />
      ) : null}
    </div>
  );
}

async function applySuppression(
  detail: ProfileDetailResponse,
  target: SuppressionTarget,
  workspaceId: string | null,
  reason: string,
): Promise<void> {
  const id = detail.profile_id;
  if (target.suppress) {
    if (target.channel === "all") {
      const body: ProfilePatchBody = { suppressed: true };
      await cdpWrite(`/api/studio/profiles/${encodeURIComponent(id)}/attributes`, {
        method: "PATCH",
        workspaceId,
        json: body,
        reason,
      });
      return;
    }
    const address = endpointAddress(detail, target.channel);
    if (!address) throw new Error("This profile has no address on that channel.");
    const entry = target.channel === "email" ? { email: address } : { phone: address };
    const body: SuppressionsBulkBody = { entries: [entry], channel: target.channel };
    const res = await cdpWrite<SuppressionsBulkResponse>("/api/studio/suppressions", {
      method: "POST",
      workspaceId,
      json: body,
      reason,
      idempotencyKey: newIdempotencyKey("profile-suppress"),
    });
    if (res.suppressed < 1) {
      const why = res.errors[0]?.message ?? (res.erased > 0 ? "The profile is erased." : "The server skipped this address.");
      throw new Error(`Nothing was suppressed. ${why}`);
    }
    return;
  }
  const body: UnsuppressBody = { profile_id: id, channel: target.channel };
  await cdpWrite("/api/studio/suppressions", { method: "DELETE", workspaceId, json: body, reason });
}

// ---- Attributes -----------------------------------------------------------------------------------------------------

interface OpRow {
  readonly id: number;
  readonly op: "set" | "unset";
  readonly key: string;
  readonly value: string;
}

function AttributesDialog({
  detail,
  workspaceId,
  onClose,
  onDone,
}: {
  readonly detail: ProfileDetailResponse;
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onDone: () => void;
}) {
  const action = useAction();
  const [rows, setRows] = useState<readonly OpRow[]>([{ id: 1, op: "set", key: "", value: "" }]);
  const [nextId, setNextId] = useState(2);
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const patch = (id: number, p: Partial<Omit<OpRow, "id">>) =>
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...p } : r)));

  const submit = async () => {
    setFormError(null);
    const ops: ProfilePatchOp[] = [];
    for (const row of rows) {
      const key = row.key.trim();
      if (!key) {
        setFormError("Every row needs an attribute key.");
        return;
      }
      ops.push(row.op === "unset" ? { op: "unset", key } : { op: "set", key, value: parseLooseValue(row.value) });
    }
    if (ops.length === 0) {
      setFormError("Add at least one change.");
      return;
    }
    const problem = validateAuditReason(reason);
    if (problem) {
      setFormError(problem);
      return;
    }
    const body: ProfilePatchBody = { ops };
    const ok = await action.run(async () => {
      await cdpWrite(`/api/studio/profiles/${encodeURIComponent(detail.profile_id)}/attributes`, {
        method: "PATCH",
        workspaceId,
        json: body,
        reason: reason.trim(),
      });
      return true;
    });
    if (ok) onDone();
  };

  return (
    <Modal open onClose={onClose} wide title="Edit attributes" description="Set or remove profile attributes. Values that parse as JSON are stored as JSON, anything else as text.">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {rows.map((row, index) => (
          <div key={row.id} className="grid grid-cols-[6rem_1fr_1fr_auto] items-center gap-2">
            <NativeSelect
              aria-label={`Change ${index + 1} operation`}
              value={row.op}
              onChange={(e) => patch(row.id, { op: e.target.value === "unset" ? "unset" : "set" })}
            >
              <option value="set">Set</option>
              <option value="unset">Unset</option>
            </NativeSelect>
            <Input aria-label={`Change ${index + 1} key`} placeholder="key" value={row.key} onChange={(e) => patch(row.id, { key: e.target.value })} />
            <Input
              aria-label={`Change ${index + 1} value`}
              placeholder={row.op === "unset" ? "-" : 'value, e.g. 3, true, "text"'}
              disabled={row.op === "unset"}
              value={row.value}
              onChange={(e) => patch(row.id, { value: e.target.value })}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Remove change ${index + 1}`}
              onClick={() => setRows((prev) => prev.filter((r) => r.id !== row.id))}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
            </Button>
          </div>
        ))}
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="gap-1"
          onClick={() => {
            setRows((prev) => [...prev, { id: nextId, op: "set", key: "", value: "" }]);
            setNextId(nextId + 1);
          }}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          <span>Add change</span>
        </Button>
        <ReasonField id="attr-reason" value={reason} onChange={setReason} disabled={action.pending} />
        <ErrorAlert message={formError ?? action.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={action.pending}>
            {action.pending ? "Saving…" : "Apply changes"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ---- Merge ----------------------------------------------------------------------------------------------------------

function mergeReasonFrom(value: string): MergeReason {
  return MERGE_REASONS.find((r) => r === value) ?? "governed_manual_merge";
}

function MergeDialog({
  detail,
  workspaceId,
  onClose,
  onMerged,
}: {
  readonly detail: ProfileDetailResponse;
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onMerged: (survivingProfileId: string) => void;
}) {
  const action = useAction();
  const [direction, setDirection] = useState<"into_this" | "this_into_other">("into_this");
  const [otherId, setOtherId] = useState("");
  const [mergeReason, setMergeReason] = useState<MergeReason>("governed_manual_merge");
  const [typed, setTyped] = useState("");
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const other = otherId.trim().toLowerCase();
  const fromId = direction === "into_this" ? other : detail.profile_id;
  const toId = direction === "into_this" ? detail.profile_id : other;

  const submit = async () => {
    setFormError(null);
    if (!UUID_RE.test(other)) {
      setFormError("The other profile must be a profile UUID.");
      return;
    }
    if (other === detail.profile_id) {
      setFormError("Choose a different profile.");
      return;
    }
    if (typed.trim().toLowerCase() !== fromId) {
      setFormError("Type the full ID of the profile that will be deleted to confirm.");
      return;
    }
    const problem = validateAuditReason(reason);
    if (problem) {
      setFormError(problem);
      return;
    }
    const body: ProfileMergeBody = { from_profile_id: fromId, to_profile_id: toId, reason: mergeReason };
    const res = await action.run(() =>
      cdpWrite<ProfileMergeResponse>("/api/studio/profiles/merge", {
        method: "POST",
        workspaceId,
        json: body,
        reason: reason.trim(),
        idempotencyKey: newIdempotencyKey("profile-merge"),
      }),
    );
    if (res) onMerged(res.to_profile_id ?? toId);
  };

  return (
    <Modal open onClose={onClose} wide title="Merge profiles" description="Move all data from one profile into another. The source profile is deleted.">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Direction" htmlFor="merge-direction">
          <NativeSelect
            id="merge-direction"
            value={direction}
            onChange={(e) => setDirection(e.target.value === "this_into_other" ? "this_into_other" : "into_this")}
          >
            <option value="into_this">Merge another profile into this one</option>
            <option value="this_into_other">Merge this profile into another</option>
          </NativeSelect>
        </Field>
        <Field label="Other profile ID" htmlFor="merge-other" hint="The UUID of the other profile.">
          <Input id="merge-other" value={otherId} onChange={(e) => setOtherId(e.target.value)} autoComplete="off" />
        </Field>
        <Field label="Merge reason" htmlFor="merge-reason-enum">
          <NativeSelect id="merge-reason-enum" value={mergeReason} onChange={(e) => setMergeReason(mergeReasonFrom(e.target.value))}>
            {MERGE_REASONS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <div role="note" className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3 py-2 text-xs text-ds-danger">
          <p>
            Profile <span className="aui-mono">{fromId || "(enter the other profile ID)"}</span> will be deleted. This cannot be undone.
          </p>
          <p className="mt-1">
            Surviving profile: <span className="aui-mono">{toId || "(enter the other profile ID)"}</span>
          </p>
        </div>
        <Field label="Type the ID of the profile to be deleted" htmlFor="merge-typed">
          <Input id="merge-typed" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </Field>
        <ReasonField id="merge-audit-reason" value={reason} onChange={setReason} disabled={action.pending} />
        <ErrorAlert message={formError ?? action.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" size="sm" disabled={action.pending}>
            {action.pending ? "Merging…" : "Merge profiles"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ---- Split ----------------------------------------------------------------------------------------------------------

function SplitDialog({
  detail,
  workspaceId,
  onClose,
  onDone,
}: {
  readonly detail: ProfileDetailResponse;
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onDone: () => void;
}) {
  const action = useAction();
  const candidates = detail.identities.filter((i) => SPLIT_ID_TYPES.some((t) => t === i.id_type));
  const [index, setIndex] = useState(0);
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [done, setDone] = useState<Readonly<Record<string, unknown>> | null>(null);

  const submit = async () => {
    setFormError(null);
    const chosen = candidates[index];
    if (!chosen) {
      setFormError("Choose an identity to split off.");
      return;
    }
    const idType = SPLIT_ID_TYPES.find((t) => t === chosen.id_type);
    if (!idType) return;
    const problem = validateAuditReason(reason);
    if (problem) {
      setFormError(problem);
      return;
    }
    const body: ProfileSplitBody = { id_type: idType, id_value_norm: chosen.id_value_norm };
    const res = await action.run(() =>
      cdpWrite<Readonly<Record<string, unknown>>>(`/api/studio/profiles/${encodeURIComponent(detail.profile_id)}/split`, {
        method: "POST",
        workspaceId,
        json: body,
        reason: reason.trim(),
        idempotencyKey: newIdempotencyKey("profile-split"),
      }),
    );
    if (res) {
      setDone(res);
      onDone();
    }
  };

  const splitProfileId =
    done && typeof done["split_profile_id"] === "string"
      ? done["split_profile_id"]
      : done && typeof done["new_profile_id"] === "string"
        ? done["new_profile_id"]
        : null;

  return (
    <Modal open onClose={onClose} title="Split identity" description="Move one identity off this profile into a new profile.">
      {done ? (
        <div className="space-y-3">
          <p role="status" className="rounded-ds-sm border border-ds-ok/40 bg-ds-ok-soft px-3 py-2 text-xs text-ds-foreground">
            Identity split off.{" "}
            {splitProfileId ? (
              <>
                New profile{" "}
                <a className="underline aui-mono" href={`/profiles/${encodeURIComponent(splitProfileId)}`}>
                  {splitProfileId}
                </a>
                .
              </>
            ) : null}
          </p>
          <div className="flex justify-end">
            <Button type="button" variant="secondary" size="sm" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      ) : candidates.length === 0 ? (
        <p className="text-xs text-ds-muted">
          This profile has no identity that can be split off. Splittable types: {SPLIT_ID_TYPES.join(", ")}.
        </p>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="Identity to split off" htmlFor="split-identity">
            <NativeSelect id="split-identity" value={String(index)} onChange={(e) => setIndex(Number(e.target.value))}>
              {candidates.map((c, i) => (
                <option key={`${c.id_type}:${c.id_value_norm}`} value={i}>
                  {c.id_type}: {c.id_value_norm.length > 48 ? `${c.id_value_norm.slice(0, 48)}…` : c.id_value_norm}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <ReasonField id="split-reason" value={reason} onChange={setReason} disabled={action.pending} />
          <ErrorAlert message={formError ?? action.error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" size="sm" disabled={action.pending}>
              {action.pending ? "Splitting…" : "Split identity"}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
