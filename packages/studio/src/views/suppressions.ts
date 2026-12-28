import type { BulkSuppressResult, Suppression, SuppressionChannel, SuppressionFilters } from "../api-client.ts";
import { isCdpDisabled } from "../api-client.ts";
import { actionButton, button, confirmDialog, dateField, el, empty, field, input, metrics, replace, select, table, tableLoading } from "../dom.ts";
import { MAX_IMPORT_BYTES } from "../model/csv-preview.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState, runCsvExport } from "./context.ts";

type BlockedChannel = SuppressionChannel | "all";
type ChannelFilter = BlockedChannel | "";
const CHANNELS: Readonly<Record<BlockedChannel, string>> = { all: "All channels", email: "Email", sms: "Text", push: "Push" };
const CHANNEL_OPTIONS = [
  ["email", CHANNELS.email], ["sms", CHANNELS.sms], ["all", CHANNELS.all], ["push", CHANNELS.push],
] as const;
const PAGE = 50;
const MAX_REASON = 200;
const HEADERS = ["Contact", "Channel", "Why", "Added by", "Since", ""];

function channelName(value: string): string {
  return CHANNEL_OPTIONS.find(([key]) => key === value)?.[1] ?? "Unknown channel";
}

function dateBound(value: string, end: boolean): string | undefined {
  if (!value) return undefined;
  const date = new Date(`${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function suppressionsView(ctx: ViewContext): HTMLElement {
  const root = el("div", { class: "stack" });
  const listBox = el("div", { class: "inventory-frame" }, tableLoading(HEADERS));
  const search = input({ type: "search", placeholder: "Search contacts", "aria-label": "Search loaded contacts" }, () => renderList());
  const chips = el("div", { class: "inventory-chips", role: "group", "aria-label": "Channel" });
  const filter = el("details", { class: "inventory-filter" });
  const filterTrigger = el("summary", undefined, "Filter");
  filter.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && filter.open) { filter.open = false; filterTrigger.focus(); }
  });
  const channelField = select<ChannelFilter>([["", "All channels"], ...CHANNEL_OPTIONS.map(([value, label]) => [value, value === "all" ? "Blocked on all channels" : label] as const)], "", () => {});
  const reasonField = input({ placeholder: "All reasons" });
  const sourceField = input({ placeholder: "All sources" });
  const sinceField = input({ type: "date" });
  const untilField = input({ type: "date" });
  let applied: Omit<SuppressionFilters, "limit" | "cursor"> = {};
  let nextCursor: string | null = null;
  let rows: readonly Suppression[] = [];
  let revision = 0;
  let pending = false;
  let failed = false;

  const apply = () => {
    const channel = CHANNEL_OPTIONS.find(([key]) => key === channelField.value)?.[0];
    const since = dateBound(sinceField.value, false);
    const until = dateBound(untilField.value, true);
    applied = {
      ...(channel ? { channel } : {}),
      ...(reasonField.value.trim() ? { reason: reasonField.value.trim() } : {}),
      ...(sourceField.value.trim() ? { source: sourceField.value.trim() } : {}),
      ...(since ? { since } : {}),
      ...(until ? { until } : {}),
    };
    filter.open = false;
    filterTrigger.focus();
    void load();
    renderChips();
  };
  const form = el("form", { class: "card stack", on: { submit: (event: Event) => { event.preventDefault(); apply(); } } },
    el("h3", undefined, "Filter contacts"),
    field("Channel", channelField),
    el("div", { class: "split" }, field("Reason", reasonField), field("Source", sourceField)),
    el("div", { class: "split" }, dateField("Since", sinceField), dateField("Until", untilField)),
    el("div", { class: "row" },
      button("Clear", () => {
        for (const control of [channelField, reasonField, sourceField, sinceField, untilField]) control.value = "";
        for (const date of [sinceField, untilField]) date.dispatchEvent(new Event("input"));
        apply();
      }, { class: "ghost" }),
      button("Apply", apply)));
  filter.append(filterTrigger, form);

  const renderChips = () => replace(chips, ([["", "All"], ...CHANNEL_OPTIONS] as const).map(([key, label]) =>
    button(label, () => {
      channelField.value = key;
      const { channel: _previous, ...previous } = applied;
      applied = key ? { ...previous, channel: key } : previous;
      renderChips();
      void load();
    }, { "aria-pressed": String((applied.channel ?? "") === key) })));

  async function load(cursor?: string) {
    const read = ++revision;
    pending = true;
    failed = false;
    if (!cursor) {
      rows = [];
      nextCursor = null;
    }
    renderList();
    try {
      const page = await ctx.api.listSuppressions({ ...applied, limit: PAGE, ...(cursor ? { cursor } : {}) });
      if (read !== revision) return;
      rows = cursor ? [...rows, ...page.suppressions] : page.suppressions;
      nextCursor = page.next_cursor;
    } catch (err) {
      if (read !== revision) return;
      if (isCdpDisabled(err)) return replace(root, cdpDisabledState());
      failed = true;
      ctx.fail(err, "load contact blocks");
    } finally {
      if (read === revision) {
        pending = false;
        renderList();
      }
    }
  }

  const contact = (row: Suppression) => row.email ?? row.phone ?? "Contact without an address";
  const removing = new Set<string>();
  const allowReasons = new Map<string, string>();
  async function allowAgain(row: Suppression) {
    const channel = CHANNEL_OPTIONS.find(([key]) => key === row.channel)?.[0];
    if (!channel) return ctx.status("This contact's channel is unknown.", "warn");
    const key = `${row.profile_id}:${channel}`;
    if (removing.has(key)) return;
    removing.add(key);
    const why = input({ value: allowReasons.get(key) ?? "", maxlength: MAX_REASON, autocomplete: "off", required: true });
    try {
      const ok = await confirmDialog(`Allow messages to ${contact(row)} again?`,
        el("div", { class: "stack allow-again" },
          el("p", undefined, `This removes the block on ${channelName(channel)}. Only allow messages again with the contact’s fresh consent.`),
          field("Reason", why), el("span", { class: "muted" }, `1 to ${MAX_REASON} characters`)),
        "Allow again", { tone: "accent", validate: () => why.value.trim().length > 0 || (why.focus(), false) });
      if (!ok) return;
      allowReasons.set(key, why.value.trim());
      const result = await ctx.api.unsuppress({ profile_id: row.profile_id, channel, reason: why.value.trim() });
      allowReasons.delete(key);
      ctx.status(result.unsuppressed ? (result.profile_suppressed ? "Allowed again on this channel. Other blocks still apply." : "Allowed again.") : "That contact block is already gone.", "ok");
      await load();
    } catch (err) {
      ctx.fail(err, "allow the contact again");
    } finally {
      removing.delete(key);
    }
  }

  function renderList() {
    if (pending && !rows.length) {
      replace(listBox, tableLoading(HEADERS));
      return;
    }
    const needle = search.value.trim().toLowerCase();
    const visible = needle ? rows.filter((row) => contact(row).toLowerCase().includes(needle)) : rows;
    replace(listBox, failed ? el("div", { class: "inventory-footer" },
      el("p", { role: "alert" }, "Could not load contact blocks."),
      button("Try again", () => void load(nextCursor ?? undefined), { class: "ghost" })) : null,
    visible.length ? table(HEADERS, visible.map((row) => ({ cells: [
      el("span", { class: "table-name", title: contact(row), tabindex: "0" }, contact(row)),
      channelName(row.channel), row.reason ?? "—", row.source === "csv" ? "CSV" : row.source ?? "—", new Date(row.since).toLocaleDateString("en-GB", { day: "numeric", month: "short" }),
      actionButton("Allow again", () => void allowAgain(row), `Allow ${contact(row)} again on ${channelName(row.channel)}`),
    ] }))) : !failed ? empty(needle ? "No loaded contacts match your search." : "No contact blocks match these filters.") : null,
    el("div", { class: "inventory-footer" },
      el("span", { class: "muted" }, `${visible.length} ${visible.length === 1 ? "contact" : "contacts"}${needle ? " in the loaded results" : ""}`),
      nextCursor ? button(pending ? "Loading…" : "Show more", () => { if (nextCursor && !pending) void load(nextCursor); },
        { class: "ghost", disabled: pending }) : null));
  }

  const bulkResult = el("div", { class: "stack" });
  let bulkChannel: BlockedChannel = "all";
  const bulkText = el("textarea", { placeholder: "sam@example.invalid\n+15555550100", spellcheck: "false" });
  const bulkReason = input({ maxlength: MAX_REASON, autocomplete: "off", required: true });
  const bulkSource = input({ autocomplete: "off", placeholder: "Optional" });
  const bulkFile = el("input", { type: "file", accept: ".csv,text/csv" });
  let fileRead: Promise<string> | null = null;
  bulkFile.addEventListener("change", () => {
    const file = bulkFile.files?.[0];
    fileRead = null;
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      bulkFile.value = "";
      ctx.status("The file is larger than 8 MiB.", "error");
      return;
    }
    fileRead = file.text().catch(() => "");
  });

  let adding = false;
  async function addContacts() {
    if (adding) return;
    adding = true;
    const validation = el("p", { role: "alert", class: "status error" });
    try {
      const ok = await confirmDialog("Add contacts to do not contact",
        el("div", { class: "stack rule-fields" },
          el("p", undefined, "Contacts will stop receiving messages on the selected channels. A CSV file replaces pasted contacts."),
          field("Contacts, one per line", bulkText),
          field("CSV file", bulkFile),
          field("Channel", select<BlockedChannel>(CHANNEL_OPTIONS, bulkChannel, (value) => { bulkChannel = value; })),
          field("Reason", bulkReason), field("Source", bulkSource), validation),
        "Add contacts", { tone: "danger", validate: () => {
          if (!bulkReason.value.trim()) {
            replace(validation, "Enter a reason.");
            bulkReason.focus();
            return false;
          }
          if (!bulkText.value.trim() && !fileRead) {
            replace(validation, "Enter contacts or choose a CSV file.");
            bulkText.focus();
            return false;
          }
          return true;
        } });
      if (!ok) return;
      const csv = fileRead ? await fileRead : null;
      if (csv === "") return ctx.status("The selected file is empty or could not be read.", "error");
      const lines = [...new Set(bulkText.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
      const source = bulkSource.value.trim();
      const options = { channel: bulkChannel, reason: bulkReason.value.trim(), ...(source ? { source } : {}) };
      const result: BulkSuppressResult = csv !== null ? await ctx.api.bulkSuppressCsv(csv, options) :
        await ctx.api.bulkSuppress({ ...options, entries: lines.map((line) => line.includes("@") ? { email: line } : { phone: line }) });
      replace(bulkResult, metrics([["Blocked", result.suppressed], ["Skipped", result.skipped], ["Errors", result.errors.length],
        ["Erased", result.erased], ["Profiles created", result.created_profiles]]));
      if (result.errors.length) {
        const technical = el("details", undefined, el("summary", undefined, "For developers"),
          el("pre", undefined, JSON.stringify(result.errors.slice(0, 100), null, 2)));
        bulkResult.append(el("p", { role: "alert" }, "Some rows could not be added."), technical);
      }
      bulkText.value = "";
      bulkFile.value = "";
      fileRead = null;
      await load();
    } catch (err) {
      ctx.fail(err, "add contacts");
    } finally {
      adding = false;
    }
  }

  renderChips();
  root.append(
    el("div", { class: "row" }, el("h2", undefined, "Do not contact"),
      el("div", { class: "row inventory-actions" },
      button("Export CSV", () => void runCsvExport(ctx, "export contact blocks", "suppressions.csv",
        () => ctx.api.exportSuppressionsCsv(applied)), { class: "ghost" }),
      button("Add contacts", () => void addContacts(), { class: "ghost" }))),
    el("div", { class: "row" }, chips, el("div", { class: "inventory-search" }, search, filter)),
    listBox, bulkResult);
  void load();
  return root;
}
