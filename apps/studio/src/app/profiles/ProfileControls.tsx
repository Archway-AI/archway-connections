"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { MoreActions } from "../../components/MoreActions.tsx";
import { PageActions } from "@archwayai/ui/frame";
import { Badge, Button, DataTable, DialogFooter, Disclosure, Input, RadioGroup, SelectField } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { LINK_BUTTON } from "../../components/AddDestinationModal.tsx";
import { eventLabel, formatCalendarDate, formatProfileDate, profileDisplayName } from "../../lib/format.ts";
import type { ProfileDetailResponse, ProfileIdentity } from "../../lib/types.ts";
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
const IDENTITY_NAMES: Readonly<Record<string, string>> = {
  customer_id: "Customer number",
  instance_id: "Website visitor",
  external_id: "External reference",
  email_hash: "Email, hidden",
  phone_hash: "Phone, hidden",
};

function identityName(identity: ProfileIdentity): string {
  return IDENTITY_NAMES[identity.id_type] ?? "Other identifier";
}

function identityValue(identity: ProfileIdentity): string {
  const value = identity.id_value_norm;
  return identity.id_type === "customer_id" || identity.id_type === "external_id" ? value : `Ends in ${value.slice(-4)}`;
}

interface ControlProps {
  readonly detail: ProfileDetailResponse;
  readonly canWrite: boolean;
  readonly workspaceId: string | null;
  readonly onChanged: () => void;
  readonly onMerged: (survivingProfileId: string) => void;
  readonly onRefresh: () => void;
  readonly loading: boolean;
  readonly activeTab: string;
}

type Open = "attributes" | "merge" | "split" | null;
type SuppressionTarget = { readonly channel: SuppressionChannel; readonly suppress: boolean };

