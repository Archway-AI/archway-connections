import { instrumentSans } from "@archwayai/connections-links";
import { randomBytes } from "node:crypto";

export function moneyPage(): Response {
  const nonce = randomBytes(18).toString("base64");
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Destination amounts · Archway Connections</title>
  <style nonce="${nonce}">${instrumentSans}${styles}</style>
</head>
<body>
  <header>
    <div class="wrap bar">
      <div class="brand">
        <svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true">
          <path fill="currentColor" fill-rule="evenodd" d="M2 27V15a13 13 0 0 1 26 0v12h-5V15a8 8 0 0 0-16 0v12z"/>
          <path fill="#2861e8" d="M11 27V15a4 4 0 0 1 8 0v12z"/>
        </svg>
        Archway Connections
      </div>
      <div id="session" hidden>
        <bdi id="connected"></bdi>
        <button id="disconnect" type="button">Sign out</button>
      </div>
    </div>
  </header>
  <main class="wrap">
    <h1>Destination amounts</h1>
    <p class="lead">Choose the purchase and refund amounts a destination receives. Preview the impact before saving.</p>
    <noscript>Enable JavaScript to connect to a workspace.</noscript>
    <p role="status" id="status" tabindex="-1"></p>

    <div class="columns">
      <form id="login" class="panel" method="post" autocomplete="off">
        <svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><rect width="30" height="30" rx="7" fill="#171717"/><path fill="none" stroke="white" stroke-width="3" d="M7 22L15 7L23 22"/></svg>
        <h2>Purchase amount settings</h2>
        <p>Connect to preview purchase amount changes.</p>
        <p>This tab keeps the key in memory until you sign out or reload.</p>
        <fieldset id="access" disabled>
          <label for="workspace">Workspace</label>
          <input id="workspace" placeholder="Workspace ID or short name" required autocapitalize="none" spellcheck="false">
          <label for="key">Admin key</label>
          <input id="key" placeholder="Enter key" type="password" autocomplete="off" spellcheck="false" required>
          <button id="connect">Connect</button>
        </fieldset>
      </form>

      <section id="editor" class="panel" hidden>
        <h2>Amount settings</h2>
        <fieldset id="choices">
          <label for="destination">Destination</label>
          <select id="destination"></select>
          <label for="purchase">Purchase amount</label>
          <select id="purchase" aria-describedby="purchaseNote">
            <option value="legacy">Original event value</option>
            <option value="revenue">Goods after discounts</option>
            <option value="order_total">Order total, including tax and shipping</option>
          </select>
          <p id="purchaseNote">Applies to purchases, observed purchases and completed orders.</p>
          <label for="refund">Refund amount</label>
          <select id="refund">
            <option value="legacy">Original event value</option>
            <option value="refund">Each refund</option>
          </select>
          <button id="preview" type="button">Preview impact</button>
        </fieldset>
      </section>

      <aside id="guide">
        <h2>Amount guide</h2>
        <dl>
          <dt>Revenue</dt>
          <dd>Merchandise after discounts, before shipping and tax.</dd>
          <dt>Order total</dt>
          <dd>The full purchase including shipping and tax.</dd>
          <dt>Individual refund</dt>
          <dd>The amount returned in one refund. This excludes earlier refunds on the order.</dd>
          <dt>Legacy</dt>
          <dd>Keep the destination’s default behavior for that event.</dd>
        </dl>
        <p class="note">For a specific amount, zero counts as a value. A missing amount or currency skips the event for this destination.</p>
      </aside>

      <section id="impact" hidden>
        <h2 id="result" tabindex="-1">Impact preview</h2>
        <p id="target"></p>
        <dl class="comparison">
          <div><dt>Purchases</dt><dd id="purchaseChange"></dd></div>
          <div><dt>Refunds</dt><dd id="refundChange"></dd></div>
        </dl>
        <dl class="counts">
          <div><dt>Examined</dt><dd id="examined"></dd></div>
          <div><dt>Changed</dt><dd id="changed"></dd></div>
          <div><dt>Unchanged</dt><dd id="unchanged"></dd></div>
          <div><dt>Missing</dt><dd id="missing"></dd></div>
        </dl>
        <p>Eligible events among the latest 100 purchases and refunds. Missing counts events the proposed setting would skip. Zero is valid.</p>
        <p class="note" id="review"></p>
        <button id="save" type="button" disabled>Apply change</button>
      </section>
    </div>
    <dialog id="confirm-save" aria-labelledby="confirm-title" aria-describedby="confirm-effect">
      <h2 id="confirm-title">Apply amount settings?</h2>
      <p id="confirm-effect">The change applies to future deliveries. Past deliveries stay as sent.</p>
      <table>
        <thead><tr><th>Amount</th><th>Before</th><th>After</th></tr></thead>
        <tbody>
          <tr><th>Purchase</th><td id="purchase-before"></td><td id="purchase-after"></td></tr>
          <tr><th>Refund</th><td id="refund-before"></td><td id="refund-after"></td></tr>
        </tbody>
      </table>
      <div class="confirmation-actions">
        <button id="cancel-save" type="button" autofocus>Cancel</button>
        <button id="apply-save" type="button">Apply</button>
      </div>
    </dialog>
  </main>
  <script nonce="${nonce}">${client}</script>
</body>
</html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": [
        "default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
        `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`,
        "font-src data:",
      ].join("; "),
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    },
  });
}

