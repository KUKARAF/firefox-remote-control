// SPDX-License-Identifier: AGPL-3.0-or-later
// The sidebar is only a view of the chat session held by agent/service.js.

import { getSettings, onSettingsChanged } from "../lib/settings.js";
import { listShortcuts, saveShortcut, suggestCommand } from "../automations/shortcuts.js";
import { renderMarkdown } from "./markdown.js";
import { readImage } from "./attachments.js";
import { renderPromptCard } from "./prompt-card.js";

const $ = (id) => document.getElementById(id);
const CONSENT_KEY = "chatConsent";
const ALL_SITES = { origins: ["<all_urls>"] };

let port = null;
let windowId = null;
let running = false;
let sending = false;
let mode = "confirm_each";
let card = null;
let cardId = null;
let attachments = [];
const items = new Map(); // id -> {item, node}
const dirtyMarkdown = new Set();

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, onClick, className) {
  const b = el("button", label, className);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function showError(message) {
  $("error-text").textContent = message;
  $("banner-error").hidden = !message;
}

function post(message) {
  try {
    port.postMessage(message);
  } catch {
    showError("Lost the connection to the extension. Reopen the sidebar.");
  }
}

const dataUrl = (image) => `data:${image.mimeType};base64,${image.data}`;

function thumbnails(images) {
  const box = el("div", undefined, "thumbs");
  for (const image of images || []) {
    const img = el("img");
    img.alt = "Image";
    img.src = dataUrl(image);
    img.addEventListener("click", () => {
      $("lightbox-image").src = img.src;
      $("lightbox").hidden = false;
    });
    box.append(img);
  }
  return box;
}

// ---------------------------------------------------------------- message list

const list = $("messages");
const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 60;
const scrollDown = () => { list.scrollTop = list.scrollHeight; };

function paint(entry) {
  const { item, node } = entry;
  if (item.kind === "user") {
    node.className = "item user";
    node.textContent = "";
    node.append(el("div", item.text, "text"), thumbnails(item.images));
    if (item.text && !item.text.startsWith("/")) {
      const actions = el("div", undefined, "message-actions");
      actions.append(button("Save as shortcut", () => openShortcutDialog(item.text), "link"));
      node.append(actions);
    }
  } else if (item.kind === "assistant") {
    node.className = "item assistant";
    renderMarkdown(item.text, node);
  } else if (item.kind === "notice") {
    node.className = `item notice ${item.level || ""}`;
    node.textContent = "";
    node.append(el("span", item.text));
    if (item.detail) {
      const details = el("details");
      details.append(el("summary", "Show summary"), el("div", item.detail));
      node.append(details);
    }
    if (item.canRetry) node.append(" ", button("Retry", () => post({ type: "retry" }), "retry"));
  } else if (item.kind === "tool") {
    const open = node.querySelector("details")?.open;
    node.className = `tool ${item.status}`;
    node.textContent = "";
    const details = el("details");
    details.open = Boolean(open);
    details.append(el("summary", item.label), el("pre", item.input));
    if (item.output) details.append(el("pre", item.output));
    node.append(details);
    if (item.batch) {
      const batch = el("ul", undefined, "batch");
      for (const step of item.batch) batch.append(el("li", step.label, step.status));
      node.append(batch);
    }
    if (item.images?.length) node.append(thumbnails(item.images));
    updateTimeline(node.parentElement);
  }
}

function updateTimeline(group) {
  if (!group?.classList.contains("timeline")) return;
  const tools = group.querySelectorAll(":scope > .tool");
  const failed = group.querySelectorAll(":scope > .tool.error").length;
  group.querySelector(":scope > summary").textContent =
    `${tools.length} action${tools.length === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}`;
}

function addItem(item) {
  const stick = nearBottom() || item.kind === "user";
  const node = el("div");
  const entry = { item, node };
  items.set(item.id, entry);
  if (item.kind === "tool") {
    let group = list.lastElementChild;
    if (!group?.classList.contains("timeline")) {
      group = el("details", undefined, "timeline");
      group.open = true;
      group.append(el("summary"));
      list.append(group);
    }
    group.append(node);
  } else list.append(node);
  paint(entry);
  if (stick) scrollDown();
}

function schedulePaint(entry) {
  if (!dirtyMarkdown.size) {
    requestAnimationFrame(() => {
      const stick = nearBottom();
      for (const e of dirtyMarkdown) paint(e);
      dirtyMarkdown.clear();
      if (stick) scrollDown();
    });
  }
  dirtyMarkdown.add(entry);
}

function removeItem(id) {
  const entry = items.get(id);
  if (!entry) return;
  const parent = entry.node.parentElement;
  entry.node.remove();
  items.delete(id);
  if (parent?.classList.contains("timeline")) {
    if (!parent.querySelector(".tool")) parent.remove();
    else updateTimeline(parent);
  }
}

function resetItems(next) {
  items.clear();
  for (const child of [...list.children]) if (child.id !== "empty") child.remove();
  for (const item of next) addItem(item);
  scrollDown();
}

// ---------------------------------------------------------------- status

function setRunning(value) {
  running = value;
  $("stop").hidden = !value;
  $("send").hidden = value;
  $("new-chat").title = value ? "Stop and start a new chat" : "Start a new chat";
  for (const b of list.querySelectorAll(".retry")) b.hidden = value;
}

function setStatus(text) {
  $("status").hidden = !text;
  $("status-text").textContent = text || "";
}

function setContext(context) {
  const node = $("context");
  node.hidden = !context?.used;
  if (node.hidden) return;
  node.textContent = `Context ${Math.min(100, Math.round((context.used / context.window) * 100))}%`;
  node.className = `link ${context.level}`;
}

function setMode(value) {
  mode = value;
  $("mode").value = value;
  $("mode").classList.toggle("skip", value === "no_prompts");
}

function setPrompt(request) {
  const root = $("prompt");
  if (!request) {
    card = null;
    cardId = null;
    root.hidden = true;
    root.textContent = "";
    return;
  }
  if (request.id === cardId) return;
  cardId = request.id;
  card = renderPromptCard(root, request, (allowed, duration) => {
    post({ type: "permission_answer", id: request.id, allowed, duration });
  }, () => browser.runtime.openOptionsPage());
  root.hidden = false;
  // Take focus only when that cannot interrupt a message being written.
  if (!$("input").value) root.focus();
}

// ---------------------------------------------------------------- models

function setModels(models, current, error) {
  const select = $("model");
  select.textContent = "";
  const all = [...models];
  if (current && !all.includes(current)) all.unshift(current);
  if (!current) all.unshift("");
  for (const id of all) {
    const option = el("option", id || "Choose a model");
    option.value = id;
    select.append(option);
  }
  select.value = current || "";
  select.title = error ? `Could not load the model list: ${error}` : "Model";
}

// ---------------------------------------------------------------- port

function onMessage(message) {
  switch (message.type) {
    case "state": {
      const state = message.state;
      sending = false;
      resetItems(state.items);
      setRunning(state.running);
      setStatus(state.status);
      setMode(state.mode);
      setContext(state.context);
      cardId = null;
      setPrompt(state.prompt);
      $("banner-config").hidden = state.configured;
      if ($("model").value !== state.model) setModels([], state.model);
      post({ type: "models" });
      break;
    }
    case "item_add": addItem(message.item); break;
    case "item_update": {
      const entry = items.get(message.id);
      if (!entry) break;
      Object.assign(entry.item, message.patch);
      if (entry.item.kind === "assistant") schedulePaint(entry);
      else {
        const stick = nearBottom();
        paint(entry);
        if (stick) scrollDown();
      }
      break;
    }
    case "item_remove": removeItem(message.id); break;
    case "running": setRunning(message.running); break;
    case "status": setStatus(message.text); break;
    case "context": setContext(message.context); break;
    case "prompt": setPrompt(message.request); break;
    case "models": setModels(message.models, message.current, message.error); break;
    case "attachment": addAttachment(message.image); break;
    case "accepted":
      sending = false;
      $("input").value = "";
      attachments = [];
      renderPreviews();
      break;
    case "suggested_name":
      if (message.name && !$("shortcut-command").value && message.requestId === shortcutRequest) {
        $("shortcut-command").value = message.name;
      }
      break;
    case "error":
      if (message.for === "send" || message.for === "compact") sending = false;
      showError(message.message);
      break;
  }
}

function connect() {
  port = browser.runtime.connect({ name: "sidebar" });
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    sending = false;
    setTimeout(connect, 1000);
  });
  post({ type: "init", windowId });
}