const CHANNEL_ROWS: readonly { readonly channel: SuppressionChannel; readonly label: string }[] = [
  { channel: "email", label: "Email" },
  { channel: "sms", label: "Text" },
  { channel: "push", label: "App messages" },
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

export function IdentityDetails({ detail }: { readonly detail: ProfileDetailResponse }) {
  return (
    (detail.identities.length > 0 || detail.merges.length > 0) && <Disclosure summary="For developers">
          <pre className="whitespace-pre-wrap break-all">{JSON.stringify(detail.merges, null, 2)}</pre>
          <ul className="grid gap-1 break-all">{detail.identities.map((identity) => <li key={`${identity.id_type}:${identity.id_value_norm}`}>
            {identityName(identity)} · {identity.id_type} · {identity.id_value_norm}
          </li>)}</ul>
        </Disclosure>
  );
}

export function ProfileControls(props: ControlProps) {
  const { detail, canWrite, workspaceId, onChanged, activeTab, onRefresh, loading } = props;
  const [open, setOpen] = useState<Open>(null);
  const [target, setTarget] = useState<SuppressionTarget | null>(null);
  const [splitIdentity, setSplitIdentity] = useState<ProfileIdentity | null>(null);

  const close = () => setOpen(null);
  const name = profileDisplayName(detail);
  const email = endpointAddress(detail, "email");
  const contactRows = CHANNEL_ROWS.map(({ channel, label }) => {
    const blocked = channelSuppressed(detail, channel);
    const address = channel === "email" || channel === "sms" ? endpointAddress(detail, channel) : null;
    const consent = detail.consent_state[`${channel}:marketing`] ?? detail.consent_state[channel];
    const state = typeof consent === "object" && consent !== null && "status" in consent
      ? consent.status : consent;
    const since = typeof consent === "object" && consent !== null && "effectiveAt" in consent &&
      typeof consent.effectiveAt === "string" ? formatCalendarDate(consent.effectiveAt).replace(/\s\d{4}$/, "") : "—";
    return { channel, label, blocked, address, state: typeof state === "string" ? state : null, since };
  });

  return (
    <>
      <PageActions title={name} back={{ label: "Profiles", href: "/profiles" }}
        {...(email ? { titleBadge: <span className={activeTab === "events" ? "break-all text-sm text-ds-muted" : "break-all text-[13px] text-ds-muted"}>{email}</span> } : {})}
      >
        {activeTab !== "events" && <>
          <WriteButton canWrite={canWrite} variant="secondary" size="sm" onClick={() => setOpen("attributes")}>
            Edit attributes
          </WriteButton>
          <WriteButton canWrite={canWrite} variant="secondary" size="sm" onClick={() => setOpen("merge")}>
            Merge
          </WriteButton>
        </>}
        <MoreActions onRefresh={onRefresh} refreshing={loading} actions={activeTab === "events" ? [
          { label: "Edit attributes", disabled: !canWrite, onSelect: () => setOpen("attributes") },
          { label: "Merge", disabled: !canWrite, onSelect: () => setOpen("merge") },
        ] : []} />
      </PageActions>

      {activeTab === "consent" && (
        <>
          <div className="[--aui-table-actions-width:10rem] md:[&_tbody_tr]:h-14">
          <DataTable
            label="Consent"
            rows={contactRows}
            rowId={(row) => row.channel}
            columns={[
              { id: "label", label: "Channel", width: "31%", phone: "primary", cell: (row) => row.label },
              { id: "address", label: "Address", width: "22%", phone: "secondary", cell: (row) => <span className="break-all">{row.address ?? "—"}</span> },
              { id: "consent", label: "Consent", width: "17%", phone: "state", cell: (row) => (
                <Badge tone={row.blocked ? "err" : row.state === "subscribed" ? "ok" : "idle"}>
                  {row.blocked ? "Blocked" : row.channel === "all" ? "Not blocked" :
                    row.blocked === null && !row.state ? "No endpoint" :
                    row.state === "subscribed" ? "Agreed" : row.state === "unsubscribed" ? "Opted out" :
                    row.state === "not_subscribed" ? "Not subscribed" : row.state ? eventLabel(row.state) : "Not known"}
                </Badge>
              ) },
              { id: "since", label: "Since", phone: "extra", cell: (row) => row.since },
            ]}
            rowActions={({ channel, label, blocked, address }) => {
              if (blocked !== true && channel !== "all" && !address) {
                return <span className="whitespace-nowrap text-[13px] text-ds-muted">Nothing to block</span>;
              }
              const action = blocked ? "Allow again" : "Do not contact";
              return (
                <WriteButton canWrite={canWrite} variant="secondary" size="sm"
                  aria-label={`${action}: ${label}`}
                  onClick={() => setTarget({ channel, suppress: blocked !== true })}
                >{action}</WriteButton>
              );
            }}
          />
          </div>
          <p className="text-[13px] leading-[18px] text-ds-muted">Allowing a channel again still requires consent. Use All channels to block app messages.</p>
          <Disclosure summary="For developers">
            <pre className="whitespace-pre-wrap break-all">{JSON.stringify({
              consent: detail.consent_state,
              endpoints: detail.endpoints,
            }, null, 2)}</pre>
          </Disclosure>
        </>
      )}
      {activeTab === "identities" && <>
        <DataTable
          label="Known as"
          rows={detail.identities}
          rowId={(identity) => `${identity.id_type}:${identity.id_value_norm}`}
          columns={[
            { id: "kind", width: "16%", label: "Kind", phone: "primary", cell: identityName },
            { id: "value", width: "56%", label: "Value", phone: "secondary", cell: (identity) =>
              <span className="block truncate" title={identityValue(identity)} tabIndex={0}>{identityValue(identity)}</span> },
            { id: "seen", label: "Last seen", phone: "value", cell: (identity) => formatProfileDate(identity.last_seen_at) },
          ]}
          rowActions={(identity) => SPLIT_ID_TYPES.some((kind) => kind === identity.id_type) && (
            <WriteButton canWrite={canWrite} variant="secondary" size="sm" onClick={() => {
              setSplitIdentity(identity);
              setOpen("split");
            }}>Split off</WriteButton>
          )}
        />
      </>}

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
        <SplitDialog detail={detail} selected={splitIdentity} workspaceId={workspaceId} onClose={close} onDone={onChanged} />
      ) : null}
      {target ? (
        <ConfirmDialog
          open
          onClose={() => setTarget(null)}
          title={target.suppress && target.channel === "email" ? `Stop email to ${name}?` :
            `${target.suppress ? "Do not contact" : "Allow again"}: ${name}`}
          description={
            target.suppress && target.channel === "email"
              ? "Consent still applies if you allow email again."
              : target.suppress
                ? `Messages to ${name} will be blocked for ${CHANNEL_ROWS.find((row) => row.channel === target.channel)?.label.toLowerCase()}.`
                : `Messages to ${name} may resume for ${CHANNEL_ROWS.find((row) => row.channel === target.channel)?.label.toLowerCase()} if consent allows.`
          }
          width="max-w-[560px]"
          confirmLabel={target.suppress ? "Do not contact" : "Allow again"}
          requireReason
          onConfirm={async (reason) => {
            await applySuppression(detail, target, workspaceId, reason);
            onChanged();
          }}
        />
      ) : null}
    </>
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
    <Modal open onClose={onClose} width="max-w-[664px]" title="Edit attributes" description="Set a value or remove it from this profile.">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="divide-y divide-ds-line rounded-ds-md border border-ds-line">
        <div className="grid grid-cols-[1fr_6rem_1fr] gap-2 px-2 py-2 text-xs text-ds-dim sm:grid-cols-[9.875rem_7.375rem_minmax(0,1fr)] sm:px-4">
          <span>Attribute</span><span>Change</span><span>Value</span>
        </div>
        {rows.map((row, index) => (
          <div key={row.id} className="grid grid-cols-[minmax(0,1fr)_6rem_minmax(0,1fr)] items-center gap-2 px-2 py-[11px] sm:grid-cols-[9.875rem_7.375rem_minmax(0,1fr)] sm:px-4">
            <div className="relative min-w-0">
              <Input className={row.key ? "peer border-transparent shadow-none" : "peer"} aria-label={`Change ${index + 1} key`} placeholder="Attribute" value={row.key} onChange={(e) => patch(row.id, { key: e.target.value })} />
              {row.key && <span aria-hidden title={row.key} className="pointer-events-none absolute inset-px flex items-center rounded-ds-sm bg-ds-card px-1 text-sm peer-focus:hidden">
                <span className="line-clamp-2 break-words">{eventLabel(row.key)}</span>
              </span>}
            </div>
            <div className={row.op === "set" ? "w-full sm:w-20" : "w-full sm:w-28"}>
              <NativeSelect className="text-sm! w-full! border-ds-edge!"
                aria-label={`Change ${index + 1} operation`}
                value={row.op}
                onChange={(e) => {
                  if (e.target.value === "discard") setRows((prev) => prev.filter((r) => r.id !== row.id));
                  else patch(row.id, { op: e.target.value === "unset" ? "unset" : "set" });
                }}
              >
                <option value="set">Set</option>
                <option value="unset">Remove</option>
                <option value="discard">Discard change</option>
              </NativeSelect>
            </div>
            {row.op === "unset" ? <span className="text-sm">—</span> : <Input
              aria-label={`Change ${index + 1} value`}
              className={row.value.length <= 6 ? "sm:w-[4.5rem]" : "sm:max-w-full"}
              placeholder='value, e.g. 3, true, "text"'
              value={row.value}
              onChange={(e) => patch(row.id, { value: e.target.value })}
            />}
          </div>
        ))}
        </div>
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
          <span>Add change</span>
        </Button>
        <ReasonField id="attr-reason" value={reason} onChange={setReason} disabled={action.pending} />
        <p className="text-[13px] leading-[18px] text-ds-muted">Values that parse as JSON are stored as JSON, anything else as text.</p>
        {rows.some(row => row.key.trim()) && <Disclosure summary="For developers">
          <ul className="break-all">{rows.filter(row => row.key.trim()).map(row =>
            <li key={row.id}><code>{row.key.trim()}</code></li>)}</ul>
        </Disclosure>}
        <ErrorAlert code={formError ? null : action.code} message={formError ?? action.error} />
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={action.pending}>
            {action.pending ? "Saving…" : "Apply changes"}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}

