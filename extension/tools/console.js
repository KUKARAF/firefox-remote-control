// SPDX-License-Identifier: AGPL-3.0-or-later
// read_console_messages and the background side of console capture.

import { ToolError } from "../lib/errors.js";

export const MAX_ENTRIES = 2000; // per tab: hours of ordinary logging, a few MB at worst
const MAX_OUTPUT = 32000; // about 8k tokens per read
const MAX_PATTERN = 300; // room for many search words
const MAX_ALTERNATIVES = 16; // bounds the matching work per message
const DEFAULT_LIMIT = 75; // a screenful or two; the caller can ask for more
const MAX_TEXT = 4000; // keeps one dumped object from filling the whole output
const MAX_STACK = 2000; // the innermost frames, which come first, are what matters
const MAX_URL = 400;
const MAX_BATCH = 250; // accepted from one content-script message
const RELAY_WAIT_MS = 300; // longer than the relay's batching delay
const HOOK_ID = "rcff-console-hook";

const buffers = new Map(); // tabId -> {host, entries}
const watched = new Set(); // tabs that have been read at least once
let tabGroups = null;
let initialised = false;

export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** Get the tab's buffer, emptying it if it belongs to another host. */
export function bufferFor(tabId, host) {
  let buf = buffers.get(tabId);
  if (!buf || buf.host !== host) {
    buf = { host, entries: [] };
    buffers.set(tabId, buf);
  }
  return buf;
}

const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const int = (v) => (Number.isInteger(v) ? v : undefined);

export function addEntries(tabId, host, rawEntries) {
  const buf = bufferFor(tabId, host);
  for (const raw of rawEntries) {
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!e || typeof e !== "object") continue;
    buf.entries.push({
      type: str(e.type, 20) || "log",
      text: str(e.text, MAX_TEXT),
      time: Number.isFinite(e.time) ? e.time : Date.now(),
      url: str(e.url, MAX_URL),
      line: int(e.line),
      column: int(e.column),
      stack: str(e.stack, MAX_STACK),
    });
  }
  if (buf.entries.length > MAX_ENTRIES) buf.entries.splice(0, buf.entries.length - MAX_ENTRIES);
}

export function filterEntries(entries, { onlyErrors = false, pattern } = {}) {
  let out = onlyErrors ? entries.filter((e) => e.type === "error" || e.type === "exception") : entries.slice();
  if (pattern) {
    // Not a regular expression: a caller's expression over page-chosen text can backtrack
    // for ever and freeze the whole extension, including its Stop button.
    const needles = String(pattern).slice(0, MAX_PATTERN).toLowerCase().split("|")
      .filter(Boolean).slice(0, MAX_ALTERNATIVES);
    out = out.filter((e) => {
      const text = e.text.toLowerCase();
      return needles.some((needle) => text.includes(needle));
    });
  }
  return out;
}

export function formatEntries(matched, limit) {
  const shown = matched.slice(0, limit);
  const count =
    matched.length > shown.length
      ? `${shown.length} of ${matched.length} console messages, oldest first (raise limit or filter for the rest).`
      : `${matched.length} console message${matched.length === 1 ? "" : "s"}, oldest first.`;
  const lines = shown.map((e, i) => {
    const time = new Date(e.time).toLocaleTimeString();
    let where = "";
    if (e.url) where = ` (${e.url}${e.line !== undefined ? `:${e.line}:${e.column ?? 0}` : ""})`;
    let text = `[${i + 1}] ${time} ${e.type.toUpperCase()}${where}\n${e.text}`;
    if (e.stack) text += `\n${e.stack.trimEnd()}`;
    return text;
  });
  const out = [count, ...lines].join("\n");
  return out.length > MAX_OUTPUT
    ? `${out.slice(0, MAX_OUTPUT - 60)}\n«cut here: output size limit»` : out;
}

async function isObserved(tabId) {
  if (watched.has(tabId)) return true;
  return tabGroups ? (await tabGroups.sessionForTab(tabId)) != null : false;
}

