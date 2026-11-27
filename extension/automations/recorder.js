// SPDX-License-Identifier: AGPL-3.0-or-later
// Background side of workflow recording. The recording, including screenshots, only
// lives in memory.
//
// Runtime messages {ns:"recorder", type, ...}. Control types (extension pages only):
//   start {tabId?, url?}   pause   resume   stop   discard   note {text}
//   deleteStep {id}        status
//   save {}        -> {ok, draft}      (builds a prompt from the recording)
//   save {record}  -> {ok, shortcut}   (saves it and discards the recording)
// Replies are {ok:true, ...} or {ok:false, error}. Changes are broadcast as
// {ns:"recorder", type:"changed"}. Content scripts send only hello and step.

import { buildDraft, describeStep, sanitizeUrl } from "./recorder-draft.js";
import { saveShortcut } from "./shortcuts.js";
import "../content/sensitive-rules.js"; // the shared sensitive-field rules

const MAX_STEPS = 200;
const MAX_SCREENSHOTS = 40;
const SHOT_WIDTH = 1024;
const rules = globalThis.__rcRecorderRules;

const fresh = () => ({
  state: "idle", // idle | recording | paused | stopped
  autoPaused: false,
  tabIds: new Set(),
  lastUrls: new Map(),
  steps: [],
  notes: [],
  nextId: 1,
});
let rec = fresh();

const api = () => globalThis.browser;
const isLive = () => rec.state === "recording" || rec.state === "paused";

function changed() {
  api().runtime.sendMessage({ ns: "recorder", type: "changed" }).catch(() => {});
}

const clip = (text, max = 200) => String(text ?? "").slice(0, max);

/**
 * Rebuilds a step from a content-script message, applying the sensitive rules again so
 * that a value is dropped even if the page-side check missed it. Returns null if invalid.
 */
export function sanitizeStep(raw) {
  if (!raw || (raw.action !== "click" && raw.action !== "type")) return null;
  const source = raw.element ?? {};
  const element = {};
  for (const key of ["tag", "type", "role", "name", "id", "ariaLabel", "title", "placeholder",
    "autocomplete", "inputMode", "label", "text", "selector"]) {
    if (typeof source[key] === "string" && source[key]) element[key] = clip(source[key], key === "selector" ? 300 : 200);
  }
  if (typeof source.maxLength === "number") element.maxLength = source.maxLength;
  const isField = ["input", "textarea", "select"].includes(element.tag) || raw.action === "type";
  const sensitive = source.sensitive === true || (isField && rules.isSensitiveDescriptor(element));
  element.sensitive = sensitive;
  if (element.text && rules.looksSensitiveValue(element.text)) delete element.text;
  const step = { action: raw.action, element, url: sanitizeUrl(raw.url) };
  if (raw.action === "type") {
    step.fieldKey = clip(raw.fieldKey, 40);
    step.pending = raw.pending === true;
    const value = typeof raw.value === "string" ? raw.value.slice(0, 2000) : null;
    step.redacted = !step.pending &&
      (sensitive || raw.redacted === true || (value !== null && rules.looksSensitiveValue(value)));
    step.value = step.pending || step.redacted ? null : value;
    if (step.redacted) {
      element.sensitive = true;
      delete element.text;
    }
  } else if (raw.position && raw.viewport) {
    step.position = { x: Number(raw.position.x) || 0, y: Number(raw.position.y) || 0 };
    step.viewport = { width: Number(raw.viewport.width) || 0, height: Number(raw.viewport.height) || 0 };
  }
  return step;
}

function addStep(step) {
  if (rec.steps.length >= MAX_STEPS) return null;
  const full = { id: rec.nextId++, timestamp: Date.now(), ...step };
  if (rec.notes.length) full.narration = rec.notes.splice(0).join(" ");
  rec.steps.push(full);
  changed();
  return full;
}

async function frameHasSecret(tabId) {
  try {
    const results = await api().tabs.executeScript(tabId, {
      allFrames: true,
      matchAboutBlank: true,
      code: "typeof __rcRecorderHasSecret === 'function' && __rcRecorderHasSecret()",
    });
    return results.some(Boolean);
  } catch {
    return true; // when unsure, take no screenshot
  }
}

