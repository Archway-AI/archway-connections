"use client";

import { useCallback, useEffect, useState } from "react";
import { Boxes, Pencil, Plus, RefreshCw } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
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
import { ObjectRecordsPanel } from "./ObjectRecordsPanel.tsx";
import { ObjectTypeDialog } from "./ObjectTypeDialog.tsx";

export default function ObjectsPage() {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [types, setTypes] = useState<readonly ObjectTypeRecord[]>([]);
  const [lockedSlugs, setLockedSlugs] = useState<ReadonlySet<string>>(new Set());
  const [cdpDisabled, setCdpDisabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ readonly kind: "create" } | { readonly kind: "edit"; readonly type: ObjectTypeRecord } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<ObjectTypesResponse>("/api/studio/objects");
      setCdpDisabled(res.cdpDisabled);
      setTypes(res.types);
      setSelectedSlug((prev) => prev ?? res.types[0]?.slug ?? null);
      const probes = await Promise.all(
        res.types.map(async (t) => {
          try {
            const probe = await fetchJson<ObjectRecordsResponse>(
              `/api/studio/objects/${encodeURIComponent(t.slug)}/records?limit=1`,
            );
            return probe.records.length > 0 ? t.slug : null;
          } catch {
            return null;
          }
        }),
      );
      setLockedSlugs(new Set(probes.filter((s): s is string => s !== null)));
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
        eyebrow="Composable CDP"
        icon={<Boxes className="size-5 text-ds-muted" aria-hidden="true" />}
        title="Custom objects require Composable CDP"
        description="CDP is currently disabled on this Connections backend. Enable CDP to define custom object types and records."
      />
    );
  }

  const selected = types.find((t) => t.slug === selectedSlug) ?? null;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} />
        <div className="ml-auto flex gap-2">
          <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load()} className="gap-1.5">
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>Refresh</span>
          </Button>
          <WriteButton canWrite={access.canWrite} variant="primary" size="sm" className="gap-1.5" onClick={() => setDialog({ kind: "create" })}>
            <Plus className="size-3.5" aria-hidden="true" />
            <span>New object type</span>
          </WriteButton>
        </div>
      </div>
      <ErrorAlert message={error ?? access.error} />

      <Card>
        <CardHeader>
          <CardTitle>Object types</CardTitle>
          <CardDescription>
            Typed schemas for custom records linked to profiles. A type is locked once it has records.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!loading && types.length === 0 ? (
            <EmptyState title="No object types yet" description="Create a type to start storing custom records." />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[34rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line text-ds-muted">
                    <th className="py-2 pr-3 font-medium">Type</th>
                    <th className="py-2 pr-3 text-right font-medium">Fields</th>
                    <th className="py-2 pr-3 font-medium">Schema</th>
                    <th className="py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft">
                  {types.map((t) => {
                    const locked = lockedSlugs.has(t.slug);
                    const isSelected = t.slug === selectedSlug;
                    return (
                      <tr key={t.object_type_id} className={isSelected ? "bg-ds-accent-soft" : ""}>
                        <td className="py-2.5 pr-3">
                          <button
                            type="button"
                            className="text-left font-medium text-ds-foreground hover:underline"
                            aria-pressed={isSelected}
                            onClick={() => setSelectedSlug(t.slug)}
                          >
                            {t.name}
                          </button>
                          <div className="aui-mono text-[0.6875rem] text-ds-muted">{t.slug}</div>
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(Object.keys(t.fields).length)}
                        </td>
                        <td className="py-2.5 pr-3">
                          <Badge tone={locked ? "warn" : "neutral"}>{locked ? "Schema locked" : "Typed schema"}</Badge>
                        </td>
                        <td className="py-2.5 text-right">
                          <WriteButton
                            canWrite={access.canWrite}
                            variant="ghost"
                            size="sm"
                            aria-label={`Edit ${t.name}`}
                            onClick={() => setDialog({ kind: "edit", type: t })}
                          >
                            <Pencil className="size-3.5" aria-hidden="true" />
                          </WriteButton>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {selected ? (
        <ObjectRecordsPanel
          key={selected.slug}
          type={selected}
          canWrite={access.canWrite}
          accessLoading={access.loading}
          onRecordsChanged={() => void load()}
        />
      ) : null}

      {dialog ? (
        <ObjectTypeDialog
          existing={dialog.kind === "edit" ? dialog.type : undefined}
          takenSlugs={types.map((t) => t.slug)}
          locked={dialog.kind === "edit" && lockedSlugs.has(dialog.type.slug)}
          workspaceId={activeWorkspaceId}
          onClose={() => setDialog(null)}
          onSaved={(slug) => {
            setDialog(null);
            setSelectedSlug(slug);
            void load();
          }}
        />
      ) : null}
    </div>
  );
}
