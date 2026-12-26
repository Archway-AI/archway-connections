import { useCallback, useEffect, useRef, useState } from "react";
import { useStudio } from "../components/StudioProvider.tsx";
import { prependStreamEvents, subscribeStudioEventStream, type StreamTransportMode } from "./studio-sse.ts";
import type { DeliveryLogResponse, EventRecord } from "./types.ts";

type Snapshot = { events: readonly EventRecord[]; cursor: string };

export function useEventFeed({ sourceId, eventName, limit, live }: {
  sourceId: string;
  eventName?: string;
  limit: number;
  live: boolean;
}) {
  const { activeWorkspaceId, fetchJson, refreshOverview } = useStudio();
  const [events, setEvents] = useState<readonly EventRecord[]>([]);
  const [selected, select] = useState<string | null>(null);
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [streamMode, setStreamMode] = useState<StreamTransportMode>("connecting");
  const [interrupted, setInterrupted] = useState(false);
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState<string | null>(null);
  const cursor = useRef("");
  const params = new URLSearchParams();
  if (sourceId) params.set("source_id", sourceId);
  if (eventName) params.set("event_name", eventName);
  const filter = params.toString();
  const snapshot = `/api/studio/events?with_cursor=1&limit=${limit}&${filter}`;
  const scope = JSON.stringify([activeWorkspaceId, snapshot, revision]);
  const loading = ready !== scope;

  useEffect(() => {
    const controller = new AbortController();
    setReady(null);
    setError(null);
    setInterrupted(false);
    setStreamMode("connecting");
    setLastLoadedAt(null);
    setEvents([]);
    cursor.current = "";
    void fetchJson<Snapshot>(snapshot, controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      if (!data.cursor || !Array.isArray(data.events)) throw new Error("Event snapshot is missing a resume point.");
      cursor.current = data.cursor;
      setEvents(data.events);
      select((prev) => data.events.some((ev) => String(ev.id) === prev) ? prev
        : data.events[0] ? String(data.events[0].id) : null);
      setLastLoadedAt(new Date().toISOString());
      setReady(scope);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Failed to load events.");
    });
    return () => controller.abort();
  }, [scope, snapshot, fetchJson]);

  useEffect(() => {
    if (!live || !loading || !error) return;
    const retry = window.setTimeout(() => setRevision((n) => n + 1), 5000);
    return () => window.clearTimeout(retry);
  }, [live, loading, error]);

  useEffect(() => {
    if (!live || loading || !cursor.current) return;
    const controller = new AbortController();
    setStreamMode("connecting");
    subscribeStudioEventStream({
      path: `/api/studio/events/stream?poll_ms=1000&${filter}`,
      workspaceId: activeWorkspaceId,
      initialCursor: cursor.current,
      signal: controller.signal,
      onModeChange: (mode) => {
        if (mode === "polling") setInterrupted(true);
        setStreamMode(mode);
      },
      onUnauthorized: () => void refreshOverview(),
      onEvent: (ev) => {
        const position = `${ev.received_at}|${ev.id}`;
        if (position > cursor.current) cursor.current = position;
        setEvents((prev) => prependStreamEvents(prev, [ev], limit));
        select((prev) => prev ?? String(ev.id));
        setLastLoadedAt(new Date().toISOString());
        setError(null);
      },
    });
    return () => controller.abort();
  }, [live, loading, filter, activeWorkspaceId, limit, refreshOverview]);

  useEffect(() => {
    if (!live || loading || streamMode !== "polling") return;
    const controller = new AbortController();
    let timer: number | undefined;
    const poll = async () => {
      try {
        const data = await fetchJson<Snapshot>(snapshot, controller.signal);
        if (controller.signal.aborted) return;
        setEvents(data.events);
        setLastLoadedAt(new Date().toISOString());
        setError(null);
      } catch {
        if (!controller.signal.aborted) setError("Could not refresh the event list. Retrying…");
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, 5000);
    };
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [live, loading, streamMode, snapshot, fetchJson]);

  const fetchEventLog = useCallback(async (rowId: string) => {
    const log = await fetchJson<DeliveryLogResponse>(
      `/api/studio/log?event_row_id=${encodeURIComponent(rowId)}&limit=31`,
    );
    const deliveries = log.deliveries;
    if (deliveries) {
      setEvents((rows) => rows.map((ev) => String(ev.id) === rowId ? { ...ev, deliveries } : ev));
    }
    return log.entries;
  }, [fetchJson]);

  const notice = interrupted
    ? `Stream interrupted. Some events may be missing. Refresh to check the latest ${limit}.`
    : events.length === limit ? `Showing the latest ${limit} events. Older events are outside this view.` : null;
  return { events: loading ? [] : events, selected, select, fetchEventLog, loading: loading && !error, error, lastLoadedAt,
    streamMode: live ? streamMode : "paused", notice, refresh: () => setRevision((n) => n + 1) };
}
