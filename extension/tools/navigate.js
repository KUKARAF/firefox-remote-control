// SPDX-License-Identifier: AGPL-3.0-or-later
// navigate: load a URL or move through history.
//
// Unsaved-changes dialogs: Firefox has no extension API to see, accept or dismiss the
// "leave page?" prompt. So the page is asked beforehand instead:
//  - force=false: a synthetic beforeunload event is dispatched in every scriptable frame.
//    If a handler cancels it, we do not navigate at all. This also protects pages where
//    Firefox would show no prompt because the user never interacted with them.
//  - force=true: a capture-phase listener stops the page's beforeunload handlers.
// Limits: capture-phase handlers registered by the page earlier still run, so Firefox may
// still show its prompt (only the user can answer it); the synthetic event runs page
// handlers once even if we then stay; frames that cannot be scripted are not checked.
import { ToolError } from "../lib/errors.js";
import { normalizeNavigationUrl } from "../lib/urls.js";
import { isRestrictedUrl } from "../safety/gate.js";

const SETTLE_MIN_MS = 500;
const SETTLE_MAX_MS = 3000;
const PROBE_TIMEOUT_MS = 2000;

const PROBE = `(() => {
  try {
    const event = document.createEvent("BeforeUnloadEvent");
    event.initEvent("beforeunload", false, true);
    window.dispatchEvent(event);
    return event.defaultPrevented ||
      (typeof event.returnValue === "string" && event.returnValue !== "");
  } catch (e) {
    return false;
  }
})();`;

// Removes itself after a while in case the navigation never replaces the document.
const SUPPRESS = `(() => {
  const stop = (e) => e.stopImmediatePropagation();
  window.addEventListener("beforeunload", stop, true);
  setTimeout(() => window.removeEventListener("beforeunload", stop, true), 5000);
  return true;
})();`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run code in all frames; resolves to [] if the page cannot be scripted or is stuck. */
async function runInFrames(tabId, code) {
  try {
    const run = browser.tabs.executeScript(tabId, { code, allFrames: true, matchAboutBlank: true, runAt: "document_start" });
    return (await Promise.race([run, sleep(PROBE_TIMEOUT_MS).then(() => [])])) ?? [];
  } catch {
    return [];
  }
}

const sameDocument = (from, to) => {
  const strip = (u) => u.split("#")[0];
  return to.includes("#") && strip(from) === strip(to);
};

/** Give the navigation a moment to commit so the post-call URL check sees the new page. */
async function settle(tabId, oldUrl, signal) {
  const start = Date.now();
  let tab = null;
  while (!signal?.aborted && Date.now() - start < SETTLE_MAX_MS) {
    await sleep(100);
    try {
      tab = await browser.tabs.get(tabId);
    } catch {
      return null;
    }
    if (tab.status === "complete" && (tab.url !== oldUrl || Date.now() - start >= SETTLE_MIN_MS)) break;
  }
  return tab;
}

export const handlers = {
  navigate: async ({ url, tabId, force = false }, ctx) => {
    await ctx.tabs.assertMember(ctx.sessionId, tabId);
    const word = url.trim().toLowerCase();
    const history = word === "back" || word === "forward" ? word : null;
    let destination = null;
    if (history) {
      // The destination is not known in advance; moving through history needs permission
      // to navigate from the current site.
      const current = (await browser.tabs.get(tabId)).url ?? "";
      if (/^https?:/i.test(current)) await ctx.gate.require("site.visit", { tabId, url: current });
    } else {
      destination = normalizeNavigationUrl(url);
      if (isRestrictedUrl(destination)) {
        throw new ToolError("Firefox does not let extensions work on that page.", "page.restricted");
      }
      await ctx.gate.checkUrl(destination);
      // The grant is for the destination, so there is no current-page host to re-verify.
      await ctx.gate.require("site.visit", { tabId, url: destination });
    }
    if (ctx.signal?.aborted) throw new ToolError("The call was cancelled.", "call.cancelled");
    // The user may have moved the tab out of the group while a prompt was open.
    await ctx.tabs.assertMember(ctx.sessionId, tabId);

    const oldUrl = (await browser.tabs.get(tabId)).url ?? "";
    let warned = false;
    if (!destination || !sameDocument(oldUrl, destination)) {
      warned = (await runInFrames(tabId, PROBE)).some((r) => r === true);
      if (warned && !force) {
        throw new ToolError(
          "The page reports unsaved changes, so the tab was left where it is. " +
            "Call navigate again with force: true to leave and discard them.",
          "navigation.held_by_page",
        );
      }
      if (force) await runInFrames(tabId, SUPPRESS);
    }

    try {
      if (history === "back") await browser.tabs.goBack(tabId);
      else if (history === "forward") await browser.tabs.goForward(tabId);
      else await browser.tabs.update(tabId, { url: destination });
    } catch (e) {
      throw new ToolError(`Navigation failed: ${e.message}`, "navigation.failed");
    }
    const tab = await settle(tabId, oldUrl, ctx.signal);

    let output;
    if (history) {
      output = tab && tab.url === oldUrl
        ? `Asked the tab to go ${history}, but its address has not changed (there may be no ${history} history).`
        : `Went ${history} in tab ${tabId}.`;
    } else {
      output = `Navigating tab ${tabId} to ${destination}.`;
    }
    if (tab?.status === "loading") output += " The page is still loading.";
    if (warned) {
      output += " The page had reported unsaved changes; they were discarded because force was set.";
      if (tab && tab.url === oldUrl) output += " Firefox may be showing a leave-page prompt that only the user can answer.";
    }
    return { output, tabId };
  },
};