// ---------------------------------------------------------------- attachments

function renderPreviews() {
  const box = $("previews");
  box.textContent = "";
  attachments.forEach((image, index) => {
    const wrap = el("div", undefined, "preview");
    const img = el("img");
    img.alt = image.name;
    img.src = dataUrl(image);
    const remove = button("×", () => {
      attachments.splice(index, 1);
      renderPreviews();
    });
    remove.setAttribute("aria-label", `Remove ${image.name}`);
    wrap.append(img, remove);
    box.append(wrap);
  });
}

function addAttachment(image) {
  if (attachments.length >= 10) return showError("At most 10 images can be attached to one message.");
  attachments.push(image);
  renderPreviews();
}

async function addFiles(files) {
  for (const file of files) {
    try {
      addAttachment(await readImage(file));
    } catch (e) {
      showError(`${file.name || "Image"}: ${e.message}`);
    }
  }
}

// ---------------------------------------------------------------- slash menu

const openManage = (hash = "") =>
  browser.tabs.create({ url: browser.runtime.getURL("automations/ui/manage.html") + hash });
let menu = [];
let menuIndex = 0;
let menuVersion = 0;

function closeMenu() {
  menuVersion++;
  menu = [];
  $("slash-menu").hidden = true;
}

function paintMenu() {
  const box = $("slash-menu");
  box.textContent = "";
  menu.forEach((entry, i) => {
    const li = el("li", entry.label);
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", String(i === menuIndex));
    li.append(el("small", entry.hint));
    li.addEventListener("mousedown", (event) => {
      event.preventDefault();
      choose(i);
    });
    box.append(li);
  });
  box.hidden = !menu.length;
  box.children[menuIndex]?.scrollIntoView({ block: "nearest" });
}

