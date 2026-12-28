"use client";

import { useRef, useState } from "react";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, SelectField } from "@archwayai/ui/ui";
import { MAX_IMPORT_BYTES } from "../../lib/segment-import.ts";
import { compareInventory, platforms, reviewFiles, type Baseline, type FileReview, type Platform, type Snapshot } from "../../lib/workspace-snapshot.ts";

const help: Record<Platform, string> = {
  Segment: "Select every page of each Public API list together. Studio checks the cursor links. Workspace exports without cursors support review only.",
  Hightouch: "For one REST list, use offset-0.json, offset-100.json and so on. To compare several lists together, prefix every file with its list name, such as models-offset-0.json or syncs-offset-0.json. Use the actual request offsets and keep the same query and order for each list.",
  RudderStack: "Use a workspace configuration with sources and nested destinations. Studio checks source and destination definitions for changes. Check the export version with the workspace owner.",
};

function Findings({ result }: { result: Extract<Snapshot, { ok: true }> }) {
  const [limit, setLimit] = useState(25);
  const { rows, missing, pagination } = result;
  return (
    <div className="space-y-3 border-t border-ds-line pt-4 text-sm">
      <h3 role="status" className="font-semibold">Export reviewed locally</h3>
      {pagination === "partial" ? (
        <p role="alert" className="text-ds-danger">Incomplete export. Check all pages and totals before comparing these rows.</p>
      ) : (
        <p className="text-ds-muted">{pagination === "single"
          ? "No further pages indicated. Confirm the export covers your workspace."
          : "Page coverage is unknown. Check whether other pages exist."}</p>
      )}
      <p className="tabular-nums">
        {rows.length} resources · {rows.filter(row => row.intent === "Disabled").length} disabled · {rows.filter(row => row.status === "Unsupported").length} unsupported
      </p>
      <p className="text-xs text-ds-muted">
        Numbers follow page order within each type. Switches show the original setting. A disabled parent can still block a child. Unknown means the setting is missing or ambiguous.
      </p>
      <ol className="divide-y divide-ds-line">
        {rows.slice(0, limit).map(row => (
          <li key={row.kind + row.ordinal} className="space-y-1 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium tabular-nums">{row.kind} {row.ordinal}</span>
              {row.parent && <span className="text-xs text-ds-muted">in {row.parent}</span>}
              <Badge tone="neutral">{row.intent}</Badge>
              <Badge tone={row.status === "Unsupported" ? "warn" : "neutral"}>{row.status}</Badge>
            </div>
            <p className="text-xs text-ds-muted">{row.reason}</p>
          </li>
        ))}
      </ol>
      {rows.length > limit && <Button variant="secondary" onClick={() => setLimit(limit + 25)}>Show more resources</Button>}
      {missing.length > 0 && (
        <div>
          <h4 className="font-medium">Missing from this export</h4>
          <p className="mt-1 text-sm text-ds-muted">{missing.join(" · ")}</p>
        </div>
      )}
      <p className="text-xs text-ds-muted">Check account permissions and plan limits with the owner. An omitted section may be unavailable to the exporter. Reconnect credentials separately.</p>
    </div>
  );
}

function Comparison({ baseline, current, onSave }: {
  baseline: Baseline | null;
  current: Extract<FileReview, { ok: true }>["comparison"];
  onSave: (value: Baseline | null) => void;
}) {
  const diff = baseline && current.ready ? compareInventory(baseline, current) : null;
  return (
    <div className="space-y-2 rounded-ds-sm border border-ds-line p-3 text-sm">
      <h3 className="font-medium">Compare inventory</h3>
      <p className="text-ds-muted">
        Compare resources, binding IDs, Hightouch connector types, RudderStack definitions, switches and review status in this tab. Settings, triggers, credentials and code are excluded. Use exports from the same workspace.
      </p>
      {!current.ready && <p role="alert">{current.reason}</p>}
      {diff && !diff.ok && <p role="alert">{diff.error}</p>}
      {baseline === current && <p role="status">Baseline ready. Choose the next export above.</p>}
      {baseline !== current && diff?.ok && (
        <>
          <p role="status" className="font-medium">{diff.changes.length ? `Inventory changes (${diff.changes.length})` : "No inventory changes"}</p>
          {diff.changes.length > 0 && (
            <ol className="max-h-52 space-y-1 overflow-auto">
              {diff.changes.map((item, index) => <li key={index}>{item}</li>)}
            </ol>
          )}
        </>
      )}
      {baseline ? <Button variant="secondary" onClick={() => onSave(null)}>Clear baseline</Button> :
        current.ready && <Button variant="secondary" onClick={() => onSave(current)}>Use as baseline</Button>}
    </div>
  );
}

export function WorkspaceReview() {
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState<Platform>("Segment");
  const [baseline, setBaseline] = useState<Baseline | null>(null);
  const [result, setResult] = useState<FileReview | "reading" | null>(null);
  const [filesLabel, setFilesLabel] = useState("");
  const version = useRef(0);

  function clear() {
    version.current++;
    setFilesLabel("");
    setResult(null);
    setBaseline(null);
  }

  async function read(files: File[]) {
    const request = ++version.current;
    setFilesLabel(files.length === 1 ? files[0]!.name : `${files.length} files`);
    if (files.length > 100 || files.reduce((total, file) => total + file.size, 0) > MAX_IMPORT_BYTES) {
      setResult({ ok: false, error: "Choose up to 100 JSON files with a combined size of 256 KiB or less." });
      return;
    }
    setResult("reading");
    try {
      const pages = await Promise.all(files.map(async file => ({ name: file.name, text: await file.text() })));
      if (request !== version.current) return;
      const review = await reviewFiles(platform, pages);
      if (request === version.current) setResult(review);
    } catch {
      if (request === version.current) setResult({ ok: false, error: "Couldn’t read the file. Choose a JSON export." });
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Workspace inventory</CardTitle>
          <Badge tone="neutral">Read only</Badge>
        </div>
        <CardDescription>Check what carries over from Segment, Hightouch or RudderStack. Files stay in this browser. Nothing is saved or sent.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Button variant="secondary" aria-expanded={open} onClick={() => { clear(); setOpen(!open); }}>
          {open ? "Close review" : "Review workspace export"}
        </Button>
        {open && (
          <>
            <p className="text-sm text-ds-muted">{help[platform]} Remove credentials first. Select up to 100 JSON files, 256 KiB in total.</p>
            <div className="grid items-center gap-3 sm:grid-cols-[12rem_1fr]">
            <SelectField aria-label="Export platform" value={platform} options={platforms.map(value => ({ value, label: value }))} className="w-full"
              onValueChange={value => { clear(); setPlatform(value as Platform); }} />
            <input type="file" multiple aria-label="Workspace JSON" accept=".json,application/json" className="block w-full min-w-0 text-sm file:mr-3 file:cursor-pointer file:rounded-ds-sm file:border file:border-ds-line file:px-3 file:py-2"
              onChange={event => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = "";
                if (files.length) void read(files);
              }} />
            </div>
            {result && result !== "reading" && result.ok && <p className="wrap-anywhere text-sm">Reviewed locally · <bdi>{filesLabel}</bdi></p>}
            {result === "reading" ? <p role="status">Reading export…</p> : result && (
              result.ok ? (
                <>
                  <Findings result={result} />
                  <Comparison baseline={baseline} current={result.comparison} onSave={setBaseline} />
                </>
              ) : <p role="alert" className="text-sm text-ds-danger">{result.error}</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
