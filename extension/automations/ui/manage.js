// SPDX-License-Identifier: AGPL-3.0-or-later
// Management page. Stored text is treated as untrusted: it is only ever set as text.
//
// Deep links: #shortcuts, #tasks, #logs, #record, #edit?id=..,
// #new?prompt=..&command=..&url=..&title=.., #schedule?prompt=..

import {
  STORAGE_KEY, deleteShortcut, exportShortcuts, findShortcut, importShortcuts, listShortcuts,
  patchShortcut, saveShortcut, suggestCommand,
} from "../shortcuts.js";
import { LOG_KEY, clearLogs, exportLogs, listLogs, taskStats } from "../logs.js";
import { computeNextRun, describeSchedule } from "../schedule-time.js";

const $ = (id) => document.getElementById(id);
const form = $("editor");
const VIEWS = ["shortcuts", "edit", "tasks", "logs", "record"];
let view = "shortcuts";
let editingId = null;
let editingRecording = false;

function el(tag, text, attributes = {}) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function button(label, onClick, className) {
  const node = el("button", label, { type: "button" });
  if (className) node.className = className;
  node.addEventListener("click", () => guard(onClick));
  return node;
}

function say(text, isError = false) {
  $("message").textContent = text;
  $("message").classList.toggle("error", isError);
}

async function guard(fn) {
  try {
    await fn();
  } catch (error) {
    say(error.message, true);
  }
}

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = el("a", null, { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const when = (time) => (time ? new Date(time).toLocaleString() : "never");
const isScheduled = (r) => r.repeatType && r.repeatType !== "none";
const label = (r) => r.title || (r.command ? `/${r.command}` : r.prompt.slice(0, 60));

async function remove(record) {
  if (!confirm(`Delete "${label(record)}"?`)) return;
  await deleteShortcut(record.id);
  await render();
}

async function testRun(record) {
  if (record.skipPermissions &&
      !confirm("This task runs without permission prompts. Start the test run?")) return;
  const reply = await browser.runtime.sendMessage({ ns: "automations", type: "testRun", id: record.id });
  if (!reply?.ok) throw new Error(reply?.error ?? "The background did not answer.");
  say("Test run started. See Run logs for the result.");
}

async function renderShortcuts() {
  const query = $("search").value.trim().toLowerCase();
  const records = (await listShortcuts()).filter((r) =>
    !query || [r.title, r.command, r.prompt, r.url].some((v) => v?.toLowerCase().includes(query)));
  const items = records.map((r) => {
    const item = el("li");
    item.append(el("h3", label(r) + (r.title && r.command ? ` (/${r.command})` : "")));
    item.append(el("div", r.prompt.slice(0, 200)));
    item.append(el("div", `Used ${r.usageCount ?? 0} times. ${describeSchedule(r)}`, { class: "hint" }));
    if (r.skipPermissions) item.append(el("div", "Runs without permission prompts", { class: "warning" }));
    const actions = el("div", null, { class: "toolbar" });
    actions.append(
      button("Edit", () => { location.hash = `edit?id=${encodeURIComponent(r.id)}`; }),
      button("Test run", () => testRun(r)),
      button("Delete", () => remove(r), "danger"),
    );
    item.append(actions);
    return item;
  });
  $("shortcut-list").replaceChildren(...(items.length ? items : [el("li", "No shortcuts.")]));
}

async function renderTasks() {
  const [records, logs] = await Promise.all([listShortcuts(), listLogs()]);
  const items = records.filter(isScheduled).map((r) => {
    const stats = taskStats(logs, r.id);
    const item = el("li");
    item.append(el("h3", label(r)));
    item.append(el("div", describeSchedule(r)));
    const next = r.enabled === false ? "disabled" : r.nextRun ? when(r.nextRun) : "no further runs";
    item.append(el("div", `Next run: ${next}`));
    const average = stats.averageDuration === null ? "n/a" : `${Math.round(stats.averageDuration / 1000)} s`;
    item.append(el("div", `Runs: ${stats.total}, successful: ${stats.successful}, failed: ${stats.failed}, ` +
      `average: ${average}, last: ${when(stats.lastRun)}`, { class: "hint" }));
    if (r.skipPermissions) item.append(el("div", "Runs without permission prompts", { class: "warning" }));
    const actions = el("div", null, { class: "toolbar" });
    actions.append(
      button(r.enabled === false ? "Enable" : "Disable", async () => {
        if (r.enabled === false) {
          if (!computeNextRun(r)) throw new Error("This time has passed. Edit the schedule first.");
          if (!confirm(`Enable this task? It will run on its own.\n\n${r.prompt.slice(0, 800)}`)) return;
        }
        await saveShortcut({ id: r.id, enabled: r.enabled === false });
        await render();
      }),
      button("Test run", () => testRun(r)),
      button("Logs", () => { location.hash = `logs?task=${encodeURIComponent(r.id)}`; }),
      button("Edit", () => { location.hash = `edit?id=${encodeURIComponent(r.id)}`; }),
      button("Delete", () => remove(r), "danger"),
    );
    item.append(actions);
    return item;
  });
  $("task-list").replaceChildren(...(items.length ? items : [el("li", "No scheduled tasks.")]));
}

function messageText(message) {
  if (typeof message === "string") return message;
  const parts = [];
  const content = message?.content;
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) parts.push(block?.text ?? `[${block?.type ?? "block"}]`);
  }
  for (const call of message?.tool_calls ?? []) {
    parts.push(`[tool call] ${call.function?.name ?? ""} ${call.function?.arguments ?? ""}`);
  }
  return `${message?.role ?? "message"}: ${parts.join("\n") || JSON.stringify(message)}`;
}

