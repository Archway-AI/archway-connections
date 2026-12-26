"use client";

import { useRef, useState } from "react";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, SelectField } from "@archwayai/ui/ui";
import { MAX_IMPORT_BYTES } from "../../lib/segment-import.ts";
import { platforms, reviewSnapshot, type Platform, type Snapshot } from "../../lib/workspace-snapshot.ts";

const help: Record<Platform, string> = {
  Segment: "Use a Public API list response or a sources and destinations export. Reference schema 74.2.0.",
  Hightouch: "Use a list of syncs, models, sources or destinations from the REST API. Reference schema 1.0.0.",
  RudderStack: "Use a workspace configuration with sources and nested destinations. Check its version with the workspace owner.",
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
        Numbers follow the file order within each type. Switches show the original setting. A disabled parent can still block a child. Unknown means the setting is missing or ambiguous.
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

export function WorkspaceReview() {
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState<Platform>("Segment");
  const [result, setResult] = useState<Snapshot | "reading" | null>(null);
  const version = useRef(0);

  function clear() {
    version.current++;
    setResult(null);
  }

  async function read(file: File) {
    const request = ++version.current;
    if (file.size > MAX_IMPORT_BYTES) {
      setResult({ ok: false, error: "Use a JSON file of 256 KiB or less." });
      return;
    }
    setResult("reading");
    try {
      const text = await file.text();
      if (request === version.current) setResult(reviewSnapshot(platform, text));
    } catch {
      if (request === version.current) setResult({ ok: false, error: "Couldn’t read the file. Choose a JSON export." });
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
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
            <SelectField aria-label="Export platform" value={platform} options={platforms.map(value => ({ value, label: value }))} className="w-full"
              onValueChange={value => { clear(); setPlatform(value as Platform); }} />
            <p className="text-sm text-ds-muted">{help[platform]} Remove credentials first. Use a JSON file up to 256 KiB.</p>
            <input type="file" aria-label="Workspace JSON" accept=".json,application/json" className="block w-full min-w-0 text-sm file:mr-3 file:cursor-pointer file:rounded-ds-sm file:border file:border-ds-line file:px-3 file:py-2"
              onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void read(file);
              }} />
            {result === "reading" ? <p role="status">Reading export…</p> : result && (
              result.ok ? <Findings result={result} /> : <p role="alert" className="text-sm text-ds-danger">{result.error}</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
