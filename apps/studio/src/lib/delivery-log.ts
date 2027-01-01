import type { DeliveryLogEntry, DeliveryLogResponse } from "./types.ts";

export interface DeliveryLog<E> {
  key: string;
  entries: readonly DeliveryLogEntry[];
  loading: boolean;
  error?: E;
}

// Input changes before its debounce fires, and selection changes before the next effect.
export function currentLog<E>(result: DeliveryLog<E> | null, key: string, typed = "", applied = "") {
  return typed.trim() === applied.trim() && result?.key === key ? result : null;
}

export async function readDeliveryLog<E>(
  key: string,
  sequence: { current: number },
  read: () => Promise<Pick<DeliveryLogResponse, "entries">>,
  set: (update: (previous: DeliveryLog<E> | null) => DeliveryLog<E> | null) => void,
  describe: (err: unknown) => E,
) {
  const request = ++sequence.current;
  set(previous => ({ key, entries: currentLog(previous, key)?.entries ?? [], loading: true }));
  try {
    const data = await read();
    if (sequence.current !== request) return;
    if (!Array.isArray(data?.entries)) throw new Error("The delivery log response was incomplete. Try again.");
    set(() => ({ key, entries: data.entries, loading: false }));
  } catch (err) {
    if (sequence.current !== request) return;
    const error = describe(err);
    set(previous => previous?.key === key ? { ...previous, loading: false, error } : previous);
  }
}
