// SPDX-License-Identifier: AGPL-3.0-or-later
// Remembers recent top-frame navigations, so that a tab which visited a blocked
// page during a tool call and then left it is still noticed.

const MAX_PER_TAB = 20;
const history = new Map(); // tabId -> [{url, time}]
let started = false;

export function recordNavigation(tabId, url, time = Date.now()) {
  const list = history.get(tabId) ?? [];
  list.push({ url, time });
  if (list.length > MAX_PER_TAB) list.shift();
  history.set(tabId, list);
}

export function navigationsSince(tabId, time) {
  return (history.get(tabId) ?? []).filter((n) => n.time >= time).map((n) => n.url);
}

export function startNavigationWatch() {
  if (started || !globalThis.browser?.webNavigation) return;
  started = true;
  const note = (d) => {
    if (d.frameId === 0) recordNavigation(d.tabId, d.url);
  };
  browser.webNavigation.onBeforeNavigate.addListener(note);
  browser.webNavigation.onCommitted.addListener(note);
  browser.tabs.onRemoved.addListener((tabId) => history.delete(tabId));
}