function fill(text) {
  $("input").value = text;
  $("input").focus();
}

async function updateMenu() {
  const match = /^\/([A-Za-z0-9_-]*)$/.exec($("input").value);
  if (!match) return closeMenu();
  const version = ++menuVersion;
  const shortcuts = await listShortcuts().catch(() => []);
  if (version !== menuVersion) return;
  const query = match[1].toLowerCase();
  const entries = [
    { name: "compact", label: "/compact", hint: "Summarise the conversation to free context", run: () => { fill(""); post({ type: "compact" }); } },
    ...shortcuts.map((s) => ({
      name: (s.command || s.title || s.prompt).toLowerCase(),
      label: s.command ? `/${s.command}` : s.title || s.prompt.slice(0, 30),
      hint: s.prompt.slice(0, 80),
      run: () => fill(s.command ? `/${s.command} ` : s.prompt),
    })),
    { name: "record", label: "Record workflow", hint: "Opens the recorder", run: () => { fill(""); openManage("#record"); } },
    { name: "schedule", label: "Schedule task", hint: "Opens the task editor", run: () => { fill(""); openManage("#schedule"); } },
  ];
  menu = entries.filter((e) => e.name.includes(query));
  menuIndex = 0;
  paintMenu();
}

function choose(index) {
  const entry = menu[index];
  closeMenu();
  entry?.run();
}

// ---------------------------------------------------------------- save as shortcut

let shortcutRequest = 0;

function openShortcutDialog(prompt) {
  $("shortcut-prompt").value = prompt;
  $("shortcut-command").value = "";
  $("shortcut-command").placeholder = suggestCommand(prompt) || "my-shortcut";
  $("shortcut-error").textContent = "";
  $("shortcut-dialog").hidden = false;
  $("shortcut-command").focus();
  post({ type: "suggest_name", text: prompt, requestId: ++shortcutRequest });
}

async function submitShortcut(event) {
  event.preventDefault();
  const prompt = $("shortcut-prompt").value.trim();
  const command = $("shortcut-command").value.trim() || suggestCommand(prompt);
  try {
    const [tab] = await browser.tabs.query({ active: true, windowId });
    const url = /^https?:/i.test(tab?.url || "") ? tab.url : "";
    await saveShortcut({ command, prompt, url });
    $("shortcut-dialog").hidden = true;
  } catch (e) {
    $("shortcut-error").textContent = e.message;
  }
}

// ---------------------------------------------------------------- sending

function send() {
  const text = $("input").value.trim();
  if (running || sending || (!text && !attachments.length)) return;
  closeMenu();
  showError("");
  sending = true;
  post({ type: "send", text, images: attachments });
}

async function refreshHostAccess() {
  $("banner-host").hidden = await browser.permissions.contains(ALL_SITES);
}

