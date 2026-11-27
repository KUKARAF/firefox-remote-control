// SPDX-License-Identifier: AGPL-3.0-or-later
// The only place that decides whether the agent may act on a URL. Fails closed.

import { ToolError } from "../lib/errors.js";
import { getSettings } from "../lib/settings.js";
import { isHttpUrl, netlocOf, normalizeNetloc, parseHostEntry, parseUrl, stripTrailingDots } from "./hosts.js";
import { BLOCKING_CATEGORIES, categorizeHost, resolveBlocklist } from "./blocklist.js";
import { getManagedPatterns, matchesManagedPatterns } from "./managed.js";
import {
  PERMISSION_TYPES, addPermission, evaluate, listPermissions, touchPermissions,
} from "./permissions.js";
import { navigationsSince } from "./nav-watch.js";
import { promptViaWindow } from "./prompt-window.js";

const RESTRICTED_HOSTS = new Set([
  "accounts-static.cdn.mozilla.net", "accounts.firefox.com", "addons.cdn.mozilla.net",
  "addons.mozilla.org", "api.accounts.firefox.com", "content.cdn.mozilla.net",
  "discovery.addons.mozilla.org", "install.mozilla.org", "oauth.accounts.firefox.com",
  "profile.accounts.firefox.com", "support.mozilla.org", "sync.services.mozilla.com",
]);

const BLANK = new Set(["about:blank"]);
const BLANK_SAFE_TYPES = new Set([
  "site.visit", "site.cross", "page.view", "debug.console",
  "debug.network",
]);
/** Types that are about a destination, a saved prompt or a file, not about scripting a page. */
const NON_SCRIPTING_TYPES = new Set(["site.visit", "site.cross", "agent.shortcut", "disk.save"]);
/** Types that need no web address of their own. */
const ADDRESS_FREE_TYPES = new Set(["agent.shortcut", "disk.save"]);
/** Types that look at the content of the current document. */
const BLANK_READ_TYPES = new Set([
  "page.view", "debug.console", "debug.network",
]);

// ---- back-off after repeated refusals of remote requests

const DENIALS_BEFORE_BACKOFF = 3;
const BACKOFF_FIRST_MS = 30_000;
const BACKOFF_MAX_MS = 10 * 60_000;
const refusals = { count: 0, until: 0 };

/** Called when the user does something explicit, such as reconnecting the bridge. */
export function resetDenialBackoff() {
  refusals.count = 0;
  refusals.until = 0;
}

function recordDecision(allowed) {
  if (allowed) {
    resetDenialBackoff();
    return;
  }
  refusals.count++;
  const over = refusals.count - DENIALS_BEFORE_BACKOFF;
  if (over >= 0) refusals.until = Date.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** over);
}

