import type { AudienceRecord, AudiencesResponse } from "./types.ts";

type Section = "audiences" | "lists";
type FetchJson = <T>(path: string, signal?: AbortSignal) => Promise<T>;
type PageState = "idle" | "loading" | "failed";
interface Catalog {
  data: AudiencesResponse | null;
  loading: boolean;
  error: string | null;
  audiences: PageState;
  lists: PageState;
}

export const initialCatalog: Catalog = { data: null, loading: true, error: null, audiences: "idle", lists: "idle" };

function append<T>(rows: readonly T[], page: readonly T[], id: (row: T) => string,
  reconcile: (earlier: T, later: T) => T = earlier => earlier): T[] {
  const merged = new Map(rows.map(row => [id(row), row]));
  for (const row of page) {
    const key = id(row);
    const previous = merged.get(key);
    merged.set(key, previous ? reconcile(previous, row) : row);
  }
  return [...merged.values()];
}

function keepRestriction(earlier: AudienceRecord, later: AudienceRecord) {
  return later.name_conflict_off_page ? { ...earlier, name_conflict_off_page: true } : earlier;
}

// A refresh replaces both cursors. Within one generation, each tab can advance independently.
export function createAudienceCatalog(fetchJson: FetchJson, publish: (catalog: Catalog) => void) {
  let state = initialCatalog;
  let controller = new AbortController();

  function update(changes: Partial<Catalog>) {
    state = { ...state, ...changes };
    publish(state);
  }

  async function reload() {
    controller.abort();
    controller = new AbortController();
    const { signal } = controller;
    update({ loading: true, error: null, audiences: "idle", lists: "idle" });
    try {
      const data = await fetchJson<AudiencesResponse>("/api/studio/audiences", signal);
      if (!signal.aborted) update({ data, loading: false });
    } catch (cause) {
      if (!signal.aborted) update({ loading: false, error: cause instanceof Error ? cause.message : "Could not load groups." });
    }
  }

  async function more(section: Section) {
    const { signal } = controller;
    const cursor = state.data?.[`${section}_next_cursor`];
    if (!cursor || signal.aborted || state.loading || state[section] === "loading") return;
    update({ [section]: "loading" });
    try {
      const query = new URLSearchParams({ [`${section}_cursor`]: cursor });
      const page = await fetchJson<Partial<AudiencesResponse>>(`/api/studio/audiences?${query}`, signal);
      const data = state.data;
      if (signal.aborted || !data) return;
      if (page[`${section}_next_cursor`] === cursor) throw new Error("Cursor did not advance.");
      if (section === "audiences" && Array.isArray(page.audiences)) {
        update({ audiences: "idle", data: { ...data,
          audiences: append(data.audiences, page.audiences, group => group.audience_id, keepRestriction),
          audiences_next_cursor: page.audiences_next_cursor,
        } });
      } else if (section === "lists" && Array.isArray(page.lists)) {
        update({ lists: "idle", data: { ...data,
          lists: append(data.lists, page.lists, list => list.list_id),
          lists_next_cursor: page.lists_next_cursor,
        } });
      } else {
        update({ [section]: "failed" });
      }
    } catch {
      if (!signal.aborted) update({ [section]: "failed" });
    }
  }

  return { reload, more, cancel: () => controller.abort() };
}
