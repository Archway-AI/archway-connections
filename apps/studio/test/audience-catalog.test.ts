import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAudienceCatalog, initialCatalog } from "../src/lib/audience-catalog.ts";
import { canLoadListName, catalogLabels, editableGroup, groupActionId, groupDescription, syncGroupChoices } from "../src/lib/group-review.ts";
import type { AudienceRecord, AudiencesResponse, StaticListRecord } from "../src/lib/types.ts";

const workspaceId = "studio-a";
function group(n: number): AudienceRecord {
  return {
    audience_id: `group-${n}`, name: `Group ${n}`, revision: "a".repeat(64), graph_usable: true,
    holdout_pct: 0, holdout_salt: null, created_at: "", updated_at: "", portability_tier: "shopify_core",
    ir_json: { version: "audience-ir/1", workspaceId, parentModel: "customers",
      root: { kind: "group", op: "and", children: [{ kind: "list_ref", listId: "list-201", member: true }] } },
  };
}
function list(n: number): StaticListRecord {
  return { list_id: `list-${n}`, name: `List ${n}`, description: null, created_at: "", updated_at: "" };
}
const first: AudiencesResponse = {
  audiences: Array.from({ length: 200 }, (_, i) => group(i + 1)),
  lists: Array.from({ length: 200 }, (_, i) => list(i + 1)),
  audiences_next_cursor: "group/+=", lists_next_cursor: "list/+=", journeys: [], cohort_outbox: null,
};

// Resolve requests by hand, even after cancellation, to exercise late completions.
function fixture() {
  let state = initialCatalog;
  const requests: Array<PromiseWithResolvers<unknown> & { url: string; signal?: AbortSignal }> = [];
  const catalog = createAudienceCatalog(<T>(url: string, signal?: AbortSignal) => {
    const pending = Promise.withResolvers<unknown>();
    requests.push({ ...pending, url, signal });
    return pending.promise as Promise<T>;
  }, next => { state = next; });
  return { ...catalog, requests, get state() { return state; } };
}

async function opened() {
  const view = fixture();
  const load = view.reload();
  view.requests[0]!.resolve(first);
  await load;
  assert.deepEqual(view.requests.map(r => r.url), ["/api/studio/audiences"]);
  return view;
}

