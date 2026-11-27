// SPDX-License-Identifier: AGPL-3.0-or-later
import { safeJson, tabEntry } from "../lib/context-text.js";
import { redactTabList } from "../safety/gate.js";

async function describeTabs(ctx) {
  return (await redactTabList(await ctx.tabs.listTabs(ctx.sessionId))).map(tabEntry);
}

export const handlers = {
  tabs_context: async (args, ctx) => {
    const group = await ctx.tabs.ensureGroup(ctx.sessionId, {
      name: ctx.sessionName,
      createIfEmpty: args.createIfEmpty === true,
    });
    if (!group) {
      return { output: "This session has no tab group yet. Call tabs_context with createIfEmpty set to true to open one." };
    }
    const availableTabs = await describeTabs(ctx);
    const current = availableTabs.find((t) => t.tabId === ctx.currentTabId) ?? availableTabs[0];
    const out = { availableTabs };
    if (current) out.selectedTabId = current.tabId;
    if (group.groupId !== null) out.tabGroupId = group.groupId;
    return { output: safeJson(out) };
  },

  tabs_create: async (args, ctx) => {
    await ctx.tabs.ensureGroup(ctx.sessionId, { name: ctx.sessionName, createIfEmpty: false });
    // With no group yet, the first tab created here starts one.
    let tabId;
    if (!ctx.tabs.tabIds(ctx.sessionId).length) {
      const group = await ctx.tabs.ensureGroup(ctx.sessionId, { name: ctx.sessionName, createIfEmpty: true });
      tabId = group.tabIds[0];
    } else {
      tabId = await ctx.tabs.createTab(ctx.sessionId);
    }
    return { output: `Opened a new blank tab with tabId ${tabId}.`, tabId };
  },

  tabs_close: async (args, ctx) => {
    await ctx.tabs.closeTab(ctx.sessionId, args.tabId);
    const remaining = await describeTabs(ctx);
    const tail = remaining.length
      ? `Remaining tabs: ${safeJson(remaining)}`
      : "No tabs remain, so the tab group is gone.";
    return { output: `Closed tab ${args.tabId}. ${tail}` };
  },
};