async function renderLogs(selected) {
  const all = await listLogs();
  const filter = $("log-filter");
  const current = selected ?? filter.value;
  const names = new Map(all.map((l) => [l.taskId, l.taskName]));
  filter.replaceChildren(el("option", "All tasks", { value: "" }),
    ...[...names].map(([id, name]) => el("option", name, { value: id })));
  filter.value = names.has(current) ? current : "";
  const open = new Set([...$("log-list").querySelectorAll("details[open]")].map((d) => d.dataset.id));
  const items = all.filter((l) => !filter.value || l.taskId === filter.value).map((log) => {
    const item = el("li");
    item.append(el("h3", `${log.taskName}: ${log.status}`));
    const duration = typeof log.duration === "number" ? `, ${Math.round(log.duration / 1000)} s` : "";
    item.append(el("div", `${when(log.timestamp)}${duration}${log.url ? `, ${log.url}` : ""}`, { class: "hint" }));
    if (log.error) item.append(el("div", log.error, { class: "warning" }));
    const details = el("details");
    details.dataset.id = log.id;
    details.open = open.has(log.id);
    details.append(el("summary", "Prompt and transcript"), el("pre", log.prompt ?? ""),
      el("pre", (log.messages ?? []).map(messageText).join("\n\n")));
    item.append(details);
    return item;
  });
  $("log-list").replaceChildren(...(items.length ? items : [el("li", "No runs yet.")]));
}

function updateScheduleFields() {
  const type = form.elements.repeatType.value;
  for (const node of form.querySelectorAll("[data-for]")) {
    node.hidden = !node.dataset.for.split(" ").includes(type);
  }
}

function openEditor(values, heading) {
  form.reset();
  $("edit-heading").textContent = heading;
  for (const name of ["title", "command", "prompt", "url", "model", "repeatType", "specificDate",
    "specificTime", "dayOfWeek", "dayOfMonth", "monthAndDay"]) {
    if (values[name] !== undefined && values[name] !== null) form.elements[name].value = values[name];
  }
  form.elements.enabled.checked = values.enabled !== false;
  form.elements.skipPermissions.checked = values.skipPermissions === true;
  updateScheduleFields();
}

async function recorderCall(type, extra = {}) {
  const reply = await browser.runtime.sendMessage({ ns: "recorder", type, ...extra });
  if (!reply?.ok) throw new Error(reply?.error ?? "The background did not answer.");
  return reply;
}

async function fillTabPicker() {
  const tabs = (await browser.tabs.query({})).filter((t) => !t.incognito && /^https?:/.test(t.url ?? ""));
  tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  $("record-tab").replaceChildren(...tabs.map((t) =>
    el("option", (t.title || t.url).slice(0, 100), { value: String(t.id) })));
}

async function renderRecorder() {
  const state = await recorderCall("status");
  const idle = state.state === "idle";
  $("record-setup").hidden = !idle;
  $("record-controls").hidden = idle;
  if (idle) {
    await fillTabPicker();
    return;
  }
  $("record-state").textContent = state.state === "paused" && state.autoPaused
    ? "Paused because you switched to a tab that is not being recorded."
    : `Status: ${state.state}. ${state.steps.length} step(s).`;
  $("record-pause").disabled = state.state !== "recording" && !state.autoPaused;
  $("record-resume").disabled = state.state !== "paused";
  $("record-stop").disabled = state.state === "stopped";
  $("pending-note").textContent = state.pendingNote ? `Note for the next step: ${state.pendingNote}` : "";
  $("step-list").replaceChildren(...state.steps.map((step) => {
    const item = el("li", step.description + (step.pending ? " (pending)" : ""));
    if (step.narration) item.append(el("div", `Note: ${step.narration}`, { class: "hint" }));
    item.append(" ", button("Delete step", async () => {
      await recorderCall("deleteStep", { id: step.id });
      await renderRecorder();
    }));
    return item;
  }));
}

function route() {
  const [name, query = ""] = location.hash.slice(1).split("?");
  const params = new URLSearchParams(query);
  say("");
  editingId = null;
  editingRecording = false;
  view = VIEWS.includes(name) ? name : "shortcuts";
  if (name === "new" || name === "schedule") view = "edit";
  guard(async () => {
    if (name === "new" || name === "schedule") {
      const values = Object.fromEntries(["title", "command", "prompt", "url", "model"]
        .map((k) => [k, params.get(k) ?? undefined]));
      values.command ??= suggestCommand(values.title ?? values.prompt);
      if (name === "schedule") values.repeatType = "daily";
      openEditor(values, name === "schedule" ? "New scheduled task" : "New shortcut");
    } else if (name === "edit") {
      const record = findShortcut(await listShortcuts(), params.get("id"));
      if (!record) {
        location.hash = "shortcuts";
        return;
      }
      editingId = record.id;
      openEditor(record, "Edit shortcut");
    }
    show();
    await render(params);
  });
}

