"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Users } from "lucide-react";
import { MoreActions } from "../../components/MoreActions.tsx";
import { PageActions } from "@archwayai/ui/frame";
import {
  Badge,
  Button,
  DataTable,
  EmptyState,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount } from "../../lib/format.ts";
import type {
  ObjectRecordsResponse,
  ObjectTypeRecord,
  ObjectTypesResponse,
} from "../../lib/cdp-types.ts";
import { errorText, useStudioWriteAccess } from "../../lib/cdp-write-client.ts";
import { ErrorAlert, ReadOnlyBanner, WriteButton } from "../audiences/write-ui.tsx";
import { LINK_BUTTON } from "../../components/AddDestinationModal.tsx";
import { ObjectTypeDialog } from "./ObjectTypeDialog.tsx";

export default function ObjectsPage() {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const router = useRouter();
  const [types, setTypes] = useState<readonly ObjectTypeRecord[]>([]);
  const [lockedSlugs, setLockedSlugs] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [cdpDisabled, setCdpDisabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ readonly kind: "create" } | { readonly kind: "edit"; readonly type: ObjectTypeRecord } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<ObjectTypesResponse>("/api/studio/objects");
      setCdpDisabled(res.cdpDisabled);
      setTypes(res.types);
      const probes = await Promise.all(
        res.types.map(async (t) => {
          try {
            const probe = await fetchJson<ObjectRecordsResponse>(
              `/api/studio/objects/${encodeURIComponent(t.slug)}/records?limit=1`,
            );
            return [t.slug, probe.records.length > 0] as const;
          } catch {
            return null;
          }
        }),
      );
      setLockedSlugs(new Map(probes.filter((probe) => probe !== null)));
    } catch (err) {
      setError(errorText(err, "Failed to load object types."));
    } finally {
      setLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void load();
  }, [load]);

  if (cdpDisabled) {
    return (
      <EmptyState
        icon={<Users aria-hidden="true" />}
        title="Record types are turned off"
        description="Ask your workspace administrator to turn on people features to use record types and linked records."
      />
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageActions>
        <MoreActions onRefresh={() => void load()} refreshing={loading} />
        <WriteButton canWrite={access.canWrite} variant="primary" size="sm" onClick={() => setDialog({ kind: "create" })}>
          New record type
        </WriteButton>
      </PageActions>
      <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} error={access.error} />
      <ErrorAlert message={access.error} />
      {error && types.length > 0 && <div className="flex flex-wrap items-center gap-2">
        <ErrorAlert message={error} />
        <Button variant="secondary" size="sm" onClick={() => void load()}>Try again</Button>
      </div>}
      <DataTable<ObjectTypeRecord>
        label="Record types" rows={types} rowId={(type) => type.slug}
        state={loading ? "loading" : types.length ? "ready" : error ? "failed" : "empty"}
        message={error ?? "Create a record type to start storing custom records."}
        onRetry={() => void load()}
        columns={[
          { id: "type", label: "Record type", width: "46%", phone: "primary", cell: (type) => <span className="block wrap-anywhere py-1 font-medium">{type.name}<small className="block text-[13px] leading-[18px] font-normal text-ds-muted">{type.slug}</small></span> },
          { id: "fields", label: "Fields", phone: "extra", align: "right", cell: (type) => formatCount(Object.keys(type.fields).length) },
          { id: "schema", label: "Can change fields", phone: "extra", cell: (type) => {
            const locked = lockedSlugs.get(type.slug);
            return locked === undefined ? "Not known" : locked ? <Badge tone="idle">Locked, has records</Badge> : <Badge tone="ok">Yes</Badge>;
          } },
        ]}
        rowActions={(type) => <div className="flex flex-wrap justify-end gap-2">
          <WriteButton canWrite={access.canWrite} variant="secondary" className="border border-ds-line" size="sm" aria-label={`Edit ${type.name}`}
            onClick={() => setDialog({ kind: "edit", type })}>Edit</WriteButton>
          <Link className={`${LINK_BUTTON.secondary} border-ds-line!`} aria-label={`Open records for ${type.name}`}
            href={`/objects/${encodeURIComponent(type.slug)}`}>Open records</Link>
        </div>}
      />
      {dialog ? (
        <ObjectTypeDialog
          existing={dialog.kind === "edit" ? dialog.type : undefined}
          takenSlugs={types.map((t) => t.slug)}
          locked={dialog.kind === "edit" && lockedSlugs.get(dialog.type.slug) === true}
          workspaceId={activeWorkspaceId}
          onClose={() => setDialog(null)}
          onSaved={(slug) => {
            setDialog(null);
            router.push(`/objects/${encodeURIComponent(slug)}`);
          }}
        />
      ) : null}
    </div>
  );
}
