// SPDX-License-Identifier: AGPL-3.0-or-later
// shortcuts_list and shortcuts_execute.

import { ToolError } from "../lib/errors.js";
import { getShortcut, listShortcuts } from "../automations/shortcuts.js";
import { startShortcutRun, taskName } from "../automations/scheduler.js";

// The sidebar card shows at most 25000 characters.
const MAX_SHOWN_PROMPT = 20000;

const isWeb = (url) => /^https?:\/\//i.test(url ?? "");

/** The tab a shortcut is started from, if the session has one. */
async function currentTab(ctx) {
  let tabId = ctx.currentTabId;
  if (!Number.isInteger(tabId)) {
    tabId = (await ctx.tabs.listTabs(ctx.sessionId).catch(() => []))?.[0]?.tabId;
  } else {
    await ctx.tabs.assertMember(ctx.sessionId, tabId);
  }
  if (!Number.isInteger(tabId)) return null;
  const tab = await globalThis.browser.tabs.get(tabId).catch(() => null);
  return tab ? { tabId, url: tab.url } : null;
}

export const handlers = {
  shortcuts_list: async () => {
    const shortcuts = (await listShortcuts()).map((r) => ({
      id: r.id,
      ...(r.command ? { command: r.command } : {}),
    }));
    const message = shortcuts.length
      ? `${shortcuts.length} saved shortcut(s).`
      : "There are no saved shortcuts.";
    return { output: JSON.stringify({ message, shortcuts }) };
  },

  shortcuts_execute: async (args, ctx) => {
    const key = args.shortcutId || args.command;
    if (!key) throw new ToolError("Provide shortcutId or command.", "args.invalid");
    const record = await getShortcut(key);
    if (!record) {
      throw new ToolError("No such shortcut. Use shortcuts_list to see what exists.", "shortcut.unknown");
    }
    // A run a remote client starts follows the remote-control permission rules, so a
    // shortcut's own "skip permissions" does not apply to it.
    const remote = ctx.surface === "bridge" || ctx.permissionSurface === "bridge";
    const skipPermissions = !remote && record.skipPermissions === true;
    const tab = await currentTab(ctx);
    const url = record.url || (isWeb(tab?.url) ? tab.url : "");
    if (record.prompt.length > MAX_SHOWN_PROMPT) {
      throw new ToolError("This shortcut's prompt is too long to show for confirmation, so it cannot be started by a tool.", "shortcut.too_long");
    }
    let start = "";
    if (url) {
      start = record.url ? ` at ${url} (saved in the shortcut)`
        : ` at ${url} (the page this session is on${remote ? ", chosen by the remote client" : ""})`;
    }
    let rules = "";
    if (remote) {
      rules = "It was requested by remote control, so it runs with the remote-control permission rules and without external gateway tools.";
      if (ctx.settings?.bridgeSkipPermissions === true) {
        rules += " WARNING: remote control is set to act without permission prompts.";
      }
    } else if (skipPermissions) {
      rules = "WARNING: this run will NOT ask for permissions.";
    }
    const summary = [
      `Run the saved shortcut "${taskName(record)}" in a new window${start}.`,
      rules,
      `Prompt: ${record.prompt}`,
    ].filter(Boolean).join("\n");

    if (url) await ctx.gate.checkUrl(url);
    const grant = await ctx.gate.require("agent.shortcut", {
      ...(tab ? { tabId: tab.tabId, url: tab.url } : { url: url || "about:blank" }),
      actionData: { text: summary },
    });
    await grant.verify();
    if (ctx.signal?.aborted) throw new ToolError("The call was cancelled.", "call.cancelled");

    // Run exactly what was confirmed, even if the shortcut was edited during the prompt.
    const latest = await getShortcut(record.id);
    if (!latest || latest.prompt !== record.prompt || latest.url !== record.url ||
        latest.model !== record.model) {
      throw new ToolError("The shortcut changed while waiting for confirmation. Try again.", "shortcut.changed");
    }
    try {
      await startShortcutRun(record, { skipPermissions, url, signal: ctx.signal, remote });
    } catch (error) {
      throw new ToolError(`The shortcut could not be started: ${error.message}`, "shortcut.start_failed");
    }
    return {
      output: JSON.stringify({
        success: true,
        message: "The shortcut was started in a new window. It runs on its own; its result is not returned here.",
        shortcut: { id: record.id, ...(record.command ? { command: record.command } : {}) },
      }),
    };
  },
};
