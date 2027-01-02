import type { AudienceRecord, AudiencesResponse } from "./types.ts";

type Section = "audiences" | "lists";
type FetchJson = <T>(path: string, signal?: AbortSignal) => Promise<T>;
type PageState = "idle" | "loading" | "failed";
interface Catalog {
  data: AudiencesResponse | null;
  // These rows are only for reading in Lists, never for rules or exports.
  retainedLists?: AudiencesResponse["lists"] | undefined;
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
  // A pending or failed page can still reveal a conflict on retry. Every
  // refresh must cover it, even if the operator closed the picker.
  let requestedGroupPages = 1;

  function update(changes: Partial<Catalog>) {
    state = { ...state, ...changes };
    publish(state);
  }

  async function reload() {
    const depth = requestedGroupPages;
    controller.abort();
    controller = new AbortController();
    const { signal } = controller;
    update({ loading: true, error: null, audiences: "idle", lists: "idle" });
    try {
      let data = await fetchJson<AudiencesResponse>("/api/studio/audiences", signal);
      if (signal.aborted) return;

      // Start from fresh cursors. Publish one snapshot so a partial refresh
      // cannot mix old labels with new eligibility or discard later pages.
      let cursor = data.audiences_next_cursor;
      const seen = new Set<string>();
      const rows: AudienceRecord[] = [];
      while (cursor && seen.size + 1 < depth) {
        seen.add(cursor);
        const query = new URLSearchParams({ audiences_cursor: cursor });
        const page = await fetchJson<Partial<AudiencesResponse>>(`/api/studio/audiences?${query}`, signal);
        if (signal.aborted) return;
        cursor = page.audiences_next_cursor;
        if (!Array.isArray(page.audiences) || (cursor && seen.has(cursor))) {
          throw new Error("Could not refresh groups.");
        }
        rows.push(...page.audiences);
      }
      if (seen.size) data = { ...data,
        audiences: append(data.audiences, rows, group => group.audience_id, keepRestriction),
        audiences_next_cursor: cursor,
      };
      requestedGroupPages = seen.size + 1;
      const previous = state.retainedLists ?? state.data?.lists;
      const retainedLists = data.listsUnavailable && previous?.length ? previous : undefined;
      update({ data, retainedLists, loading: false });
    } catch (cause) {
      if (!signal.aborted) update({ loading: false, error: cause instanceof Error ? cause.message : "Could not load groups." });
    }
  }

  async function more(section: Section) {
    const { signal } = controller;
    const cursor = state.data?.[`${section}_next_cursor`];
    if (section === "lists" && state.data?.listsUnavailable) return;
    if (!cursor || signal.aborted || state.loading || state.error || state[section] === "loading") return;
    if (section === "audiences" && state.audiences === "idle") requestedGroupPages++;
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
