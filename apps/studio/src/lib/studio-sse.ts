import { getActiveOidcSession } from "./oidc-session.ts";
import type { EventRecord } from "./types.ts";

export interface SseFrame {
  readonly event: string;
  readonly id?: string | undefined;
  readonly data: string;
}

export type StreamTransportMode = "connecting" | "sse" | "polling" | "paused";

/**
 * Pure Server-Sent Events parser for streaming `fetch()` bodies.
 * Handles `\r\n` and `\n`, skips `: comment` heartbeats, and returns any incomplete trailing frame
 * in `remainder` for the next chunk.
 */
export function parseSseBuffer(buffer: string): {
  readonly frames: readonly SseFrame[];
  readonly remainder: string;
} {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const remainder = blocks.pop() ?? "";
  const frames: SseFrame[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = "message";
    let id: string | undefined;
    const dataLines: string[] = [];

    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);

      if (field === "event") {
        event = value || "message";
      } else if (field === "id" && !value.includes("\0")) {
        id = value;
      } else if (field === "data") {
        dataLines.push(value);
      }
    }

    if (dataLines.length > 0 || event !== "message") {
      frames.push({
        event,
        ...(id !== undefined ? { id } : {}),
        data: dataLines.join("\n"),
      });
    }
  }

  return { frames, remainder };
}

/** Merges newly streamed live events onto the top of the current event list, deduplicating by row ID. */
export function prependStreamEvents(
  existing: readonly EventRecord[],
  incoming: readonly EventRecord[],
  maxItems = 200,
): readonly EventRecord[] {
  if (incoming.length === 0) return existing;
  const seen = new Set<string>();
  const next: EventRecord[] = [];
  for (const ev of incoming) {
    const key = String(ev.id);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(ev);
  }
  for (const ev of existing) {
    const key = String(ev.id);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(ev);
    if (next.length >= maxItems) break;
  }
  return next.slice(0, maxItems);
}

export interface StudioEventStreamOptions {
  readonly path: string;
  readonly workspaceId?: string | null | undefined;
  readonly initialCursor?: string | null | undefined;
  readonly onEvent: (event: EventRecord) => void;
  readonly onModeChange: (mode: StreamTransportMode) => void;
  readonly onUnauthorized?: (() => void) | undefined;
  readonly signal: AbortSignal;
}

/**
 * Opens an authenticated `fetch()` SSE stream against Studio's BFF using `Authorization: Bearer`
 * headers (never query-string tokens). Automatically reconnects when a server window rotates
 * (`event: end`) and falls back cleanly to `"polling"` mode with backoff when SSE is unavailable.
 */
export function subscribeStudioEventStream(options: StudioEventStreamOptions): void {
  const { path, workspaceId, onEvent, onModeChange, onUnauthorized, signal } = options;
  let lastCursor: string | null = options.initialCursor ?? null;
  let backoffMs = 3_000;

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        globalThis.clearTimeout(timer);
        resolve();
      };
      const timer = globalThis.setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });

  void (async () => {
    while (!signal.aborted) {
      const session = getActiveOidcSession();
      if (!session) {
        onUnauthorized?.();
        return;
      }

      const headers: Record<string, string> = {
        Accept: "text/event-stream",
        Authorization: `Bearer ${session.accessToken}`,
      };
      if (workspaceId) {
        headers["X-Workspace-Id"] = workspaceId;
      }
      if (lastCursor) {
        headers["Last-Event-ID"] = lastCursor;
      }

      let cleanRotate = false;
      try {
        const res = await fetch(path, {
          method: "GET",
          cache: "no-store",
          credentials: "same-origin",
          headers,
          signal,
        });

        if (signal.aborted) return;

        if (res.status === 401) {
          onUnauthorized?.();
          return;
        }

        const contentType = res.headers.get("content-type") ?? "";
        if (!res.ok || !res.body || !contentType.includes("text/event-stream")) {
          onModeChange("polling");
          await wait(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 24_000);
          continue;
        }

        backoffMs = 3_000;
        onModeChange("sse");

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        try {
          while (!signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            const parsed = parseSseBuffer(buffer);
            buffer = parsed.remainder;

            for (const frame of parsed.frames) {
              if (frame.id) {
                lastCursor = frame.id;
              }
              if (frame.event === "ready") {
                try {
                  const readyData = JSON.parse(frame.data) as { cursor?: unknown };
                  if (typeof readyData.cursor === "string" && readyData.cursor.length > 0) {
                    lastCursor = readyData.cursor;
                  }
                } catch {
                  // ignore malformed ready payload
                }
                onModeChange("sse");
              } else if (frame.event === "event") {
                try {
                  const ev = JSON.parse(frame.data) as EventRecord;
                  if (ev && typeof ev === "object" && "event_name" in ev) {
                    onEvent(ev);
                  }
                } catch {
                  // ignore malformed frame payload
                }
              } else if (frame.event === "end") {
                cleanRotate = true;
              }
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      } catch {
        if (signal.aborted) return;
      }

      if (signal.aborted) return;
      if (cleanRotate) {
        await wait(250);
      } else {
        onModeChange("polling");
        await wait(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 24_000);
      }
    }
  })();
}