async function loadImage(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

/** Downscales and, for a click, marks the clicked point with a translucent circle. */
async function annotate(raw, click) {
  const image = await loadImage(`data:${raw.mimeType};base64,${raw.data}`);
  const scale = Math.min(1, SHOT_WIDTH / image.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  if (click?.viewport.width) {
    const ratio = canvas.width / click.viewport.width;
    const radius = Math.min(120, Math.max(40, Math.min(canvas.width, canvas.height) * 0.05));
    context.beginPath();
    context.arc(click.position.x * ratio, click.position.y * ratio, radius, 0, Math.PI * 2);
    context.fillStyle = "rgba(255, 140, 0, 0.35)";
    context.fill();
  }
  return { mimeType: "image/jpeg", data: canvas.toDataURL("image/jpeg", 0.6).split(",")[1] };
}

async function attachScreenshot(step, tabId, click) {
  const session = rec;
  if (session.steps.filter((s) => s.screenshot).length >= MAX_SCREENSHOTS) return;
  try {
    const tab = await api().tabs.get(tabId);
    if (!tab.active || (await frameHasSecret(tabId))) return;
    const { captureRaw } = await import("../tools/screenshot.js");
    const { withHidden } = await import("../safety/indicator-controller.js");
    // Agent overlays must not end up in the recording.
    const raw = await withHidden(tabId, () => captureRaw(tabId));
    // Check again: a secret may have appeared while capturing.
    if (await frameHasSecret(tabId)) return;
    const shot = await annotate(raw, click);
    if (rec === session && session.steps.includes(step)) {
      step.screenshot = shot;
      changed();
    }
  } catch (error) {
    console.warn("Recorder screenshot failed:", error?.message);
  }
}

function handleContentStep(raw, sender) {
  const step = sanitizeStep(raw);
  if (!step) return;
  step.tabId = sender.tab.id;
  if (sender.frameId) delete step.position; // frame coordinates do not map to the tab
  if (step.action === "type") {
    const index = rec.steps.findLastIndex((s) => s.tabId === step.tabId && s.fieldKey === step.fieldKey);
    const previous = rec.steps[index];
    // Update the open entry for this field; Enter then blur must not duplicate it.
    if (previous && (previous.pending || index === rec.steps.length - 1)) {
      if (step.pending) return;
      Object.assign(previous, step);
      changed();
      return;
    }
    addStep(step);
    return;
  }
  const added = addStep(step);
  if (added) attachScreenshot(added, step.tabId, added.position ? added : null);
}

async function inject(tabId) {
  try {
    for (const file of ["/content/sensitive-rules.js", "/content/recorder.js"]) {
      await api().tabs.executeScript(tabId, {
        file, allFrames: true, matchAboutBlank: true, runAt: "document_start",
      });
    }
    // Covers frames that already had the script from an earlier recording.
    await tell(tabId);
  } catch {
    // Restricted pages cannot be recorded.
  }
}

async function tell(tabId) {
  await api().tabs.sendMessage(tabId, {
    ns: "recorder", type: "setActive", active: rec.state === "recording" && rec.tabIds.has(tabId),
  }).catch(() => {});
}

async function setState(state, autoPaused = false) {
  const tabIds = [...rec.tabIds];
  rec.state = state;
  rec.autoPaused = autoPaused;
  if (state === "stopped") rec.tabIds.clear();
  await Promise.all(tabIds.map(tell));
  changed();
}

function onTabUpdated(tabId, info, tab) {
  if (!isLive() || !rec.tabIds.has(tabId)) return;
  const url = info.url ? sanitizeUrl(info.url) : null;
  if (url && /^https?:/.test(url) && rec.lastUrls.get(tabId) !== url) {
    rec.lastUrls.set(tabId, url);
    if (rec.state === "recording") addStep({ action: "navigate", url, tabId });
  }
  if (info.status === "loading" || info.status === "complete") {
    inject(tabId).then(() => {
      if (info.status !== "complete" || rec.state !== "recording") return;
      const last = rec.steps.at(-1);
      if (last?.action === "navigate" && last.tabId === tabId && !last.screenshot) {
        attachScreenshot(last, tabId, null);
      }
    });
  }
}

function onTabCreated(tab) {
  if (rec.state !== "recording" || !rec.tabIds.has(tab.openerTabId)) return;
  rec.tabIds.add(tab.id);
  addStep({ action: "create_tab", url: "", tabId: tab.id });
}

function onTabActivated({ tabId }) {
  if (rec.state === "recording" && !rec.tabIds.has(tabId)) setState("paused", true);
  else if (rec.state === "paused" && rec.autoPaused && rec.tabIds.has(tabId)) setState("recording");
}

function onTabRemoved(tabId) {
  if (!rec.tabIds.delete(tabId)) return;
  if (isLive() && rec.tabIds.size === 0) setState("stopped");
}

async function start({ tabId, url }) {
  if (isLive()) throw new Error("A recording is already in progress.");
  if (url && !/^https?:\/\//i.test(url)) throw new Error("Enter an http or https address.");
  let tab;
  if (url) tab = await api().tabs.create({ url, active: true });
  else if (Number.isInteger(tabId)) tab = await api().tabs.update(tabId, { active: true });
  else [tab] = await api().tabs.query({ active: true, lastFocusedWindow: true });
  const startUrl = url || tab?.url;
  if (!tab || !/^https?:\/\//i.test(startUrl)) throw new Error("Choose a normal web page to record.");
  await api().windows.update(tab.windowId, { focused: true }).catch(() => {});
  rec = fresh();
  rec.state = "recording";
  rec.tabIds.add(tab.id);
  const clean = sanitizeUrl(startUrl);
  rec.lastUrls.set(tab.id, clean);
  const first = addStep({ action: "navigate", url: clean, tabId: tab.id });
  await inject(tab.id);
  if (!url) attachScreenshot(first, tab.id, null);
}

function status() {
  return {
    state: rec.state,
    autoPaused: rec.autoPaused,
    pendingNote: rec.notes.join(" "),
    steps: rec.steps.map(({ screenshot, ...step }) => ({
      ...step, description: describeStep(step), hasScreenshot: Boolean(screenshot),
    })),
  };
}

async function control(message) {
  switch (message.type) {
    case "start":
      await start(message);
      break;
    case "pause":
      if (rec.state === "recording" || rec.autoPaused) await setState("paused");
      break;
    case "resume": {
      if (rec.state !== "paused") break;
      await setState("recording");
      const [tabId] = rec.tabIds;
      const [active] = await api().tabs.query({ active: true, lastFocusedWindow: true });
      // Bring a recorded tab forward so that resuming has a visible effect.
      if (tabId !== undefined && !rec.tabIds.has(active?.id)) {
        await api().tabs.update(tabId, { active: true }).catch(() => {});
      }
      break;
    }
    case "stop":
      if (isLive()) {
        await Promise.all([...rec.tabIds].map((id) =>
          api().tabs.sendMessage(id, { ns: "recorder", type: "setActive", active: false }).catch(() => {})));
        // Let the final field values arrive before closing the recording.
        await new Promise((resolve) => setTimeout(resolve, 150));
        await setState("stopped");
      }
      break;
    case "discard":
      await setState("stopped");
      rec = fresh();
      changed();
      break;
    case "note": {
      const text = clip(message.text, 1000).trim();
      if (text && rec.state !== "idle") {
        rec.notes.push(text);
        changed();
      }
      break;
    }
    case "deleteStep":
      rec.steps = rec.steps.filter((s) => s.id !== message.id);
      changed();
      break;
    case "status":
      break;
    case "save": {
      if (message.record) {
        const shortcut = await saveShortcut(message.record);
        await setState("stopped");
        rec = fresh();
        changed();
        return { shortcut };
      }
      if (isLive()) await control({ type: "stop" });
      if (!rec.steps.length) throw new Error("There is nothing recorded to save.");
      const { getSettings } = await import("../lib/settings.js");
      return { draft: await buildDraft(rec.steps, rec.notes.join(" "), await getSettings()) };
    }
    default:
      throw new Error("Unknown recorder request.");
  }
  return status();
}

export function initRecorder({ isExtensionPage }) {
  const browser = api();
  browser.runtime.onMessage.addListener((message, sender) => {
    if (message?.ns !== "recorder" || sender?.id !== browser.runtime.id) return undefined;
    if (message.type === "hello") {
      return sender.tab
        ? Promise.resolve({ active: rec.state === "recording" && rec.tabIds.has(sender.tab.id) })
        : undefined;
    }
    if (message.type === "step") {
      // While stopping, the state is still live, so final values are accepted.
      if (sender.tab && rec.tabIds.has(sender.tab.id) && isLive()) {
        handleContentStep(message.step, sender);
      }
      return undefined;
    }
    if (message.type === "changed" || !isExtensionPage(sender)) return undefined;
    return control(message).then(
      (result) => ({ ok: true, ...result }),
      (error) => ({ ok: false, error: error.message }),
    );
  });
  browser.tabs.onUpdated.addListener(onTabUpdated);
  browser.tabs.onCreated.addListener(onTabCreated);
  browser.tabs.onActivated.addListener(onTabActivated);
  browser.tabs.onRemoved.addListener(onTabRemoved);
}