const styles = `
  :root { color-scheme: light dark }
  * { box-sizing: border-box }
  [hidden] { display: none !important }
  :root { --line: color-mix(in srgb, CanvasText 12%, Canvas); --ink: light-dark(#1c1917,#fafaf9); --hint: light-dark(#57534e,#a8a29e) }
  dialog table { width: 100%; text-align: left; border-collapse: separate; border-spacing: 0; border: 1px solid var(--line); border-radius: 12px }
  dialog :is(th,td) { padding: 12px clamp(6px, 2vw, 16px); font-weight: 400 }
  dialog thead th { font-size: 12px; color: light-dark(#78716c,#a8a29e); padding-block: 9px }
  dialog th:first-child { width: max(24%, 5.5rem); white-space: nowrap }
  dialog th:nth-child(2) { width: 30% }
  dialog tbody :is(th,td) { border-top: 1px solid var(--line); height: 48px }
  body { margin: 0; background: Canvas; color: CanvasText; font: 14px/1.5 "Instrument Sans", system-ui, sans-serif; overflow-wrap: anywhere }
  .wrap { width: min(920px, 91%); margin: auto }
  header { background: Canvas; border-bottom: 1px solid #dce1ea }
  .bar, .brand, #session { display: flex; align-items: center; gap: 10px }
  .bar { min-height: 74px; padding: 14px 0; flex-wrap: wrap; justify-content: space-between }
  .brand { font-weight: 730; letter-spacing: -.025em }
  #session { min-width: 0; font-size: .9rem }
  #connected { min-width: 0; font-weight: 600 }
  main { padding: clamp(32px, 7vh, 74px) 0 }
  h1, h2, p, dl, dd { margin: 0 }
  h1 { font-size: clamp(1.8rem, 5vw, 2.45rem); letter-spacing: -.045em; line-height: 1.2 }
  h2 { font-size: 1.2rem; letter-spacing: -.02em }
  p, dd { font-size: .925rem }
  .lead { margin: 10px 0 28px; font-size: 1rem }
  #status:not(:empty), .note { border-left: 3px solid #2861e8; background: #eaf0ff; color: #1c3d7a; padding: 12px 16px }
  #status:not(:empty) { margin-bottom: 24px }
  #status.error, .note.error { border-color: #bf5900; background: #fff1df; color: #803700 }
  .columns { display: grid; grid-template-columns: 1.05fr 1fr; gap: clamp(26px, 5vw, 56px); align-items: start }
  .columns > * { min-width: 0 }
  .panel { background: Canvas; border: 1px solid color-mix(in srgb,CanvasText 17%,Canvas); border-radius: 12px; padding: clamp(20px, 4vw, 24px) }
  body:has(#login:not([hidden])) header, main:has(#login:not([hidden])) > h1,
  main:has(#login:not([hidden])) > .lead, #login:not([hidden]) ~ #guide { display: none }
  .columns:has(#login:not([hidden])) { display: block }
  body:has(#login:not([hidden])) header, body:has(#login:not([hidden])) main > :is(h1,.lead) { display: none }
  #login { width: min(100%, 440px); margin: max(16px, 50dvh - 264px) auto 16px; padding: 24px 16px }
  #login svg { display: block; width: 40px; height: 40px; margin: 0 auto 12px }
  #login h2 { color: color-mix(in srgb, CanvasText 88%, Canvas) }
  #login #connect { background: color-mix(in srgb, CanvasText 88%, Canvas); border: 0 }
  #login h2, #login > p { text-align: center }
  #login h2, dialog h2 { font-size: 18px; font-weight: 600; letter-spacing: -.03em; line-height: 1.2 }
  #login > p, dialog p { margin-top: 12px; color: var(--hint); font-size: 14px }
  #login label { color: light-dark(#1c1917,#fafaf9); font-size: 13px; font-weight: 500; margin: 16px 0 4px }
  #login input { border-color: light-dark(#918981,#a8a29e); min-height: 36px; padding: 6px 10px; border-radius: 6px }
  #connect, .confirmation-actions button, #cancel-save { width: auto; font-size: 13px; font-weight: 500; min-height: 32px; border-radius: 6px; padding: 5px 12px; margin: 0 }
  #connect { margin-top: 16px }
  fieldset { border: 0; padding: 0; margin: 0; min-width: 0 }
  label, dt { display: block; font-weight: 640; font-size: .94rem }
  label { margin: 20px 0 6px; color:var(--ink); font-size:13px; font-weight:500 }
  input, select, button { width: 100%; min-height: 46px; font: inherit; border-radius: 8px; padding: 9px 12px }
  input, select { border: 1px solid GrayText; background: Canvas; color: inherit }
  :focus-visible { outline: 2px solid CanvasText; outline-offset: 2px }
  fieldset p { font-size: .875rem; margin-top: 7px }
  button { border: 1px solid CanvasText; margin-top: 24px; font-weight: 650; background: CanvasText; color: Canvas; cursor: pointer }
  button:enabled:hover { opacity: .85 }
  button:disabled { cursor: default; background: #dce2ef; color: #53617a }
  #preview:enabled { background: Canvas; color:var(--ink); border-color:var(--line) }
  #preview { min-height:32px; padding:5px 12px; font-size:13px; font-weight:500 }
  select { min-height:36px; padding:6px 10px; color:var(--ink) }
  #disconnect { margin: 0; width: auto; background: Canvas; color: CanvasText; min-height: 44px }
  dialog { color: var(--ink); width: min(calc(100% - 2rem), 580px); border: 1px solid var(--line); border-radius: 12px; padding: 24px }
  dialog::backdrop { background: rgb(30 25 20 / .31) }
  dialog p { margin-bottom: 10px }
  .confirmation-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin: 24px -24px -24px; padding: 12px 24px; background: color-mix(in srgb,CanvasText 3%,Canvas); border-top: 1px solid var(--line) }
  .confirmation-actions button:enabled { color: Canvas; background: var(--ink); border-color: var(--ink) }
  #cancel-save { background: Canvas; color: var(--ink); border-color: var(--line) }
  #guide, #impact { padding: 14px 0 }
  #guide dt { margin: 16px 0 2px }
  .note { margin-top: 20px }
  #target { margin: 3px 0 12px; font-weight: 550 }
  .comparison > div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px; padding: 9px 0; border-top: 1px solid #dce1ea }
  .counts { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 1px; margin: 12px 0; background: #dce1ea; border: 1px solid #dce1ea; border-radius: 10px; overflow: hidden }
  .counts div { padding: 12px 16px; background: white }
  .counts dt { font-size: .875rem; font-weight: 500; color: #4d5e76 }
  .counts dd { font-size: 1.6rem; font-weight: 660; color: #14223b; font-variant-numeric: tabular-nums }
  @media (max-width: 730px) {
    .columns { grid-template-columns: 1fr }
    .wrap { max-width: 490px }
    #guide, #impact { padding: 0 4px }
    #session { width: 100%; justify-content: space-between }
  }
`;