function bindEvents() {
  $("send").addEventListener("click", send);
  $("stop").addEventListener("click", () => post({ type: "stop" }));
  $("new-chat").addEventListener("click", () => {
    showError("");
    post({ type: "new_chat" });
  });
  $("context").addEventListener("click", () => { if (!running) post({ type: "compact" }); });
  $("open-options").addEventListener("click", () => browser.runtime.openOptionsPage());
  $("configure").addEventListener("click", () => browser.runtime.openOptionsPage());
  $("open-manage").addEventListener("click", () => openManage());
  $("dismiss-error").addEventListener("click", () => showError(""));
  $("model").addEventListener("change", () => post({ type: "set_model", model: $("model").value }));
  $("model").addEventListener("focus", () => { if ($("model").options.length < 2) post({ type: "models" }); });

  $("mode").addEventListener("change", () => {
    const value = $("mode").value;
    if (value === "no_prompts") {
      setMode(mode); // unchanged until confirmed
      $("skip-warning").hidden = false;
      $("skip-cancel").focus();
    } else {
      setMode(value);
      post({ type: "set_mode", mode: value });
    }
  });
  $("skip-cancel").addEventListener("click", () => { $("skip-warning").hidden = true; });
  $("skip-confirm").addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    $("skip-warning").hidden = true;
    setMode("no_prompts");
    post({ type: "set_mode", mode: "no_prompts" });
  });

  $("input").addEventListener("input", updateMenu);
  $("input").addEventListener("blur", closeMenu);
  $("input").addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (menu.length) {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (step) {
        menuIndex = (menuIndex + step + menu.length) % menu.length;
        paintMenu();
      } else if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) choose(menuIndex);
      else if (event.key === "Escape") closeMenu();
      else return;
      event.preventDefault();
      event.stopPropagation();
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      send();
    }
  });

  document.addEventListener("keydown", (event) => {
    const overlay = [...document.querySelectorAll(".overlay")].find((o) => !o.hidden);
    if (overlay) {
      if (event.key === "Escape" && overlay.id !== "consent") overlay.hidden = true;
      return;
    }
    if (card?.handleKey(event)) event.preventDefault();
  });

  $("attach").addEventListener("click", () => $("file").click());
  $("file").addEventListener("change", () => {
    addFiles([...$("file").files]);
    $("file").value = "";
  });
  $("screenshot").addEventListener("click", () => post({ type: "screenshot" }));
  $("input").addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.files || [])];
    if (!files.length) return;
    event.preventDefault();
    addFiles(files);
  });
  // Without these handlers a dropped file would replace the sidebar document.
  document.addEventListener("dragover", (event) => {
    event.preventDefault();
    $("composer").classList.toggle("dragging", event.dataTransfer.types.includes("Files"));
  });
  document.addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) $("composer").classList.remove("dragging");
  });
  document.addEventListener("drop", (event) => {
    event.preventDefault();
    $("composer").classList.remove("dragging");
    addFiles([...event.dataTransfer.files]);
  });

  list.addEventListener("click", (event) => {
    const anchor = event.target.closest("a[href]");
    if (!anchor || !/^https?:/i.test(anchor.href)) return;
    event.preventDefault();
    browser.tabs.create({ url: anchor.href });
  });

  $("lightbox").addEventListener("click", () => { $("lightbox").hidden = true; });
  $("shortcut-form").addEventListener("submit", submitShortcut);
  $("shortcut-cancel").addEventListener("click", () => { $("shortcut-dialog").hidden = true; });
  $("shortcut-more").addEventListener("click", () => {
    const query = new URLSearchParams({ prompt: $("shortcut-prompt").value });
    const command = $("shortcut-command").value.trim();
    if (command) query.set("command", command);
    $("shortcut-dialog").hidden = true;
    openManage(`#new?${query}`);
  });

  // permissions.request must be the first call in the click handler.
  $("grant-host").addEventListener("click", () => {
    browser.permissions.request(ALL_SITES).then(refreshHostAccess, () => {
      showError("Open the add-ons manager, select this extension and allow access to all websites.");
    });
  });
  browser.permissions.onAdded?.addListener(refreshHostAccess);
  browser.permissions.onRemoved?.addListener(refreshHostAccess);

  $("accept-consent").addEventListener("click", async (event) => {
    if (!event.isTrusted) return;
    await browser.storage.local.set({ [CONSENT_KEY]: { acceptedAt: Date.now() } });
    $("consent").hidden = true;
  });

  onSettingsChanged(async () => {
    const settings = await getSettings();
    $("banner-config").hidden = Boolean(settings.litellmUrl);
    post({ type: "models" });
  });
}

async function start() {
  bindEvents();
  const stored = await browser.storage.local.get(CONSENT_KEY);
  $("consent").hidden = Boolean(stored[CONSENT_KEY]);
  refreshHostAccess().catch(() => {});
  windowId = (await browser.windows.getCurrent()).id;
  connect();
}

start().catch((e) => showError(e.message));