function show() {
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== view;
  for (const link of document.querySelectorAll("nav a")) {
    if (link.hash === `#${view}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

async function render(params) {
  if (view === "shortcuts") await renderShortcuts();
  if (view === "tasks") await renderTasks();
  if (view === "logs") await renderLogs(params?.get("task") ?? undefined);
  if (view === "record") await renderRecorder();
}

$("search").addEventListener("input", () => guard(renderShortcuts));
$("new-shortcut").addEventListener("click", () => { location.hash = "new"; });
$("new-task").addEventListener("click", () => { location.hash = "schedule"; });
$("cancel-edit").addEventListener("click", () => {
  location.hash = editingRecording ? "record" : "shortcuts";
  if (editingRecording) route();
});
form.elements.repeatType.addEventListener("change", updateScheduleFields);

form.addEventListener("submit", (event) => {
  event.preventDefault();
  guard(async () => {
    const f = form.elements;
    const record = {};
    for (const name of ["title", "command", "prompt", "url", "model", "repeatType", "specificDate",
      "specificTime", "dayOfWeek", "dayOfMonth", "monthAndDay"]) {
      record[name] = f[name].value;
    }
    record.dayOfWeek = Number(record.dayOfWeek);
    record.dayOfMonth = Number(record.dayOfMonth);
    record.enabled = f.enabled.checked;
    record.skipPermissions = f.skipPermissions.checked;
    if (editingId) record.id = editingId;
    const existing = editingId ? findShortcut(await listShortcuts(), editingId) : null;
    if (record.skipPermissions && !existing?.skipPermissions &&
        !confirm("Allow this shortcut to act on websites without asking you?")) return;
    if (editingRecording) await recorderCall("save", { record });
    else await saveShortcut(record);
    location.hash = record.repeatType === "none" ? "shortcuts" : "tasks";
  });
});

$("export").addEventListener("click", () =>
  guard(async () => download("shortcuts.json", await exportShortcuts())));

$("import").addEventListener("change", (event) => guard(async () => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file) return;
  if (file.size > 2_000_000) throw new Error("The import file is too large.");
  const result = await importShortcuts(await file.text());
  await renderShortcuts();
  const problems = result.rejected.map((r) => `entry ${r.index + 1}: ${r.reason}`).join(" ");
  say(`Imported ${result.imported}. Imported schedules are disabled until you enable them. ${problems}`,
    result.rejected.length > 0);
}));

$("log-filter").addEventListener("change", () => guard(() => renderLogs()));
$("export-logs").addEventListener("click", () =>
  guard(async () => download("run-logs.json", await exportLogs($("log-filter").value || undefined))));
$("clear-logs").addEventListener("click", () => guard(async () => {
  if (!confirm("Delete the shown run logs?")) return;
  await clearLogs($("log-filter").value || undefined);
  await renderLogs("");
}));

$("record-start").addEventListener("click", () => guard(async () => {
  const url = $("record-url").value.trim();
  const tabId = Number($("record-tab").value) || undefined;
  if (!url && !tabId) throw new Error("Choose a tab or enter an address.");
  await recorderCall("start", url ? { url } : { tabId });
  say("");
  await renderRecorder();
}));
for (const type of ["pause", "resume", "stop"]) {
  $(`record-${type}`).addEventListener("click", () => guard(async () => {
    await recorderCall(type);
    await renderRecorder();
  }));
}
$("record-discard").addEventListener("click", () => guard(async () => {
  if (!confirm("Discard this recording?")) return;
  await recorderCall("discard");
  await renderRecorder();
}));
$("record-save").addEventListener("click", () => guard(async () => {
  $("record-save").disabled = true;
  try {
    say("Writing a prompt from your recording...");
    const { draft } = await recorderCall("save");
    view = "edit";
    editingId = null;
    editingRecording = true;
    openEditor(draft, "Save recording as shortcut");
    show();
    say(draft.warning ?? "Review the prompt before saving.", Boolean(draft.warning));
  } finally {
    $("record-save").disabled = false;
  }
}));
$("note-form").addEventListener("submit", (event) => {
  event.preventDefault();
  guard(async () => {
    await recorderCall("note", { text: $("note").value });
    $("note").value = "";
    await renderRecorder();
  });
});

browser.runtime.onMessage.addListener((message) => {
  if (message?.ns === "recorder" && message.type === "changed" && view === "record") guard(renderRecorder);
});
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || view === "edit" || view === "record") return;
  if (changes[STORAGE_KEY] || changes[LOG_KEY]) guard(() => render());
});
addEventListener("hashchange", route);
route();