const activate = (tabId) => browser.tabs.sendMessage(tabId, { ns: "console", type: "activate" }).catch(() => {});

// Covers tabs that were already open before the content scripts were registered.
async function injectIntoTab(tabId) {
  try {
    await browser.tabs.executeScript(tabId, {
      file: "/content/console-relay.js",
      allFrames: true,
      matchAboutBlank: true,
      runAt: "document_start",
    });
  } catch {
    // restricted page
  }
  try {
    await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["/content/console-hook.js"],
      world: "MAIN",
      injectImmediately: true,
    });
  } catch {
    // restricted page
  }
}

function onMessage(msg, sender) {
  if (msg?.ns !== "console") return undefined;
  if (sender.id !== browser.runtime.id || !sender.tab || sender.tab.id === undefined) return undefined;
  const tabId = sender.tab.id;
  if (msg.type === "hello") return isObserved(tabId).then((active) => ({ active }));
  if (msg.type === "entries" && Array.isArray(msg.entries)) {
    const entries = msg.entries.slice(0, MAX_BATCH).filter((e) => typeof e === "string");
    // Keyed by the top document's host (not the frame's) so third-party iframes
    // do not keep resetting the buffer.
    const host = hostOf(sender.tab.url) || String(msg.host ?? "");
    return isObserved(tabId).then((active) => {
      if (active) addEntries(tabId, host, entries);
    });
  }
  return undefined;
}

async function activateGroupTabs() {
  for (const tab of await browser.tabs.query({})) {
    if ((await tabGroups.sessionForTab(tab.id)) != null) activate(tab.id);
  }
}

export function initDevtools() {
  if (initialised) return;
  initialised = true;
  browser.runtime.onMessage.addListener(onMessage);
  browser.tabs.onRemoved.addListener((tabId) => {
    buffers.delete(tabId);
    watched.delete(tabId);
  });
  browser.scripting
    .registerContentScripts([
      {
        id: HOOK_ID,
        matches: ["<all_urls>"],
        js: ["/content/console-hook.js"],
        runAt: "document_start",
        allFrames: true,
        world: "MAIN",
        persistAcrossSessions: false,
      },
    ])
    .catch((e) => console.warn("Console hook registration failed:", e.message));
  import("../lib/tab-groups.js")
    .then((mod) => {
      tabGroups = mod.tabGroups;
      tabGroups.onChange(() => activateGroupTabs().catch(() => {}));
      return activateGroupTabs();
    })
    .catch((e) => console.warn("Console capture cannot follow tab groups:", e.message));
}

async function readConsoleMessages(args, ctx) {
  const tabId = args.tabId ?? ctx.currentTabId;
  await ctx.tabs.assertMember(ctx.sessionId, tabId);
  const grant = await ctx.gate.require("debug.console", { tabId });

  const firstRead = !watched.has(tabId);
  watched.add(tabId);
  if (firstRead) await injectIntoTab(tabId);
  await activate(tabId);
  // Give the relay's batch a moment to arrive.
  await new Promise((r) => setTimeout(r, RELAY_WAIT_MS));

  await grant.verify();
  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    throw new ToolError("The tab no longer exists. Call tabs_context to refresh the tab list.", "tab.gone");
  }
  const buf = bufferFor(tabId, hostOf(tab.url));
  const matched = filterEntries(buf.entries, args);
  const limit = args.limit > 0 ? Math.floor(args.limit) : DEFAULT_LIMIT;

  let output;
  if (!buf.entries.length) {
    output =
      "Nothing from this tab's console is stored yet. Capture cannot reach back to earlier output; " +
      "reload the page to see what it logs while loading.";
  } else if (!matched.length) {
    output = `The filter matches none of the ${buf.entries.length} stored console messages.`;
  } else {
    output = formatEntries(matched, limit);
  }
  if (args.clear) buf.entries = [];
  return { output, tabId };
}

export const handlers = { read_console_messages: readConsoleMessages };
