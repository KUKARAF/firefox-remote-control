// SPDX-License-Identifier: AGPL-3.0-or-later
// Background side of the on-page agent indicator. Nothing here may throw.

const NS = "indicator";
const SETTLE_MS = 60; // a few display frames, so a capture no longer shows the overlay

const sessions = new Map(); // sessionId -> {activeTabId, tabs: Set<number>}
const tabState = new Map(); // tabId -> {sessionId, mode: "active"|"static"}
const hidden = new Map(); // tabId -> nesting depth of withHidden
const dismissed = new Set(); // sessionIds whose static pill the user dismissed
let stopHandler = null;
let initialised = false;
let groups = null;

async function tabGroups() {
  if (!groups) groups = (await import("../lib/tab-groups.js")).tabGroups;
  return groups;
}

/** Sends to the top frame, giving up quietly after `timeout` ms. */
async function send(tabId, message, timeout = 500) {
  let timer;
  try {
    return await Promise.race([
      browser.tabs.sendMessage(tabId, { ns: NS, ...message }, { frameId: 0 }),
      new Promise((resolve) => { timer = setTimeout(resolve, timeout); }),
    ]);
  } catch {
    return undefined; // no content script on this page
  } finally {
    clearTimeout(timer);
  }
}

function viewFor(tabId) {
  const state = tabState.get(tabId);
  let mode = state?.mode ?? "none";
  if (mode === "static" && dismissed.has(state.sessionId)) mode = "none";
  return { mode, suspended: hidden.has(tabId) };
}

function push(tabId) {
  return send(tabId, { type: "render", ...viewFor(tabId) });
}

export async function showActive(tabId, sessionId) {
  try {
    let session = sessions.get(sessionId);
    if (!session) sessions.set(sessionId, (session = { activeTabId: tabId, tabs: new Set() }));
    session.activeTabId = tabId;
    session.tabs.add(tabId);
    tabState.set(tabId, { sessionId, mode: "active" });
    const first = push(tabId);
    let members = [];
    try {
      members = (await (await tabGroups()).tabIds(sessionId)) ?? [];
    } catch (e) {
      console.warn("Could not list group tabs for the indicator", e);
    }
    // hide() or another showActive() may have run while we were waiting.
    if (sessions.get(sessionId) !== session) return;
    const wanted = new Set([...members, session.activeTabId]);
    // Tabs that have left the group lose their overlay.
    const gone = [...session.tabs].filter((id) => !wanted.has(id));
    for (const id of gone) {
      if (tabState.get(id)?.sessionId === sessionId) tabState.delete(id);
    }
    session.tabs = wanted;
    const rest = [...wanted].filter((id) => id !== session.activeTabId);
    for (const id of rest) tabState.set(id, { sessionId, mode: "static" });
    await Promise.all([first, ...rest.map(push), ...gone.map(push)]);
  } catch (e) {
    console.warn("showActive failed", e);
  }
}

export async function hide(sessionId) {
  try {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    const ids = [...session.tabs].filter((id) => tabState.get(id)?.sessionId === sessionId);
    for (const id of ids) tabState.delete(id);
    await Promise.all(ids.map(push));
  } catch (e) {
    console.warn("hide failed", e);
  }
}

/** Runs `fn` with agent overlays hidden. Only errors from `fn` itself propagate. */
export async function withHidden(tabId, fn) {
  const depth = hidden.get(tabId) ?? 0;
  hidden.set(tabId, depth + 1);
  try {
    if (depth === 0) {
      await push(tabId);
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    }
    return await fn();
  } finally {
    const left = (hidden.get(tabId) ?? 1) - 1;
    if (left > 0) hidden.set(tabId, left);
    else {
      hidden.delete(tabId);
      await push(tabId);
    }
  }
}

export async function moveCursor(tabId, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  await send(tabId, { type: "cursor", x, y }, 250);
}

function onMessage(message, sender) {
  if (message?.ns !== NS) return undefined;
  const tabId = sender?.tab?.id;
  if (sender?.id !== browser.runtime.id || tabId === undefined || sender.frameId !== 0) return undefined;
  // The session always comes from our own state, never from the message.
  const state = tabState.get(tabId);
  if (message.type === "state") return Promise.resolve(viewFor(tabId));
  if (!state) return Promise.resolve({ ok: false, mode: "none" });
  const session = sessions.get(state.sessionId);
  if (message.type === "stop") {
    return (async () => {
      try {
        await stopHandler?.(state.sessionId);
      } catch (e) {
        console.warn("Stopping the session failed", e);
        return { ok: false };
      }
      await hide(state.sessionId);
      return { ok: true };
    })();
  }
  if (message.type === "switch" && session) {
    return (async () => {
      try {
        const tab = await browser.tabs.update(session.activeTabId, { active: true });
        await browser.windows.update(tab.windowId, { focused: true });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    })();
  }
  if (message.type === "dismiss") {
    dismissed.add(state.sessionId);
    return (async () => {
      await Promise.all([...(session?.tabs ?? [])].map(push));
      return { ok: true };
    })();
  }
  return Promise.resolve({ ok: false });
}

export function initIndicator({ onStop } = {}) {
  try {
    stopHandler = onStop ?? null;
    if (initialised) return;
    initialised = true;
    browser.runtime.onMessage.addListener(onMessage);
    browser.tabs.onRemoved.addListener((tabId) => {
      const state = tabState.get(tabId);
      if (state) sessions.get(state.sessionId)?.tabs.delete(tabId);
      tabState.delete(tabId);
      hidden.delete(tabId);
    });
    // A new document starts without overlays, so send the state again.
    browser.tabs.onUpdated.addListener((tabId, change) => {
      if (change.status === "complete" && tabState.has(tabId)) push(tabId);
    });
  } catch (e) {
    console.warn("initIndicator failed", e);
  }
}