function isBlankUrl(url) {
  return BLANK.has(String(url).split(/[?#]/)[0]);
}

/** True for pages that extensions cannot, or must not, script. Unparseable URLs count. */
export function isRestrictedUrl(url) {
  if (isBlankUrl(url)) return false;
  const u = parseUrl(url);
  if (!isHttpUrl(u)) return true;
  return RESTRICTED_HOSTS.has(stripTrailingDots(u.hostname.toLowerCase()));
}

/**
 * Safety category of a URL. Only http(s) URLs are looked up; others are allowed
 * (isRestrictedUrl covers them). Any failure yields check_failed.
 */
export async function getUrlCategory(url) {
  try {
    const u = parseUrl(url);
    if (!u) return "check_failed";
    if (!isHttpUrl(u)) return "allowed";
    const local = categorizeHost(u.host, resolveBlocklist((await getSettings()).blocklist));
    if (local === "always_blocked") return local;
    if (matchesManagedPatterns(await getManagedPatterns(), u.href)) return "policy_blocked";
    return local;
  } catch (e) {
    console.warn("URL safety check failed", e);
    return "check_failed";
  }
}

function categoryError(category, code) {
  if (category === "check_failed") {
    return new ToolError(
      "The safety check for this address failed, so access is refused. Do not retry through another route.",
      code ?? "site.check_failed",
    );
  }
  const why = category === "policy_blocked"
    ? "an administrator policy blocks it"
    : category === "always_blocked"
      ? "it is a cloud metadata or link-local address"
      : "it is on the user's block list";
  return new ToolError(
    `Access to this site is blocked because ${why}. Do not try to reach it another way.`,
    code ?? "site.blocked",
  );
}

async function assertAllowedCategory(url, code) {
  const category = await getUrlCategory(url);
  if (BLOCKING_CATEGORIES.has(category)) throw categoryError(category, code);
  return category;
}

/**
 * The list of a session's tabs with the title and address of blocked pages removed. Every
 * list that reaches a model or a remote client goes through this.
 */
export async function redactTabList(tabs) {
  return Promise.all(tabs.map(async (tab) => {
    if (!/^(https?|blob):/i.test(tab.url ?? "")) return tab;
    if (!BLOCKING_CATEGORIES.has(await getUrlCategory(tab.url))) return tab;
    return { tabId: tab.tabId, title: "(blocked page)", url: "(blocked page)" };
  }));
}

async function readTab(tabId) {
  try {
    return await browser.tabs.get(tabId);
  } catch {
    throw new ToolError(`Tab ${tabId} is not available.`, "tab.unavailable");
  }
}

function pageKey(url) {
  return netlocOf(url) || String(url).split(/[?#]/)[0];
}

function deniedError(reason) {
  const text = {
    backoff: "Several requests in a row were refused, so the browser is not asking again for a while. Stop and wait for the user.",
    outside_plan: "This site is not part of the approved plan. Ask for a new plan with update_plan if it is really needed.",
    denied_domain: "This site is excluded for this task.",
    stored_deny: "The user has blocked this action for this site.",
    user: "The user declined this action. Do not attempt it again or work around the refusal; explain what you wanted to do and ask how to proceed.",
  }[reason] ?? "Permission was not granted.";
  return new ToolError(text, "permission.refused");
}

export function createGate(ctx) {
  const createdAt = Date.now();
  // The mode is fixed at creation so that nothing running later can widen it. A chat run
  // that a remote client started is judged by the bridge's rules.
  const surface = ctx.surface === "chat" && ctx.permissionSurface !== "bridge" ? "chat" : "bridge";
  const permissionMode = surface === "chat" ? ctx.permissionMode : "confirm_each";

  function throwIfCancelled() {
    if (ctx.signal?.aborted) throw new ToolError("The call was cancelled.", "call.cancelled");
  }

  async function setStatus(status) {
    try {
      await ctx.tabs?.setStatus(ctx.sessionId, status);
    } catch (e) {
      console.warn("Could not update tab group status", e);
    }
  }

  async function notifyWaiting(tabId) {
    try {
      const { notify } = await import("../automations/notify.js");
      await notify({
        title: "Permission needed",
        message: "The browser agent is waiting for your decision.",
        tabId,
        sound: true,
      });
    } catch {
      // Notifications are optional.
    }
  }

  /** Asks the user. Any error, cancellation or malformed answer is a refusal. */
  async function ask(request, tabId) {
    throwIfCancelled();
    if (surface === "bridge" && Date.now() < refusals.until) return { allowed: false, throttled: true };
    request.surface = surface;
    let shown = false;
    await setStatus("waiting");
    // A caller with its own prompt UI (the chat) also does its own notifying.
    if (!ctx.promptUser) notifyWaiting(tabId);
    let onAbort;
    try {
      const prompt = ctx.promptUser ?? ((r) => promptViaWindow(r, { signal: ctx.signal }));
      const aborted = new Promise((resolve) => {
        onAbort = () => resolve({ allowed: false });
        ctx.signal?.addEventListener("abort", onAbort, { once: true });
      });
      shown = true;
      const answer = await Promise.race([prompt(request), aborted]);
      // A cancelled question counts as refused: otherwise a client could ask for ever.
      if (surface === "bridge" && shown) recordDecision(!ctx.signal?.aborted && answer?.allowed === true);
      if (ctx.signal?.aborted || answer?.allowed !== true) {
        return { allowed: false, duration: answer?.duration };
      }
      return { allowed: true, duration: answer.duration === "always" ? "always" : "once" };
    } catch (e) {
      console.warn("Permission prompt failed", e);
      return { allowed: false };
    } finally {
      if (onAbort) ctx.signal?.removeEventListener("abort", onAbort);
      await setStatus("working");
    }
  }

  function makeGrant(type, tabId, checkedUrl, prompted = false) {
    return {
      /** True if the user was asked, so that time has passed since the page was looked at. */
      prompted,
      async verify() {
        throwIfCancelled();
        // For these the checked URL is a destination, not the page being acted on.
        if (tabId === undefined || tabId === null || type === "site.visit" || type === "site.cross") return;
        const tab = await readTab(tabId);
        const checked = parseUrl(checkedUrl);
        for (const current of [tab.url, tab.pendingUrl].filter(Boolean)) {
          const downgraded = checked?.protocol === "https:" && parseUrl(current)?.protocol === "http:";
          if (pageKey(current) !== pageKey(checkedUrl) || downgraded) {
            throw movedError();
          }
          await assertAllowedCategory(current);
        }
      },
    };
  }

  function movedError() {
    return new ToolError(
      "The tab moved to a different site after permission was checked, so nothing was done.",
      "page.site_changed",
    );
  }

  /** What a blank document holds and whose origin it carries. Fails closed. */
  async function inspectBlank(tabId) {
    try {
      const { sendPage, listFrames } = await import("../tools/read.js");
      const info = await sendPage(tabId, 0, "blankInfo", {}, { signal: ctx.signal, timeout: 5000 });
      const frames = await listFrames(tabId);
      return { ...info, empty: info.empty === true && frames.length <= 1 };
    } catch (e) {
      if (e?.code === "call.cancelled") throw e;
      throw new ToolError(
        "This blank page could not be inspected, so the agent may not read it. Navigate to a web page first.",
        "page.restricted",
      );
    }
  }

  /**
   * A blank tab is free to read only while it is truly empty and has no site's origin.
   * One that a site opened and filled is judged as that site.
   */
  async function requireBlank(type, tabId, actionData) {
    const info = await inspectBlank(tabId);
    const inherited = netlocOf(info.origin) ? `${info.origin}/` : "";
    if (!inherited && !info.empty) {
      throw new ToolError("The agent cannot act on this kind of page.", "page.restricted");
    }
    let prompted = false;
    if (inherited) {
      prompted = (await decide(type, inherited, { tabId, actionData })).prompted;
    }
    return {
      prompted,
      async verify() {
        throwIfCancelled();
        const tab = await readTab(tabId);
        if (!isBlankUrl(tab.url) || (tab.pendingUrl && !isBlankUrl(tab.pendingUrl))) throw movedError();
        const now = await inspectBlank(tabId);
        if (now.docId !== info.docId || now.origin !== info.origin || (!inherited && !now.empty)) {
          throw movedError();
        }
      },
    };
  }

  /** Runs the permission engine for one address, asking the user if it has to. */
  async function decide(type, target, { tabId, actionData } = {}) {
    const category = target ? await assertAllowedCategory(target) : "allowed";
    const netloc = target ? netlocOf(target) : "";
    if (netloc && !NON_SCRIPTING_TYPES.has(type) && isRestrictedUrl(target)) {
      throw new ToolError("Firefox does not let extensions act on this page.", "page.restricted");
    }
    const scheme = netloc ? parseUrl(target).protocol : "";

    let fromHost = "";
    if (type === "site.cross") {
      const from = actionData?.fromUrl ? netlocOf(actionData.fromUrl) : actionData?.fromHost;
      fromHost = from ? normalizeNetloc(from) : "";
    }

    const [settings, records] = await Promise.all([getSettings(), listPermissions()]);
    const verdict = evaluate({
      type, netloc, scheme, fromHost, category, surface, permissionMode,
      bridgeSkipPermissions: settings.bridgeSkipPermissions,
      plan: ctx.plan, deniedDomains: ctx.deniedDomains ?? [], records,
    });

    if (verdict.decision === "deny") throw deniedError(verdict.reason);

    if (verdict.decision !== "prompt") {
      if (verdict.used?.length) touchPermissions(verdict.used).catch(() => {});
      return { prompted: false };
    }
    const request = {
      id: crypto.randomUUID(),
      type,
      url: target ?? "",
      host: netloc,
      ...(actionData ? { actionData } : {}),
      allowAlways: verdict.allowAlways,
    };
    const answer = await ask(request, tabId);
    throwIfCancelled();
    if (answer.throttled) throw deniedError("backoff");
    const scope = type === "site.cross" && fromHost
      ? { type: "site.cross", fromDomain: fromHost, toDomain: netloc }
      : { type: "netloc", netloc };
    if (!answer.allowed) {
      if (answer.duration === "always" && netloc) await addPermission({ scope, action: "deny", surface });
      throw deniedError("user");
    }
    if (answer.duration === "always" && verdict.allowAlways) {
      const narrow = { ...scope, scheme, ...(scope.type === "netloc" && { permission: type }) };
      await addPermission({ scope: narrow, action: "allow", surface });
    }
    // The lists may have changed while the user was deciding.
    if (target) await assertAllowedCategory(target);
    return { prompted: true };
  }

  return {
    async checkUrl(url) {
      await assertAllowedCategory(url);
    },

    async require(type, { tabId, url, actionData } = {}) {
      throwIfCancelled();
      if (!PERMISSION_TYPES.has(type)) {
        throw new ToolError("Unknown permission type.", "permission.refused");
      }
      const hasTab = tabId !== undefined && tabId !== null;
      let target = url;
      if (!target && hasTab) target = (await readTab(tabId)).url;
      if (!target && !ADDRESS_FREE_TYPES.has(type)) {
        throw new ToolError("There is no address to check, so the action is refused.", "permission.refused");
      }

      if (!(target && netlocOf(target)) && !ADDRESS_FREE_TYPES.has(type)) {
        if (!(isBlankUrl(target) && BLANK_SAFE_TYPES.has(type))) {
          if (target) await assertAllowedCategory(target);
          throw new ToolError("The agent cannot act on this kind of page.", "page.restricted");
        }
        if (BLANK_READ_TYPES.has(type)) {
          if (!hasTab) throw new ToolError("The agent cannot act on this kind of page.", "page.restricted");
          return requireBlank(type, tabId, actionData);
        }
        return makeGrant(type, tabId, target);
      }
      const { prompted } = await decide(type, target, { tabId, actionData });
      return makeGrant(type, tabId, target ?? "about:blank", prompted);
    },

    /**
     * What showing an embedded frame's pixels would mean, without asking anything:
     * "blocked" (block list or a stored refusal), "ask" (always-ask site) or "ok".
     */
    async frameStatus(url) {
      const category = await getUrlCategory(url);
      if (BLOCKING_CATEGORIES.has(category)) return "blocked";
      const netloc = netlocOf(url);
      const verdict = evaluate({
        type: "page.view", netloc, scheme: parseUrl(url)?.protocol, category, surface,
        permissionMode, plan: undefined, deniedDomains: ctx.deniedDomains ?? [],
        records: await listPermissions(),
      });
      if (verdict.decision === "deny") return "blocked";
      return category === "always_ask" ? "ask" : "ok";
    },

    async checkAfter(tabId) {
      let tab;
      try {
        tab = await browser.tabs.get(tabId);
      } catch (e) {
        // A closed tab has nothing left to check; any other failure is refused.
        if (!/invalid tab id|no tab with/i.test(String(e?.message))) {
          throw categoryError("check_failed", "site.blocked_after_action");
        }
        tab = {};
      }
      const urls = [tab.url, tab.pendingUrl, ...navigationsSince(tabId, createdAt)].filter(Boolean);
      for (const url of new Set(urls)) {
        const category = await getUrlCategory(url);
        if (!BLOCKING_CATEGORIES.has(category)) continue;
        if (category === "user_blocked" && tab.url) {
          try {
            const page = browser.runtime.getURL("pages/blocked.html");
            await browser.tabs.update(tabId, { url: `${page}?url=${encodeURIComponent(url)}` });
          } catch (e) {
            console.warn("Could not show the blocked page", e);
          }
        }
        throw categoryError(category, "site.blocked_after_action");
      }
    },

    async requestPlan({ domains, approach } = {}) {
      throwIfCancelled();
      const strings = (a) => Array.isArray(a) && a.length > 0 && a.length <= 50 &&
        a.every((s) => typeof s === "string" && s.trim());
      if (!strings(domains) || !strings(approach)) {
        throw new ToolError("A plan needs non-empty 'domains' and 'approach' lists of text.", "args.invalid");
      }
      const hosts = new Map();
      for (const entry of domains) {
        const p = parseHostEntry(entry);
        if (!p || p.wildcard) {
          throw new ToolError("Every entry in 'domains' must be a plain host name without wildcards.", "args.invalid");
        }
        const netloc = p.port ? `${p.host}:${p.port}` : p.host;
        hosts.set(netloc, { host: netloc, category: await getUrlCategory(`https://${netloc}/`) });
      }
      const listed = [...hosts.values()];
      const request = {
        id: crypto.randomUUID(), type: "agent.plan", url: "", host: "", allowAlways: false,
        plan: { domains: listed, approach: [...approach] },
      };
      const answer = await ask(request, ctx.currentTabId);
      throwIfCancelled();
      if (answer.throttled) throw deniedError("backoff");
      if (!answer.allowed) return { approved: false };
      const usable = listed.filter((d) => !BLOCKING_CATEGORIES.has(d.category));
      // An empty set would lift the restriction, so a fully blocked plan is not approved.
      if (!usable.length) return { approved: false };
      ctx.plan.domains.clear();
      for (const d of usable) ctx.plan.domains.add(d.host);
      ctx.plan.approved = true;
      return { approved: true };
    },
  };
}
