"use client";

import { useRef, useState } from "react";
import { Button, Checkbox, DialogFooter, Input } from "@archwayai/ui/ui";
import { cdpWrite } from "../../lib/cdp-write-client.ts";
import { eventLabel, formatCount } from "../../lib/format.ts";
import { advanceGroupEdit, ambiguousNames, eventRuleLabel, catalogLabels, MAX_GROUP_DAYS, reviewLiteral, sameGroupRule, type GroupEdit, type GroupStep } from "../../lib/group-review.ts";
import { ErrorAlert, Field, Modal, NativeSelect } from "./write-ui.tsx";

type Props = {
  original: GroupEdit;
  label: string;
  onClose: () => void;
  onReload: () => void;
  onSaved: () => void;
};

function describe(rule: GroupEdit["rule"], labels: ReadonlyMap<string, string>) {
  if (rule.kind === "event") return eventRuleLabel(rule);
  if (rule.kind === "property") return `${rule.property} is ${reviewLiteral(rule.value)}`;
  const list = labels.get(rule.listId);
  return list ? `On list ${list}` : "List unavailable on this page";
}

export function GroupEditDialog({ original, label, onClose, onReload, onSaved }: Props) {
  const { lists } = original;
  const ambiguous = ambiguousNames(lists);
  const [draftRule, setDraftRule] = useState(original.rule);
  const [selectedList, setSelectedList] = useState(original.savedListId ?? "");
  const rule: GroupEdit["rule"] = selectedList ? { kind: "list_ref", listId: selectedList, member: true } : draftRule;
  const [step, setStep] = useState<GroupStep>({ stage: "edit" });
  const [pending, setPending] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const busy = useRef(false);
  const labels = catalogLabels(lists, list => list.list_id);
  const current = describe(original.rule, labels);
  const proposed = describe(rule, labels);
  const unchanged = sameGroupRule(rule, original.rule);

  const needsConfirmation = step.stage === "review" && step.impact.rebuild_syncs > 0 && !acknowledged;
  async function advance() {
    if (busy.current || step.stage === "reload" || needsConfirmation) return;
    setAcknowledged(false);
    busy.current = true;
    setPending(true);
    const next = await advanceGroupEdit(step, { ...original, rule }, json =>
      cdpWrite(`/api/studio/audiences/${encodeURIComponent(original.id)}`, {
        method: "PATCH", workspaceId: original.workspaceId, json,
      }),
    );
    busy.current = false;
    setPending(false);
    if (next.stage === "saved") onSaved();
    else setStep(next);
  }

  return (
    <Modal open onClose={() => { if (!busy.current) onClose(); }}
      title={step.stage === "review" ? "Review group changes" : "Edit group rule"}
      description={`Current group · ${label} · ${current}`}>
      {(label.includes("␣") || current.includes("␣") || proposed.includes("␣")) && (
        <p className="text-sm">Each ␣ marks one space. Spaces affect exact matches.</p>
      )}
      {step.stage === "reload" ? (
        <>
          <ErrorAlert message={step.message} />
          <DialogFooter><Button onClick={onReload}>Reload groups</Button></DialogFooter>
        </>
      ) : step.stage === "review" ? (
        <>
          <section role="status" className="grid gap-3 text-sm">
            <p className="break-words">Proposed group · <strong>{label}</strong><br />{proposed}</p>
            <dl className="grid grid-cols-2 gap-3 rounded-ds-sm border border-ds-line p-3">
              {([["Current matches", "before_count"], ["Projected matches", "after_count"], ["New matches", "added"], ["No longer matching", "removed"]] as const).map(([label, key]) => (
                <div key={key}><dt className="text-ds-muted">{label}</dt><dd className="text-lg tabular-nums">{formatCount(step.impact[key])}</dd></div>
              ))}
            </dl>
            <p>Direct journeys · {formatCount(step.impact.entry_journeys)} on entry · {formatCount(step.impact.exit_journeys)} on exit<br />Linked active syncs · {formatCount(step.impact.active_syncs)}</p>
            <p>Journeys linked through other groups can also run. They aren’t counted here.</p>
            {original.rule.kind !== "list_ref" && rule.kind === "list_ref" && (
              <p>After saving, this editor can only switch lists. It cannot restore the current rule.</p>
            )}
            <p>Syncs can act on membership changes. CSV exports can still include people who no longer match.</p>
            {step.impact.rebuild_syncs > 0 && (
              <div className="grid gap-2 rounded-ds-sm border border-ds-line p-3">
                <strong>Active syncs across this workspace · {formatCount(step.impact.rebuild_syncs)}</strong>
                <p id="rebuild-risk">Until groups finish rebuilding, any of these syncs can remove people from destinations, even for groups you didn’t change.</p>
                <div className="flex items-start gap-2">
                  <Checkbox id="allow-removals" aria-describedby="rebuild-risk" checked={acknowledged} disabled={pending}
                    onCheckedChange={value => setAcknowledged(value === true)} />
                  <label htmlFor="allow-removals">I accept the risk of these removals</label>
                </div>
              </div>
            )}
          </section>
          <DialogFooter>
            <Button variant="secondary" disabled={pending} onClick={() => setStep({ stage: "edit" })}>Back to edit</Button>
            <Button variant="primary" disabled={pending || needsConfirmation} onClick={() => void advance()}>{pending ? "Saving…" : "Save group"}</Button>
          </DialogFooter>
        </>
      ) : (
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); if (!unchanged) void advance(); }}>
          <ErrorAlert message={step.message ?? null} />
          <fieldset className="space-y-4" disabled={pending}>
            {lists.length > 0 && <Field htmlFor="edit-group-rule" label="Who qualifies">
              <NativeSelect id="edit-group-rule" value={selectedList}
                onChange={event => setSelectedList(event.target.value)}>
                {original.rule.kind !== "list_ref" && <option value="">Current rule</option>}
                {lists.map(list => (
                  <option key={list.list_id} value={list.list_id} disabled={ambiguous.has(list.name)}>
                    On list {labels.get(list.list_id)}{ambiguous.has(list.name) ? " (rename to distinguish)" : ""}
                  </option>
                ))}
              </NativeSelect>
            </Field>}
            {rule.kind === "event" && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={`Minimum ${eventLabel(rule.eventName)} count`} htmlFor="edit-group-min">
                  <Input id="edit-group-min" type="number" required min={0} max={1000000}
                    value={Number.isFinite(rule.quantifier.value) ? rule.quantifier.value : ""}
                    onChange={event => setDraftRule({ ...rule, quantifier: { op: ">=", value: event.target.valueAsNumber } })} />
                </Field>
                <Field label={`Days to include (1–${MAX_GROUP_DAYS})`} htmlFor="edit-group-days">
                  <Input id="edit-group-days" type="number" required min={1} max={MAX_GROUP_DAYS}
                    value={Number.isFinite(rule.window.days) ? rule.window.days : ""}
                    onChange={event => setDraftRule({ ...rule, window: { kind: "last_days", days: event.target.valueAsNumber } })} />
                </Field>
              </div>
            )}
            {rule.kind === "property" && <Field label={`${eventLabel(rule.property)} equals`} htmlFor="edit-group-match">
              <Input id="edit-group-match" value={rule.value} onChange={event => setDraftRule({ ...rule, value: event.target.value })} />
            </Field>}
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={pending || unchanged}>{pending ? "Reviewing…" : "Review changes"}</Button>
          </DialogFooter>
        </form>
      )}
    </Modal>
  );
}
