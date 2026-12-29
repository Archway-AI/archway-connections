"use client";

import { eventLabel } from "../../lib/format.ts";
import { useState } from "react";
import Link from "next/link";
import { DialogFooter, Button, Input } from "@archwayai/ui/ui";
import {
  metricSegmentIr,
  type MetricEntry,
  type MetricSegmentBody,
  type MetricSegmentResponse,
} from "../../lib/cdp-types.ts";
import { cdpWrite, newIdempotencyKey } from "../../lib/cdp-write-client.ts";
import { ErrorAlert, Field, Modal, NativeSelect, useAction } from "../audiences/write-ui.tsx";

const AGGREGATES = ["sum", "avg", "min", "max"] as const;
type Aggregate = (typeof AGGREGATES)[number];

function aggregateFrom(value: string): Aggregate | null {
  return AGGREGATES.find((a) => a === value) ?? null;
}

export function BuildSegmentDialog({
  metric,
  workspaceId,
  onClose,
}: {
  readonly metric: MetricEntry;
  readonly workspaceId: string | null;
  readonly onClose: () => void;
}) {
  const action = useAction();
  const numericKeys = metric.properties.filter((p) => p.types.includes("number")).map((p) => p.key);
  const [name, setName] = useState(`${metric.event_name} fans`);
  const [minCount, setMinCount] = useState("1");
  const [days, setDays] = useState("30");
  const [aggregate, setAggregate] = useState<Aggregate | null>(null);
  const [field, setField] = useState(numericKeys[0] ?? "");
  const [problems, setProblems] = useState<readonly string[]>([]);
  const [created, setCreated] = useState<MetricSegmentResponse | null>(null);

  const submit = async () => {
    setProblems([]);
    const found: string[] = [];
    const count = Number(minCount);
    const windowDays = Number(days);
    if (name.trim().length < 1 || name.trim().length > 128) found.push("Name is 1 to 128 characters.");
    if (!Number.isFinite(count) || count < 0) found.push("Minimum must be zero or more.");
    if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 365) found.push("Days is a whole number from 1 to 365.");
    if (!workspaceId) found.push("Choose a workspace first.");
    if (aggregate && !field) found.push("Choose a numeric property for the aggregate.");
    if (found.length > 0 || !workspaceId) {
      setProblems(found);
      return;
    }
    const built = metricSegmentIr({
      workspaceId,
      eventName: metric.event_name,
      minCount: count,
      days: windowDays,
      ...(aggregate ? { aggregate, aggregateField: field } : {}),
    });
    if (!built.ok) {
      setProblems(built.issues.map((i) => i.message));
      return;
    }
    const body: MetricSegmentBody = { name: name.trim(), ir: built.ir };
    const key = newIdempotencyKey("metric-segment");
    const res = await action.run(() =>
      cdpWrite<MetricSegmentResponse>("/api/studio/metrics/segment", {
        method: "POST",
        workspaceId,
        json: body,
        idempotencyKey: key,
      }),
    );
    if (res) setCreated(res);
  };

  return (
    <Modal
      width="max-w-[560px]"
      open
      onClose={onClose}
      title={`Build a group from ${eventLabel(metric.event_name)}`}
      description="People who did this enough times in the last days are in the group."
    >
      {created ? (
        <div className="space-y-3">
          <p role="status" className="rounded-ds-sm border border-ds-ok/40 bg-ds-ok-soft px-3 py-2 text-xs text-ds-foreground">
            Saved group &quot;{created.name}&quot; ({created.portability_tier}).
          </p>
          <DialogFooter>
            <Button variant="secondary" size="sm" onClick={onClose}>
              Close
            </Button>
            <Link
              href="/audiences"
              className="inline-flex h-8 items-center rounded-ds-sm bg-ds-accent px-3 text-xs font-medium text-ds-on-accent"
            >
              View groups
            </Link>
          </DialogFooter>
        </div>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="Group name" htmlFor="seg-name">
            <Input id="seg-name" value={name} maxLength={128} onChange={(e) => setName(e.target.value)} />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label={aggregate ? `Minimum ${aggregate} of ${field || "property"}` : "At least"}
              htmlFor="seg-min" hint="Zero or more"
            >
              <Input id="seg-min" inputMode="decimal" value={minCount} onChange={(e) => setMinCount(e.target.value)} />
            </Field>
            <Field label="In the last (days)" htmlFor="seg-days" hint="1 to 365 days">
              <Input id="seg-days" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Count or total" htmlFor="seg-aggregate">
              <NativeSelect
                id="seg-aggregate"
                value={aggregate ?? ""}
                onChange={(e) => setAggregate(aggregateFrom(e.target.value))}
              >
                <option value="">Count events</option>
                {AGGREGATES.map((a) => (
                  <option key={a} value={a} disabled={numericKeys.length === 0}>
                    {a} of a property
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field
              label="Numeric property"
              htmlFor="seg-field"
            >
              <NativeSelect
                id="seg-field"
                value={aggregate ? field : ""}
                disabled={aggregate === null}
                onChange={(e) => setField(e.target.value)}
              >
                <option value="" disabled>Used for a numeric measure</option>
                {numericKeys.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </div>
          {problems.length > 0 ? (
            <ul role="alert" className="list-disc space-y-0.5 pl-5 text-xs text-ds-danger">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          ) : null}
          <ErrorAlert code={action.code} message={action.error} />
          <DialogFooter>
            <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={action.pending}>
              {action.pending ? "Saving…" : "Save group"}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Modal>
  );
}
