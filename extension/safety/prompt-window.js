// SPDX-License-Identifier: AGPL-3.0-or-later
// Background side of the permission popup. Prompts are shown one at a time and
// are refused after 30 seconds, when the window closes, or on any error.

import { resetManagedCache } from "./managed.js";
import { migratePermissions } from "./permissions.js";
import { startNavigationWatch } from "./nav-watch.js";

export const PROMPT_TIMEOUT_MS = 30000;
const PAGE = "pages/permission.html";
// After an answer the page closes itself once it has our reply; this is only the fallback.
const CLOSE_FALLBACK_MS = 1000;
const DENY = Object.freeze({ allowed: false });

let queue = Promise.resolve();
let current = null; // {request, windowId, deadline, finish}
let initialised = false;
let listening = false;

/** Resolves to a PermissionAnswer. Never rejects. */
export function promptViaWindow(request, { signal, timeoutMs = PROMPT_TIMEOUT_MS } = {}) {
  const run = queue.then(() => showPrompt(request, signal, timeoutMs)).catch(() => DENY);
  queue = run;
  return run;
}

function showPrompt(request, signal, timeoutMs) {
  if (signal?.aborted) return DENY;
  listen();
  return new Promise((resolve) => {
    let done = false;
    const entry = { request, windowId: null, deadline: Date.now() + timeoutMs };
    const onAbort = () => entry.finish(DENY);
    const timer = setTimeout(onAbort, timeoutMs);
    entry.finish = (answer, { pageCloses = false } = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (current === entry) current = null;
      const { windowId } = entry;
      if (windowId !== null) {
        const close = () => browser.windows.remove(windowId).catch(() => {});
        // Removing the window first would destroy the page while it waits for our reply.
        if (pageCloses) setTimeout(close, CLOSE_FALLBACK_MS);
        else close();
      }
      resolve(answer);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    current = entry;
    (async () => {
      const url = `${browser.runtime.getURL(PAGE)}?requestId=${encodeURIComponent(request.id)}`;
      const win = await browser.windows.create({ url, type: "popup", width: 600, height: 640 });
      if (done) {
        await browser.windows.remove(win.id);
        return;
      }
      entry.windowId = win.id;
      await browser.windows.update(win.id, { focused: true }).catch(() => {});
    })().catch((e) => {
      console.warn("Could not open the permission window", e);
      entry.finish(DENY);
    });
  });
}

/** Only our own permission page, in the window we opened, for the pending request. */
function isFromPromptPage(sender, requestId) {
  if (!current || current.request.id !== requestId) return false;
  if (sender?.id !== browser.runtime.id || !sender.url) return false;
  let url;
  try {
    url = new URL(sender.url);
  } catch {
    return false;
  }
  const page = new URL(browser.runtime.getURL(PAGE));
  if (url.protocol !== page.protocol || url.host !== page.host || url.pathname !== page.pathname) return false;
  if (url.searchParams.get("requestId") !== requestId) return false;
  // The page may load before windows.create has resolved.
  return current.windowId === null || sender.tab?.windowId === current.windowId;
}

function onMessage(message, sender) {
  if (message?.ns !== "permission") return undefined;
  if (!isFromPromptPage(sender, message.requestId)) return Promise.resolve({ ok: false });
  if (message.type === "get") {
    return Promise.resolve({ ok: true, request: current.request, deadline: current.deadline });
  }
  if (message.type === "answer") {
    const allowed = message.allowed === true;
    const always = allowed && message.duration === "always" && current.request.allowAlways === true;
    current.finish({ allowed, duration: always ? "always" : "once" }, { pageCloses: true });
    return Promise.resolve({ ok: true });
  }
  return Promise.resolve({ ok: false });
}

function listen() {
  if (listening) return;
  listening = true;
  browser.runtime.onMessage.addListener(onMessage);
  browser.windows.onRemoved.addListener((windowId) => {
    if (current && current.windowId === windowId) {
      current.windowId = null;
      current.finish(DENY);
    }
  });
}

/** Called once by the background at start-up. */
export function initSafety() {
  if (initialised) return;
  initialised = true;
  listen();
  startNavigationWatch();
  browser.storage.onChanged.addListener((_changes, area) => {
    if (area === "managed") resetManagedCache();
  });
  migratePermissions().catch((e) => console.warn("Permission storage check failed", e));
}
