// Suppressions: who is blocked from which channel and why, bulk suppress from a pasted list or CSV, unsuppress with a reason, CSV export.

import type { BulkSuppressResult, Suppression, SuppressionChannel, SuppressionFilters } from "../api-client.ts";
import { isCdpDisabled } from "../api-client.ts";
import { actionButton, badge, button, confirmDialog, el, empty, field, input, json, metrics, replace, select, table, when } from "../dom.ts";
import { MAX_IMPORT_BYTES } from "../model/csv-preview.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState, runCsvExport, section } from "./context.ts";

type ChannelFilter = SuppressionChannel | "all";
const CHANNELS: readonly ChannelFilter[] = ["all", "email", "sms", "push"];
const PAGE = 50;
const MAX_REASON = 200;

const isChannel = (value: string): value is ChannelFilter => (CHANNELS as readonly string[]).includes(value);

/** A datetime-local value to the ISO instant the server filters on. Empty or unreadable means no bound. */
function isoFromLocal(value: string): string | undefined {
  const time = value ? new Date(value) : null;
  return time && !Number.isNaN(time.getTime()) ? time.toISOString() : undefined;
}

export function suppressionsView(ctx: ViewContext): HTMLElement {
  const root = el("div", { class: "stack" });
  let channel: ChannelFilter = "all";
  let reason = "";
  let source = "";
  let since = "";
  let until = "";
  let cursors: (string | undefined)[] = [undefined];
  let nextCursor: string | null = null;
  let rows: readonly Suppression[] = [];
  const listBox = el("div", { class: "stack" });
  const bulkResult = el("div", { class: "stack" });

  const filters = (): Omit<SuppressionFilters, "limit" | "cursor"> => ({
    ...(channel !== "all" ? { channel } : {}),
    ...(reason.trim() ? { reason: reason.trim() } : {}),
    ...(source.trim() ? { source: source.trim() } : {}),
    ...(isoFromLocal(since) ? { since: isoFromLocal(since)! } : {}),
    ...(isoFromLocal(until) ? { until: isoFromLocal(until)! } : {}),
  });

  const load = async () => {
    try {
      const cursor = cursors.at(-1);
      const page = await ctx.api.listSuppressions({ ...filters(), limit: PAGE, ...(cursor ? { cursor } : {}) });
      rows = page.suppressions;
      nextCursor = page.next_cursor;
      renderList();
    } catch (err) {
      if (isCdpDisabled(err)) return replace(root, cdpDisabledState());
      ctx.fail(err, "load suppressions");
    }
  };
  const reload = () => {
    cursors = [undefined];
    void load();
  };

  const unsuppress = async (row: Suppression) => {
    if (!isChannel(row.channel)) return ctx.status(`Unknown channel ${row.channel}.`, "warn");
    const why = input({ maxlength: MAX_REASON, autocomplete: "off", "aria-label": "Reason" });
    const ok = await confirmDialog("Unsuppress this contact?",
      el("div", { class: "stack" },
        el("p", undefined, `${row.email ?? row.phone ?? row.profile_id} will be able to receive ${row.channel} messages again. Only do this with the contact's fresh consent.`),
        field("Reason (required)", why)),
      "Unsuppress", { tone: "danger" });
    if (!ok) return;
    const text = why.value.trim();
    if (!text) return ctx.status("Unsuppress needs a reason. Nothing was changed.", "warn");
    try {
      const r = await ctx.api.unsuppress({ profile_id: row.profile_id, channel: row.channel, reason: text });
      ctx.status(r.unsuppressed ? `Unsuppressed ${row.channel}.${r.profile_suppressed ? " The profile is still suppressed on other channels." : ""}` : "Nothing to unsuppress.", r.unsuppressed ? "ok" : "warn");
      await load();
    } catch (err) {
      ctx.fail(err, "unsuppress");
    }
  };

  const renderList = () => replace(listBox,
    rows.length ? table(["Contact", "Channel", "Reason", "Source", "Since", "Action"], rows.map((r) => ({
      cells: [
        el("div", { class: "stack" }, r.email ?? r.phone ?? "—", el("span", { class: "mono muted" }, r.profile_id)),
        badge(r.channel, "warn"), r.reason, r.source ?? "—", when(r.since),
        actionButton("Unsuppress", () => void unsuppress(r), `Unsuppress ${r.email ?? r.phone ?? r.profile_id} on ${r.channel}`),
      ],
    }))) : empty("No suppressions match."),
    el("div", { class: "row" },
      button("Previous page", () => { cursors.pop(); void load(); }, { class: "ghost", disabled: cursors.length <= 1 }),
      button("Next page", () => { if (nextCursor) { cursors.push(nextCursor); void load(); } }, { class: "ghost", disabled: !nextCursor }),
      el("span", { class: "muted" }, `Page ${cursors.length}`)));

  // Bulk suppress
  let bulkChannel: ChannelFilter = "all";
  const bulkText = el("textarea", { class: "mono", placeholder: "ada@example.com\n+15555550100", spellcheck: "false", "aria-label": "Emails and phone numbers" });
  const bulkReason = input({ maxlength: MAX_REASON, autocomplete: "off", placeholder: "Required, e.g. customer request" });
  const bulkSource = input({ autocomplete: "off", placeholder: "optional" });
  const bulkFile = el("input", { type: "file", accept: ".csv,text/csv", "aria-label": "Suppression CSV file" });
  let fileCsv = "";
  bulkFile.addEventListener("change", () => {
    const file = bulkFile.files?.[0];
    fileCsv = "";
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      bulkFile.value = "";
      return ctx.status("The file is larger than 8 MiB.", "error");
    }
    void file.text().then((t) => { fileCsv = t; }, () => ctx.status("Could not read that file.", "error"));
  });

  const showBulk = (r: BulkSuppressResult) => replace(bulkResult,
    metrics([["Suppressed", r.suppressed], ["Skipped", r.skipped], ["Errors", r.errors.length], ["Erased", r.erased], ["Profiles created", r.created_profiles]]),
    r.errors.length ? json(r.errors.slice(0, 100)) : null);

  const bulk = async () => {
    const why = bulkReason.value.trim();
    if (!why) return ctx.status("A reason is required.", "warn");
    const lines = [...new Set(bulkText.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))];
    const useFile = fileCsv.trim() !== "";
    if (!useFile && lines.length === 0) return ctx.status("Paste emails or phone numbers, or choose a CSV file.", "warn");
    const count = useFile ? "every row in the file" : `${lines.length} contact${lines.length === 1 ? "" : "s"}`;
    const ok = await confirmDialog("Suppress these contacts?", `${count} will stop receiving ${bulkChannel === "all" ? "all" : bulkChannel} messages. Reason: ${why}`, "Suppress", { tone: "danger" });
    if (!ok) return;
    const src = bulkSource.value.trim();
    try {
      const r = useFile
        ? await ctx.api.bulkSuppressCsv(fileCsv, { channel: bulkChannel, reason: why, ...(src ? { source: src } : {}) })
        : await ctx.api.bulkSuppress({
          entries: lines.map((l) => (l.includes("@") ? { email: l } : { phone: l })), channel: bulkChannel, reason: why, ...(src ? { source: src } : {}),
        });
      showBulk(r);
      ctx.status(`Suppressed ${r.suppressed}, skipped ${r.skipped}.`, r.errors.length ? "warn" : "ok");
      bulkText.value = "";
      bulkFile.value = "";
      fileCsv = "";
      reload();
    } catch (err) {
      ctx.fail(err, "suppress contacts");
    }
  };

  replace(root,
    section("Suppressions",
      el("div", { class: "row" },
        field("Channel", select<ChannelFilter>(CHANNELS, channel, (v) => { channel = v; })),
        field("Reason", input({ autocomplete: "off" }, (v) => { reason = v; })),
        field("Source", input({ autocomplete: "off" }, (v) => { source = v; })),
        field("Since", input({ type: "datetime-local" }, (v) => { since = v; })),
        field("Until", input({ type: "datetime-local" }, (v) => { until = v; })),
        button("Apply filters", reload),
        button("Export CSV", () => void runCsvExport(ctx, "export suppressions", "suppressions.csv", () => ctx.api.exportSuppressionsCsv(filters())), { class: "ghost" })),
      listBox),
    section("Suppress contacts",
      el("p", { class: "muted" }, "One email or phone number per line. A line with @ is an email. Or upload a CSV with the header email,phone,channel,reason. A reason is always required."),
      field("Contacts", bulkText),
      el("div", { class: "row" }, field("CSV file (instead)", bulkFile)),
      el("div", { class: "row" },
        field("Channel", select<ChannelFilter>(CHANNELS, bulkChannel, (v) => { bulkChannel = v; })),
        field("Reason", bulkReason), field("Source", bulkSource),
        button("Suppress", () => void bulk())),
      bulkResult));
  void load();
  return root;
}
