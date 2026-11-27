// SPDX-License-Identifier: AGPL-3.0-or-later
import { getSettings, setSettings, onSettingsChanged } from "../lib/settings.js";
import { isSecureEndpoint } from "../lib/urls.js";
import { createClient } from "../agent/litellm.js";
import { MIN_TOKEN_LENGTH } from "../bridge/client.js";
import { DEFAULT_BLOCKLIST, parseEntryList, resolveBlocklist } from "../safety/blocklist.js";
import { getManagedPatterns } from "../safety/managed.js";
import { listPermissions, revokePermission, revokeAllPermissions } from "../safety/permissions.js";
import { neutralize } from "../safety/sanitize.js";

const TEST_TIMEOUT_MS = 15000;
const $ = (id) => document.getElementById(id);
const FORMS = {
  litellm: ["litellmUrl", "litellmKey", "model", "smallModel", "modelSupportsVision",
    "contextWindow", "maxAgentSteps", "systemPromptExtra"],
  gateway: ["mcpGatewayEnabled", "mcpGatewayServers", "mcpGatewayExcludeServers"],
  bridge: ["bridgeEnabled", "bridgeUrl", "bridgeToken", "browserName"],
};
const LISTS = new Set(["mcpGatewayServers", "mcpGatewayExcludeServers"]);
const TOGGLES = ["javascriptToolEnabled", "bridgeSkipPermissions", "notificationsEnabled"];
const CONFIRM = {
  bridgeSkipPermissions:
    "Let remote clients control this browser without asking you? A malicious page or client could act with your signed-in accounts.",
  no_prompts:
    "Let the sidebar agent act without asking? It could take actions you did not intend on sites where you are signed in.",
};

function status(node, text, kind = "") {
  node.textContent = text;
  node.className = kind;
}

const formStatus = (name) => document.querySelector(`form[data-form="${name}"] [data-status]`);

// ---- plain settings forms ----

function fill(settings, name) {
  for (const key of FORMS[name]) {
    const input = $(key);
    if (input.type === "checkbox") input.checked = !!settings[key];
    else if (LISTS.has(key)) input.value = (settings[key] ?? []).join("\n");
    else input.value = settings[key] ?? "";
  }
}

function fillToggles(settings) {
  for (const key of TOGGLES) $(key).checked = settings[key] === true;
  $("permissionMode").value = settings.permissionMode;
}

function collect(name) {
  const patch = {};
  for (const key of FORMS[name]) {
    const input = $(key);
    if (input.type === "checkbox") patch[key] = input.checked;
    else if (LISTS.has(key)) patch[key] = input.value.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
    else if (input.type === "number") {
      const n = Math.floor(Number(input.value));
      if (!(n >= Number(input.min || 1))) throw new Error(`Enter a valid number for "${input.labels[0].textContent}".`);
      patch[key] = n;
    } else patch[key] = key === "systemPromptExtra" ? input.value : input.value.trim();
  }
  return patch;
}

function checkEndpoint(value, schemes, what) {
  if (!isSecureEndpoint(value) || !schemes.includes(new URL(value).protocol)) {
    throw new Error(`The ${what} must use ${schemes[0]}//, or ${schemes[1]}// for this computer only.`);
  }
  const u = new URL(value);
  if (u.username || u.password || u.search || u.hash) {
    throw new Error(`The ${what} must not contain a user name, password, query or fragment.`);
  }
}

function validate(name, patch) {
  if (name === "litellm" && patch.litellmUrl) {
    checkEndpoint(patch.litellmUrl, ["https:", "http:"], "proxy address");
  }
  if (name === "bridge" && (patch.bridgeUrl || patch.bridgeEnabled)) {
    checkEndpoint(patch.bridgeUrl, ["wss:", "ws:"], "bridge address");
    if (patch.bridgeEnabled && !patch.bridgeToken) throw new Error("Enter the extension token.");
    if (patch.bridgeToken && patch.bridgeToken.length < MIN_TOKEN_LENGTH) {
      throw new Error(`The extension token must have at least ${MIN_TOKEN_LENGTH} characters.`);
    }
  }
}

for (const name of Object.keys(FORMS)) {
  document.querySelector(`form[data-form="${name}"]`).addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const patch = collect(name);
      validate(name, patch);
      await setSettings(patch);
      status(formStatus(name), "Saved.", "ok");
    } catch (e) {
      status(formStatus(name), e.message, "error");
    }
  });
}

// ---- safety switches, saved immediately ----