const client = String.raw`
(() => {
  const el = (id) => document.getElementById(id);
  const destination = el("destination");
  const purchase = el("purchase");
  const refund = el("refund");
  const secure = location.protocol === "https:" || (location.protocol === "http:" &&
    (["localhost", "[::1]"].includes(location.hostname) || /^127(\.\d{1,3}){3}$/.test(location.hostname)));

  let session;
  let preview;
  const selected = () => session.destinations.find((item) => item.id === destination.value);
  const same = (a, b) => a.purchase === b.purchase && a.refund === b.refund;

  function status(message, error = false) {
    el("status").textContent = message;
    el("status").classList.toggle("error", error);
    if (error) el("status").focus();
  }

  function discardPreview() {
    preview = undefined;
    if (el("confirm-save").open) el("confirm-save").close();
    el("save").disabled = true;
    el("impact").hidden = true;
    el("guide").hidden = false;
    el("target").textContent = "";
    for (const id of ["purchaseChange", "refundChange", "examined", "changed", "unchanged", "missing", "review"]) {
      el(id).textContent = "";
    }
    status("");
  }

  function loadSettings() {
    discardPreview();
    const { money } = selected();
    purchase.value = money.purchase;
    refund.value = money.refund;
  }

  function disconnect() {
    session?.controller.abort();
    session = undefined;
    discardPreview();
    el("workspace").value = el("key").value = "";
    el("access").disabled = !secure;
    el("login").hidden = false;
    el("editor").hidden = el("session").hidden = true;
    el("connected").textContent = "";
    destination.replaceChildren();
    purchase.value = refund.value = "legacy";
  }

  async function request(path, body, onSuccess) {
    if (!session || session.busy) return;
    const { signal } = session.controller;
    session.busy = true;
    el("choices").disabled = el("access").disabled = el("save").disabled = true;
    status(!body ? "Connecting…" : body.revision ? "Saving…" : "Checking recent events…");
    try {
      const response = await fetch(session.base + path, {
        method: body ? "POST" : "GET",
        mode: "same-origin", credentials: "omit", cache: "no-store", redirect: "error", signal,
        headers: {
          Authorization: "Bearer " + session.key,
          ...(body && { "Content-Type": "application/json" }),
        },
        body: body && JSON.stringify(body),
      });
      if (!response.ok) throw response.status;
      const data = await response.json();
      if (signal.aborted) return;
      status("");
      onSuccess(data);
    } catch (code) {
      if (signal.aborted) return;
      const denied = code === 401 || code === 403;
      if (!body || denied || code === 404) disconnect();
      else discardPreview();
      if (denied) status("Access denied. Check your admin key and reconnect.", true);
      else if (code === 404) status("Workspace or destination unavailable. Check the workspace and reconnect.", true);
      else if (!body) status("Could not load destinations. Check the workspace and try again.", true);
      else if (code === 409) status("The workspace is busy or the preview changed. Preview again before saving.", true);
      else if (body.revision) status("Could not confirm the save. Preview again to check the current settings.", true);
      else status("Could not preview these amounts. Check the settings and try again.", true);
    } finally {
      if (!signal.aborted) {
        session.busy = false;
        el("choices").disabled = false;
      }
    }
  }

  function routeLabel(item) {
    return item.name + " · " + item.type + (item.enabled ? " (enabled)" : " (disabled)");
  }

  function showDestinations({ destinations }) {
    if (!destinations.length) {
      disconnect();
      status("No destinations in this workspace support amount settings.", true);
      return;
    }
    session.destinations = destinations;
    for (const item of destinations) {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = routeLabel(item);
      destination.append(option);
    }
    loadSettings();
    el("login").hidden = true;
    el("editor").hidden = false;
    el("choices").disabled = false;
    destination.focus();
  }

  function changeLabel(control, before, after) {
    const label = (value) => Array.from(control.options).find((option) => option.value === value).textContent;
    return before === after ? label(after) : label(before) + " → " + label(after);
  }

  function showPreview(item, data) {
    const { before, after, revision, unsettled, sample } = data;
    el("target").textContent = routeLabel(item);
    el("confirm-effect").textContent = item.name + " changes from the next event. Past deliveries stay as sent.";
    const amountLabel = (control, value) => value === "legacy" ? "Original" : changeLabel(control, value, value);
    for (const [name, control] of [["purchase", purchase], ["refund", refund]]) {
      el(name + "-before").textContent = amountLabel(control, before[name]);
      el(name + "-after").textContent = amountLabel(control, after[name]);
    }
    el("purchaseChange").textContent = changeLabel(purchase, before.purchase, after.purchase);
    el("refundChange").textContent = changeLabel(refund, before.refund, after.refund);
    for (const key of ["examined", "changed", "unchanged", "missing"]) {
      if (!Number.isSafeInteger(sample[key]) || sample[key] < 0) throw new Error();
      el(key).textContent = sample[key];
    }
    if (!Number.isSafeInteger(unsettled) || unsettled < 0 || typeof revision !== "string" || !revision) throw new Error();
    const review = el("review");
    review.classList.toggle("error", unsettled > 0);
    if (unsettled > 0) {
      review.textContent = "Unsettled deliveries (" + unsettled + ") block saving. Resolve pending or uncertain deliveries, then preview again.";
    } else if (same(before, after)) {
      review.textContent = "These settings are already saved.";
    } else {
      preview = { id: item.id, money: after, revision };
      review.textContent = (sample.examined ? "" : "No eligible events to compare. ") +
        "Saving changes this destination only. It does not replay past events.";
      el("save").disabled = false;
    }
    el("guide").hidden = true;
    el("impact").hidden = false;
    el("result").focus();
  }

  function submit(save) {
    if (!session || session.busy) return;
    const item = selected();
    const money = { purchase: purchase.value, refund: refund.value };
    if (save && (!preview || preview.id !== item.id || !same(preview.money, money))) {
      discardPreview();
      return;
    }
    const body = save ? { money, revision: preview.revision } : { money };
    discardPreview();
    request("/destinations/" + encodeURIComponent(item.id) + "/money", body, (data) => {
      if (data.destination_id !== item.id || data.type !== item.type || data.applied !== save || !same(data.after, money)) {
        throw new Error();
      }
      if (typeof data.name !== "string" || typeof data.enabled !== "boolean") throw new Error();
      item.name = data.name;
      item.enabled = data.enabled;
      destination.selectedOptions[0].textContent = routeLabel(item);
      item.money = save ? data.after : data.before;
      if (!save) return showPreview(item, data);
      loadSettings();
      status("Saved amount settings for " + item.name + ".");
      el("status").focus();
    });
  }

  if (!secure) {
    status("Open this page over HTTPS or on a loopback address to connect.", true);
    return;
  }
  el("access").disabled = false;
  el("login").addEventListener("submit", (event) => {
    event.preventDefault();
    if (session) return;
    const workspace = el("workspace").value.trim();
    const key = el("key").value.trim();
    el("key").value = "";
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/i.test(workspace) || !key || key === workspace) {
      el("workspace").value = "";
      status("Enter a workspace slug or UUID and an admin key.", true);
      return;
    }
    el("connected").textContent = workspace;
    el("session").hidden = false;
    session = { key, base: "/admin/v1/workspaces/" + encodeURIComponent(workspace), controller: new AbortController() };
    request("/destination-money", undefined, showDestinations);
  });
  el("disconnect").addEventListener("click", () => {
    disconnect();
    el("workspace").focus();
  });
  addEventListener("pagehide", disconnect);
  destination.addEventListener("change", loadSettings);
  purchase.addEventListener("change", discardPreview);
  refund.addEventListener("change", discardPreview);
  el("preview").addEventListener("click", () => submit(false));
  el("save").addEventListener("click", () => {
    if (preview && session && !session.busy) {

      el("confirm-save").showModal();
    }
  });
  el("cancel-save").addEventListener("click", () => el("confirm-save").close());
  el("apply-save").addEventListener("click", () => {
    el("confirm-save").close();
    submit(true);
  });
})();
`;