describe("Studio group and list paging", () => {
  it("explains why lookalike groups and rules awaiting rebuild cannot sync", async () => {
    const view = await opened();
    const page = view.more("audiences");
    view.requests[1]!.resolve({ audiences: [
      { ...group(201), name: "Group  1" },
      { ...group(202), name_conflict_off_page: true },
      group(203),
      { ...group(204), graph_usable: false },
    ] });
    await page;
    const choices = syncGroupChoices(view.state.data!.audiences);
    assert.equal(choices.names.get("group-201"), "Group␣␣1");
    assert.equal(choices.names.get("group-203"), "Group 203");
    assert.deepEqual(choices.blocked, new Map([
      ["group-1", "similar name"], ["group-201", "similar name"],
      ["group-202", "similar name"], ["group-204", "needs rebuild"],
    ]));
  });

  it("offers more list names from a group through failure and duplicate pages until the exact ID arrives", async () => {
    const view = await opened();
    const row = group(1);
    const canLoad = () => {
      const { lists, lists_next_cursor } = view.state.data!;
      return canLoadListName(row, catalogLabels(lists, item => item.list_id), !!lists_next_cursor);
    };
    assert.equal(canLoad(), true);
    const failed = view.more("lists");
    view.requests[1]!.reject(new Error("Unavailable"));
    await failed;
    assert.equal(view.state.lists, "failed");
    assert.equal(canLoad(), true);
    const retry = view.more("lists");
    assert.equal(view.requests[2]!.url, view.requests[1]!.url);
    view.requests[2]!.resolve({ lists: [list(200), { ...list(202), name: "List 201" }], lists_next_cursor: "third" });
    await retry;
    assert.equal(canLoad(), true);
    assert.equal(editableGroup(row, workspaceId, view.state.data!.lists), null);
    const next = view.more("lists");
    view.requests[3]!.resolve({ lists: [{ ...list(201), name: "West Coast" }], lists_next_cursor: "fourth" });
    await next;
    assert.equal(canLoad(), false);
    assert.equal(groupDescription(row, view.state.data!.lists), "On list West Coast");
    assert.equal(editableGroup(row, workspaceId, view.state.data!.lists)?.savedListId, "list-201");
  });

  it("never offers another page when the list is missing from the full catalog", () => {
    assert.equal(canLoadListName(group(1), new Map(), false), false);
    assert.equal(editableGroup(group(1), workspaceId, []), null);
    assert.equal(groupDescription(group(1), []), "List unavailable on this page");
  });

  it("loads independent pages on demand, deduplicates IDs and offers list 201 to the editor", async () => {
    const view = await opened();
    const edit = () => editableGroup(group(1), workspaceId, view.state.data!.lists);
    assert.equal(edit(), null);
    const groups = view.more("audiences");
    const lists = view.more("lists");
    await view.more("lists");
    assert.equal(view.state.lists, "loading");
    assert.deepEqual(view.requests.slice(1).map(r => r.url), [
      "/api/studio/audiences?audiences_cursor=group%2F%2B%3D",
      "/api/studio/audiences?lists_cursor=list%2F%2B%3D",
    ]);
    view.requests[2]!.resolve({ lists: [list(200), list(201), list(201)] });
    await lists;
    assert.equal(edit()?.lists.length, 201);
    assert.equal(edit()?.savedListId, "list-201");
    assert.equal(groupDescription(group(1), view.state.data!.lists), "On list List 201");
    assert.equal(view.state.audiences, "loading");
    view.requests[1]!.resolve({ audiences: [group(200), group(201), group(201)] });
    await groups;
    const data = view.state.data!;
    assert.equal(data.audiences.length, 201);
    assert.equal(data.audiences.at(-1)?.audience_id, "group-201");
    assert.equal(data.lists.length, 201);
    assert.equal(data.journeys, first.journeys);
    await view.more("lists");
    await view.more("audiences");
    assert.equal(view.requests.length, 3);
  });

  it("keeps rows, cursor and other tab on failure and refuses to unlock conflicting groups", async () => {
    const view = await opened();
    const failed = view.more("audiences");
    view.requests[1]!.reject(new Error("Unavailable"));
    await failed;
    assert.equal(view.state.data, first);
    assert.equal(view.state.audiences, "failed");
    assert.equal(view.state.lists, "idle");
    const retry = view.more("audiences");
    assert.equal(view.requests[2]!.url, view.requests[1]!.url);
    view.requests[2]!.resolve({ audiences: [{ ...group(1), name_conflict_off_page: true }], audiences_next_cursor: "second" });
    await retry;
    assert.equal(view.state.audiences, "idle");
    const next = view.more("audiences");
    assert.equal(view.requests[3]!.url, "/api/studio/audiences?audiences_cursor=second");
    view.requests[3]!.resolve({ audiences: [group(1), group(201)] });
    await next;
    const blocked = view.state.data!.audiences[0]!;
    assert.equal(groupActionId(blocked), null);
    assert.equal(editableGroup(blocked, workspaceId, [list(201)]), null);
  });

  it("keeps the last valid list cursor when a page stalls or returns the wrong collection", async () => {
    const view = await opened();
    for (const page of [{ lists: [list(201)], lists_next_cursor: first.lists_next_cursor }, { audiences: [] }]) {
      const request = view.more("lists");
      view.requests.at(-1)!.resolve(page);
      await request;
      assert.equal(view.state.lists, "failed");
      assert.equal(view.state.data, first);
    }
    const retry = view.more("lists");
    view.requests.at(-1)!.resolve({ lists: [list(201)] });
    await retry;
    assert.equal(view.state.lists, "idle");
    assert.equal(view.state.data!.lists.length, 201);
    assert.equal(new Set(view.requests.slice(1).map(r => r.url)).size, 1);
  });

  it("ignores old pages and reloads, including stale failures after a workspace switch", async () => {
    const view = await opened();
    const old = view.more("lists");
    const earlier = view.reload();
    const latest = view.reload();
    assert.ok(view.requests[1]!.signal?.aborted);
    assert.ok(view.requests[2]!.signal?.aborted);
    view.requests[3]!.resolve({ ...first, lists: [list(30)] });
    await latest;
    view.requests[2]!.reject(new Error("late failure"));
    view.requests[1]!.resolve({ lists: [list(201)] });
    await Promise.all([earlier, old]);
    assert.deepEqual(view.state.data?.lists, [list(30)]);
    assert.equal(view.state.error, null);
    const pending = view.more("audiences");
    const beforeSwitch = view.state;
    view.cancel();
    view.requests[4]!.reject(new Error("old workspace"));
    await pending;
    assert.equal(view.state, beforeSwitch);
  });
});