// ---- Merge ----------------------------------------------------------------------------------------------------------

function mergeReasonFrom(value: string): MergeReason {
  return MERGE_REASONS.find((r) => r === value) ?? "governed_manual_merge";
}

const MERGE_REASON_LABELS: Readonly<Record<MergeReason, string>> = {
  governed_manual_merge: "Manual merge",
  anon_to_known: "Match anonymous activity to a known person",
  priority_demotion: "Keep the higher-priority profile",
};

export function profileMergeReasonLabel(value: string) {
  const reason = MERGE_REASONS.find((item) => item === value);
  return reason ? MERGE_REASON_LABELS[reason] : "Merge recorded";
}

function mergePersonLabel(profile: ProfileDetailResponse, fallback = "This profile") {
  const name = profileDisplayName(profile, fallback);
  const email = profile.attributes["email"];
  return typeof email === "string" && email.trim() ? `${name}, ${email}` : name;
}

function orderCount(profile: ProfileDetailResponse) {
  const count = profile.orders.length;
  return `${count} recent ${count === 1 ? "order" : "orders"}`;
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
  const { fetchJson } = useStudio();
  const [direction, setDirection] = useState<"into_this" | "this_into_other">("into_this");
  const [otherId, setOtherId] = useState("");
  const [mergeReason, setMergeReason] = useState<MergeReason>("governed_manual_merge");
  const [typed, setTyped] = useState("");
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const other = otherId.trim().toLowerCase();
  const validOther = UUID_RE.test(other) && other !== detail.profile_id;
  const [lookup, setLookup] = useState<{ id: string; profile: ProfileDetailResponse | null } | null>(null);
  useEffect(() => {
    if (!validOther) return;
    const controller = new AbortController();
    void fetchJson<ProfileDetailResponse>(`/api/studio/profiles/${encodeURIComponent(other)}`, controller.signal)
      .then((profile) => {
        if (!controller.signal.aborted) setLookup({ id: other, profile });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLookup({ id: other, profile: null });
      });
    return () => controller.abort();
  }, [fetchJson, other, validOther]);
  const otherProfile = lookup?.id === other ? lookup.profile : null;
  const currentLabel = mergePersonLabel(detail);
  const otherLabel = otherProfile ? mergePersonLabel(otherProfile, "The other profile") : "The other profile";
  const deletedName = direction === "this_into_other"
    ? profileDisplayName(detail, "this profile")
    : otherProfile ? profileDisplayName(otherProfile, "the other profile") : "the other profile";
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
    <Modal open width="max-w-[560px]" onClose={() => { if (!action.pending) onClose(); }} title="Merge two profiles"
      description={`This merges the profiles and deletes the source profile (${deletedName}). You cannot undo the deletion.`}>
      <form className="space-y-3" onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}>
        <div className="pb-3"><RadioGroup legend={<span className="sr-only">Which profile should stay?</span>} name="merge-direction" value={direction} disabled={action.pending}
          options={[
            { value: "into_this", label: `Keep ${currentLabel}`, description: orderCount(detail) },
            { value: "this_into_other", label: `Keep ${otherLabel}`, description: otherProfile ? orderCount(otherProfile) : undefined },
          ]}
          onValueChange={(value) => {
            setDirection(value === "this_into_other" ? "this_into_other" : "into_this");
            setTyped("");
          }} />
        </div>
        <Field label="Other profile ID" htmlFor="merge-other">
          <Input id="merge-other" value={otherId} disabled={action.pending} onChange={(e) => {
            setOtherId(e.target.value);
            setTyped("");
          }} autoComplete="off" />
        </Field>
        {validOther && lookup?.id !== other && <p role="status" className="text-xs text-ds-muted">Looking up the other profile…</p>}
        {validOther && lookup?.id === other && !otherProfile && (
          <p role="status" className="text-xs text-ds-muted">Could not load the other person’s name or orders. Check the profile ID before merging.</p>
        )}
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 px-4 py-2 text-[13px]">
          <dt className="text-ds-muted">Keep profile</dt>
          <dd className="break-all text-right">{toId || "Not known"}</dd>
          <dt className="text-ds-muted">Delete profile</dt>
          <dd className="break-all text-right">{fromId || "Not known"}</dd>
        </dl>
        <Field label="Merge reason" htmlFor="merge-reason-enum">
          <SelectField id="merge-reason-enum" value={mergeReason} disabled={action.pending}
            options={MERGE_REASONS.map((value) => ({ value, label: MERGE_REASON_LABELS[value] }))}
            onValueChange={(value) => setMergeReason(mergeReasonFrom(value))} />
        </Field>
        <ReasonField id="merge-audit-reason" value={reason} onChange={setReason} disabled={action.pending} />
        <Field label="Type the full ID of the profile to delete" htmlFor="merge-typed">
          <Input id="merge-typed" value={typed} disabled={action.pending} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </Field>
        <ErrorAlert code={formError ? null : action.code} message={formError ?? action.error} />
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" size="sm" disabled={action.pending}>
            {action.pending ? "Merging…" : "Merge profiles"}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}

