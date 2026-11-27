// SPDX-License-Identifier: AGPL-3.0-or-later
// read_network_requests: URL, method and status only. Headers and bodies are never read.

import { ToolError } from "../lib/errors.js";
import { hostOf } from "./console.js";

export const MAX_ENTRIES = 500; // per tab: several loads of a heavy page
const MAX_OUTPUT = 32000; // about 8k tokens per read
const DEFAULT_LIMIT = 75; // a screenful or two; the caller can ask for more
const MAX_URL = 1500; // keeps path and the start of a long query
const MAX_DATA_URL = 80; // the media type is the only useful part of a data: URL

export function createNetworkStore() {
  const tabs = new Map(); // tabId -> {host, entries, byId}

  function get(tabId, host) {
    let buf = tabs.get(tabId);
    if (!buf) {
      buf = { host: host ?? "", entries: [], byId: new Map() };
      tabs.set(tabId, buf);
    }
    return buf;
  }

  function clear(buf) {
    buf.entries = [];
    buf.byId.clear();
  }

  /** Empty the buffer if it was collected for a different host. */
  function setHost(tabId, host) {
    const buf = get(tabId, host);
    if (buf.host !== host) {
      if (buf.host) clear(buf);
      buf.host = host;
    }
    return buf;
  }

  return {
    get,
    clear,
    setHost,
    delete: (tabId) => tabs.delete(tabId),
    request(d) {
      const buf = d.type === "main_frame" ? setHost(d.tabId, hostOf(d.url)) : get(d.tabId);
      const entry = { requestId: d.requestId, url: cleanUrl(d.url), method: d.method, status: "pending" };
      buf.entries.push(entry);
      buf.byId.set(d.requestId, entry);
      if (buf.entries.length > MAX_ENTRIES) {
        const old = buf.entries.shift();
        if (buf.byId.get(old.requestId) === old) buf.byId.delete(old.requestId);
      }
    },
    finish(d) {
      const entry = tabs.get(d.tabId)?.byId.get(d.requestId);
      if (!entry) return;
      if (d.error) entry.status = `failed (${String(d.error).slice(0, 100)})`;
      else entry.status = d.statusCode;
    },
  };
}

export function cleanUrl(url) {
  let out = String(url);
  // Strip credentials embedded in the URL.
  out = out.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, "$1");
  const max = out.startsWith("data:") ? MAX_DATA_URL : MAX_URL;
  return out.length > max ? `${out.slice(0, max)}...` : out;
}

export function formatRequests(matched, limit, urlPattern) {
  const shown = matched.slice(0, limit);
  let head = `${matched.length} network request${matched.length === 1 ? "" : "s"}`;
  if (urlPattern) head += ` whose URL contains ${JSON.stringify(urlPattern)}`;
  head += ", oldest first";
  if (matched.length > shown.length) head += `; only ${shown.length} listed`;
  const lines = shown.map((e, i) => `[${i + 1}] ${e.method} ${e.status} ${e.url}`);
  const out = [`${head}.`, ...lines].join("\n");
  return out.length > MAX_OUTPUT
    ? `${out.slice(0, MAX_OUTPUT - 60)}\n«cut here: output size limit»` : out;
}

const store = createNetworkStore();
const watched = new Set();
let tabGroups = null;
let initialised = false;

// webRequest events must be recorded synchronously to keep their order. If the tab
// registry answers asynchronously, record first and drop the buffer if the tab turns
// out not to belong to any agent session.
function track(details) {
  const { tabId } = details;
  if (tabId < 0) return false;
  if (watched.has(tabId)) return true;
  if (!tabGroups) return false;
  const session = tabGroups.sessionForTab(tabId);
  if (typeof session?.then === "function") {
    session.then((s) => {
      if (s == null && !watched.has(tabId)) store.delete(tabId);
    });
    return true;
  }
  return session != null;
}

export function initNetwork() {
  if (initialised) return;
  initialised = true;
  const filter = { urls: ["<all_urls>"] };
  browser.webRequest.onBeforeRequest.addListener((d) => {
    if (track(d)) store.request(d);
  }, filter);
  browser.webRequest.onBeforeRedirect.addListener((d) => store.finish(d), filter);
  browser.webRequest.onCompleted.addListener((d) => store.finish(d), filter);
  browser.webRequest.onErrorOccurred.addListener((d) => store.finish(d), filter);
  browser.tabs.onRemoved.addListener((tabId) => {
    store.delete(tabId);
    watched.delete(tabId);
  });
  import("../lib/tab-groups.js")
    .then((mod) => {
      tabGroups = mod.tabGroups;
    })
    .catch((e) => console.warn("Network capture cannot follow tab groups:", e.message));
}

async function readNetworkRequests(args, ctx) {
  const tabId = args.tabId ?? ctx.currentTabId;
  await ctx.tabs.assertMember(ctx.sessionId, tabId);
  const grant = await ctx.gate.require("debug.network", { tabId });
  initNetwork();
  watched.add(tabId);
  await grant.verify();
  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    throw new ToolError("The tab no longer exists. Call tabs_context to refresh the tab list.", "tab.gone");
  }
  // Never return requests collected for another site than the one just approved.
  const buf = store.setHost(tabId, hostOf(tab.url));
  const matched = args.urlPattern ? buf.entries.filter((e) => e.url.includes(args.urlPattern)) : buf.entries;
  const limit = args.limit > 0 ? Math.floor(args.limit) : DEFAULT_LIMIT;
  let output;
  if (!buf.entries.length) {
    output =
      "No requests from this tab are stored yet. Capture cannot reach back in time; " +
      "reload the page to record its requests.";
  } else {
    output = formatRequests(matched, limit, args.urlPattern);
  }
  if (args.clear) store.clear(buf);
  return { output, tabId };
}

export const handlers = { read_network_requests: readNetworkRequests };
