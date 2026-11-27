// SPDX-License-Identifier: AGPL-3.0-or-later
// Stops requests from agent tabs before they leave the browser. The checks around each
// tool call only see where a tab ended up; this also covers redirects, clicked links,
// history moves and frames, so that no credentialed request reaches a blocked target.

import { BLOCKING_CATEGORIES, isMetadataHost } from "./blocklist.js";
import { getUrlCategory } from "./gate.js";
import { isHttpUrl, parseUrl } from "./hosts.js";
import { recordNavigation } from "./nav-watch.js";

const DOCUMENT_TYPES = new Set(["main_frame", "sub_frame"]);

/**
 * The webRequest listener. `isAgentTab(tabId)` must answer synchronously. Documents are
 * checked against every blocking category; other requests only for metadata and
 * link-local addresses, which are never legitimate from a page.
 */
export function createRequestGuard({ isAgentTab, categorize = getUrlCategory, record = recordNavigation }) {
  return function onBeforeRequest(details) {
    if (!(details.tabId >= 0) || !isAgentTab(details.tabId)) return undefined;
    const url = parseUrl(details.url);
    // WebSockets reach the same targets.
    const web = isHttpUrl(url) || url?.protocol === "ws:" || url?.protocol === "wss:";
    if (!web) return undefined;
    // Noted before the verdict, so the check after the tool call reports it.
    const refuse = () => {
      if (details.type === "main_frame") record(details.tabId, details.url);
      return { cancel: true };
    };
    if (isMetadataHost(url.host)) return refuse();
    if (!DOCUMENT_TYPES.has(details.type)) return undefined;
    return categorize(details.url).then(
      (category) => (BLOCKING_CATEGORIES.has(category) ? refuse() : {}),
      () => refuse(),
    );
  };
}

let started = false;

export function startRequestGuard(tabGroups) {
  if (started || !globalThis.browser?.webRequest) return;
  started = true;
  browser.webRequest.onBeforeRequest.addListener(
    createRequestGuard({ isAgentTab: (tabId) => tabGroups.sessionForTab(tabId) != null }),
    { urls: ["<all_urls>"] },
    ["blocking"],
  );
}