async function saveSafety(patch) {
  try {
    await setSettings(patch);
    status($("safety-status"), "Saved.", "ok");
  } catch (e) {
    status($("safety-status"), `Not saved: ${e.message}`, "error");
    fillToggles(await getSettings());
  }
}

for (const key of TOGGLES) {
  $(key).addEventListener("change", (event) => {
    const box = event.target;
    if (box.checked && CONFIRM[key] && !(event.isTrusted && window.confirm(CONFIRM[key]))) {
      box.checked = false;
      return;
    }
    saveSafety({ [key]: box.checked });
  });
}

$("permissionMode").addEventListener("change", async (event) => {
  const mode = event.target.value;
  if (mode === "no_prompts" && !(event.isTrusted && window.confirm(CONFIRM.no_prompts))) {
    event.target.value = (await getSettings()).permissionMode;
    return;
  }
  saveSafety({ permissionMode: mode });
});

// ---- connection tests (use the values on screen, send only to that address) ----

function testClient() {
  const baseUrl = $("litellmUrl").value.trim();
  checkEndpoint(baseUrl, ["https:", "http:"], "proxy address");
  return createClient({ baseUrl, apiKey: $("litellmKey").value.trim(), maxAttempts: 1 });
}

async function runTest(button, output, test) {
  button.disabled = true;
  status(output, "Connecting…");
  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
  try {
    const [text, kind] = await test(signal);
    status(output, neutralize(text, { max: 800 }), kind);
  } catch (e) {
    status(output, signal.aborted ? "No answer in time." : neutralize(e.message, { max: 800 }), "error");
  } finally {
    button.disabled = false;
  }
}

$("test-litellm").addEventListener("click", (event) => {
  runTest(event.target, formStatus("litellm"), async (signal) => {
    const models = await testClient().listModels({ signal });
    $("models").replaceChildren(...models.map((id) => new Option(id, id)));
    const wanted = [$("model").value.trim(), $("smallModel").value.trim()].filter(Boolean);
    const missing = wanted.filter((m) => !models.includes(m));
    if (missing.length) return [`Connected, but not in the model list: ${missing.join(", ")}`, "error"];
    return [`Connected. ${models.length} model(s) available; the model fields now suggest them.`, "ok"];
  });
});

$("test-gateway").addEventListener("click", (event) => {
  runTest(event.target, formStatus("gateway"), async (signal) => {
    const listing = await testClient().json("/mcp-rest/tools/list", { signal });
    const counts = new Map();
    for (const tool of listing?.tools ?? []) {
      const info = tool.mcp_info ?? {};
      const server = info.server_name || info.alias || info.server_id || "unknown";
      counts.set(server, (counts.get(server) ?? 0) + 1);
    }
    const found = [...counts].map(([s, n]) => `${s} (${n} tools)`).join(", ") || "none";
    if (listing?.error) return [`Some servers failed: ${listing.message || listing.error}. Found: ${found}`, "error"];
    return [`Servers: ${found}`, counts.size ? "ok" : ""];
  });
});

// ---- bridge status ----

function showBridge(reply) {
  const info = typeof reply === "string" ? { state: reply } : reply;
  $("bridge-state").textContent = info?.state ?? "unknown";
  $("bridge-error").textContent = info?.error ? neutralize(info.error, { max: 500 }) : "";
}

async function refreshBridge() {
  try {
    showBridge(await browser.runtime.sendMessage({ ns: "bridge", type: "status" }));
  } catch {
    showBridge(null);
  }
}

for (const [id, type] of [["bridge-connect", "reconnect"], ["bridge-disconnect", "disconnect"]]) {
  $(id).addEventListener("click", async () => {
    try {
      await browser.runtime.sendMessage({ ns: "bridge", type });
    } catch (e) {
      $("bridge-error").textContent = e.message;
    }
    refreshBridge();
  });
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (sender.id === browser.runtime.id && message?.ns === "bridge" && message.type === "statusChanged") {
    showBridge(message.status);
  }
  return undefined;
});

// ---- stored site permissions ----

const ACTION_NAMES = {
  "site.visit": "opening pages", "page.view": "reading", "page.pointer": "clicking", "page.keys": "typing",
  "page.attach": "uploading", "debug.console": "reading the console",
  "debug.network": "reading requests",
};