it("revalidates only loaded group pages with fresh cursors and never publishes a partial refresh", async () => {
  const view = await opened();
  const second = view.more("audiences");
  view.requests[1]!.resolve({ audiences: [group(201)], audiences_next_cursor: "old" });
  await second;
  const previous = view.state.data;
  const refresh = view.reload();
  view.requests[2]!.resolve({ ...first, audiences: [group(30)], audiences_next_cursor: "new" });
  await Promise.resolve();
  assert.equal(view.requests[3]!.url, "/api/studio/audiences?audiences_cursor=new");
  assert.equal(view.state.data, previous);
  view.requests[3]!.reject(new Error("Unavailable"));
  await refresh;
  assert.equal(view.state.data, previous);
  assert.equal(view.state.error, "Unavailable");

  const retry = view.reload();
  view.requests[4]!.resolve({ ...first, audiences: [group(40)], audiences_next_cursor: "again" });
  await Promise.resolve();
  view.requests[5]!.resolve({ audiences: [group(60)], audiences_next_cursor: "stop" });
  await retry;
  assert.equal(view.requests.length, 6);
  assert.equal(view.state.error, null);
  assert.deepEqual(view.state.data!.audiences, [group(40), group(60)]);
  assert.equal(view.state.data!.audiences_next_cursor, "stop");
});

it("discards late refresh pages after a newer catalog has replaced them", async () => {
  const view = await opened();
  const second = view.more("audiences");
  view.requests[1]!.resolve({ audiences: [group(201)] });
  await second;
  const older = view.reload();
  view.requests[2]!.resolve(first);
  await Promise.resolve();
  const latest = view.reload();
  assert.equal(view.requests[3]!.signal?.aborted, true);
  view.requests[4]!.resolve({ ...first, audiences: [group(9)], audiences_next_cursor: "fresh" });
  await Promise.resolve();
  assert.equal(view.requests[5]!.url, "/api/studio/audiences?audiences_cursor=fresh");
  view.requests[5]!.resolve({ audiences: [] });
  await latest;
  view.requests[3]!.resolve({ audiences: [group(50)] });
  await older;
  assert.deepEqual(view.state.data!.audiences, [group(9)]);
  assert.equal(view.state.error, null);
});

it("keeps a failed group page in the next sync refresh without counting retries twice", async () => {
  const view = await opened();
  for (let i = 1; i <= 2; i++) {
    const failed = view.more("audiences");
    view.requests[i]!.reject(new Error("Unavailable"));
    await failed;
    assert.equal(view.state.audiences, "failed");
  }
  const refresh = view.reload();
  view.requests[3]!.resolve({ ...first, audiences: [group(1)], audiences_next_cursor: "fresh" });
  await Promise.resolve();
  assert.equal(view.requests[4]?.url, "/api/studio/audiences?audiences_cursor=fresh");
  view.requests[4]!.resolve({ audiences: [{ ...group(1), name_conflict_off_page: true }], audiences_next_cursor: "stop" });
  await refresh;
  assert.equal(view.state.data?.audiences[0]?.name_conflict_off_page, true);
  assert.equal(view.state.audiences, "idle");
  assert.equal(view.requests.length, 5);
});

it("keeps earlier lists separate from the live catalog through repeated outages and clears them on empty success", async () => {
  const view = await opened();
  const second = view.more("lists");
  view.requests.at(-1)!.resolve({ lists: [list(201)], lists_next_cursor: "old" });
  await second;
  const before = view.state.data!.lists;
  assert.equal(before.length, 201);
  for (const id of [4, 5]) {
    const reload = view.reload();
    view.requests.at(-1)!.resolve({ ...first, audiences: [group(id)], listsUnavailable: true, lists: [] });
    await reload;
    assert.deepEqual(view.state.data!.audiences, [group(id)]);
    assert.deepEqual(view.state.data!.lists, []);
    assert.equal(view.state.retainedLists, before);
    const count = view.requests.length;
    await view.more("lists");
    assert.equal(view.requests.length, count);
  }
  const recover = view.reload();
  view.requests.at(-1)!.resolve({ audiences: [], lists: [], journeys: [], cohort_outbox: null });
  await recover;
  assert.equal(view.state.retainedLists, undefined);
  assert.deepEqual(view.state.data!.lists, []);
});