// ---- Split ----------------------------------------------------------------------------------------------------------

function SplitDialog({
  detail,
  selected,
  workspaceId,
  onClose,
  onDone,
}: {
  readonly detail: ProfileDetailResponse;
  readonly selected: ProfileIdentity | null;
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onDone: () => void;
}) {
  const action = useAction();
  const candidates = detail.identities.filter((i) => SPLIT_ID_TYPES.some((t) => t === i.id_type));
  const [index, setIndex] = useState(() => Math.max(0, candidates.findIndex((identity) =>
    identity.id_type === selected?.id_type && identity.id_value_norm === selected.id_value_norm,
  )));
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
    <Modal open onClose={onClose} width={done ? "max-w-[570px]" : "max-w-[480px]"} title={done ? "Profile split" : "Split off an address"}
      description={done ? "Both profiles are blocked from messages and lost their group access." :
        "The identifier moves to a new profile. Both profiles stop receiving messages and lose existing group access."}>
      {done ? (
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>Close</Button>
          {splitProfileId && <Link className={LINK_BUTTON.primary} href={`/profiles/${encodeURIComponent(splitProfileId)}`}>Open new profile</Link>}
        </DialogFooter>
      ) : candidates.length === 0 ? (
        <p className="text-xs text-ds-muted">
          This profile has no identity that can be split off. Connections can split customer numbers, website visitors, external references, email or phone.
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
            <SelectField id="split-identity" className="text-sm" value={String(index)}
              onValueChange={(value) => setIndex(Number(value))}
              options={candidates.map((identity, i) => ({
                value: String(i),
                label: `${identityName(identity)} ${identityValue(identity)}`,
              }))} />
          </Field>
          <ReasonField id="split-reason" value={reason} onChange={setReason} disabled={action.pending} />
          <ErrorAlert code={formError ? null : action.code} message={formError ?? action.error} />
          <DialogFooter>
            <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={action.pending}>
              {action.pending ? "Splitting…" : "Split off"}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Modal>
  );
}