function describe(record) {
  const s = record.scope;
  let where = s.type === "netloc" ? s.netloc : `moving from ${s.fromDomain} to ${s.toDomain}`;
  if (record.action === "allow") {
    where = `${s.type === "netloc" ? `${ACTION_NAMES[s.permission] ?? s.permission} on ` : ""}${s.scheme}//${where}`;
  }
  const surface = record.surface === "bridge" ? "remote control" : "sidebar";
  const when = new Date(record.lastUsed ?? record.createdAt).toLocaleString();
  return {
    title: `${record.action === "allow" ? "Allow" : "Deny"}: ${neutralize(where, { max: 300 })}`,
    detail: `${record.action === "allow" ? surface : "everywhere"}, ${record.lastUsed ? "last used" : "added"} ${when}`,
  };
}

async function renderPermissions() {
  const records = await listPermissions();
  const items = records.map((record) => {
    const { title, detail } = describe(record);
    const item = document.createElement("li");
    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "untrusted";
    name.textContent = title;
    const small = document.createElement("div");
    small.className = "muted";
    small.textContent = detail;
    text.append(name, small);
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Revoke";
    button.addEventListener("click", () => revokePermission(record.id).then(renderPermissions));
    item.append(text, button);
    return item;
  });
  if (!items.length) {
    const empty = document.createElement("li");
    empty.className = "muted";
    empty.textContent = "No standing permissions.";
    items.push(empty);
  }
  $("grant-list").replaceChildren(...items);
  $("revoke-all").disabled = !records.length;
}

$("revoke-all").addEventListener("click", () => {
  if (window.confirm("Revoke all stored site permissions, including stored denials?")) {
    revokeAllPermissions().then(renderPermissions);
  }
});

// ---- block list ----

function fillBlocklist(stored) {
  let list = DEFAULT_BLOCKLIST;
  try {
    list = resolveBlocklist(stored);
  } catch {
    status(formStatus("blocklist"),
      "The stored list is damaged, so all web access is refused. Saving here replaces it with what you see (the defaults).", "error");
  }
  $("blocked").value = list.blocked.join("\n");
  $("alwaysAsk").value = list.alwaysAsk.join("\n");
}

document.querySelector('form[data-form="blocklist"]').addEventListener("submit", async (event) => {
  event.preventDefault();
  const blocked = parseEntryList($("blocked").value);
  const alwaysAsk = parseEntryList($("alwaysAsk").value);
  const invalid = [...blocked.invalid, ...alwaysAsk.invalid];
  // Saving a list without the bad lines would silently drop protection.
  if (invalid.length) {
    status(formStatus("blocklist"), `Not saved. Fix these lines: ${invalid.slice(0, 5).join(", ")}`, "error");
    return;
  }
  const next = { blocked: blocked.entries, alwaysAsk: alwaysAsk.entries };
  await setSettings({ blocklist: next });
  fillBlocklist(next);
  status(formStatus("blocklist"), "Saved.", "ok");
});

$("reset-blocklist").addEventListener("click", async () => {
  if (!window.confirm("Replace your lists with the defaults?")) return;
  await setSettings({ blocklist: null });
  fillBlocklist(null);
  status(formStatus("blocklist"), "Defaults restored.", "ok");
});

async function renderManaged() {
  try {
    const patterns = await getManagedPatterns();
    if (!patterns.length) return;
    $("managed-list").textContent = patterns.map((p) => neutralize(p)).join("\n");
  } catch (e) {
    $("managed-list").textContent = `The policy cannot be read, so all web access is refused: ${e.message}`;
  }
  $("managed").hidden = false;
}

// ---- access to all sites ----

async function checkAccess() {
  $("host-access").hidden = await browser.permissions.contains({ origins: ["<all_urls>"] });
}

$("grant-access").addEventListener("click", () => {
  // The request must start directly in the click, before any await.
  browser.permissions.request({ origins: ["<all_urls>"] }).then(
    (granted) => {
      status($("grant-status"), granted ? "Granted." : "Not granted.");
      checkAccess();
    },
    (e) => status($("grant-status"),
      `Firefox refused the request (${e.message}). Open about:addons, choose this extension and enable access under Permissions.`, "error"),
  );
});

// ---- start ----

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.permissions) renderPermissions();
});
// Keep the switches truthful if another view changes them; leave text being edited alone.
onSettingsChanged(fillToggles);

(async () => {
  const settings = await getSettings();
  for (const name of Object.keys(FORMS)) fill(settings, name);
  fillToggles(settings);
  fillBlocklist(settings.blocklist);
  await Promise.all([renderPermissions(), renderManaged(), checkAccess(), refreshBridge()]);
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
})().catch((e) => {
  $("load-error").textContent = `Settings could not be loaded: ${e.message}`;
  $("load-error").hidden = false;
});
