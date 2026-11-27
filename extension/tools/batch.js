// SPDX-License-Identifier: AGPL-3.0-or-later
// browser_batch. The registry supplies ctx.runTool(name, input), which runs one call
// through the full pipeline (coercion, membership, permissions, post-call checks).

const MAX_ACTIONS = 50;
const SETTLE_MAX_MS = 3000;
const SETTLE_POLL_MS = 100;
const BLOCK_CODES = {
  "site.blocked": "batch.site_blocked",
  "site.check_failed": "batch.site_blocked",
  "site.blocked_after_action": "batch.blocked_after_action",
};

const errorResult = (text, errorCode) => ({ content: [{ type: "text", text }], isError: true, errorCode });

const labelOf = ({ name, input }) =>
  typeof input?.action === "string" ? `${name}:${input.action}` : name;

async function waitWhileLoading(tabId, signal) {
  const deadline = Date.now() + SETTLE_MAX_MS;
  while (Date.now() < deadline && !signal?.aborted) {
    let tab;
    try {
      tab = await browser.tabs.get(tabId);
    } catch {
      return;
    }
    if (tab.status !== "loading") return;
    await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
  }
}

function validate(actions) {
  if (!Array.isArray(actions) || !actions.length || actions.length > MAX_ACTIONS) {
    return errorResult(`"actions" must list between 1 and ${MAX_ACTIONS} calls.`, "batch.invalid");
  }
  for (const [i, a] of actions.entries()) {
    if (!a || typeof a.name !== "string" || !a.input || typeof a.input !== "object" || Array.isArray(a.input)) {
      return errorResult(`Item ${i + 1} needs a "name" string and an "input" object.`, "batch.invalid");
    }
    if (a.name === "browser_batch") {
      return errorResult(`Item ${i + 1}: batches cannot be nested.`, "batch.invalid");
    }
  }
  return null;
}

export const handlers = {
  browser_batch: async ({ actions }, ctx) => {
    const invalid = validate(actions);
    if (invalid) return invalid;
    if (typeof ctx.runTool !== "function") return errorResult("Batches are not available here.", "batch.unavailable");
    for (const [i, a] of actions.entries()) {
      if (ctx.hasTool && !(await ctx.hasTool(a.name))) {
        return errorResult(`Item ${i + 1}: unknown or unavailable tool "${a.name.slice(0, 80)}". Nothing was run.`, "batch.unknown_tool");
      }
    }

    const imagesBefore = new Set(ctx.images?.keys() ?? []);
    const done = []; // per completed item: {label, text, images}
    let lastTabId;

    const stop = (index, cause, code) => {
      const label = labelOf(actions[index]);
      const head = `Batch stopped at item ${index + 1} of ${actions.length} (${label}): ${cause}\n` +
        `Completed: ${done.length}. Not run: ${actions.length - index - 1}.`;
      const content = [{ type: "text", text: head }];
      for (const item of done) {
        const note = item.images.length ? "\n(image left out because the batch failed)" : "";
        content.push({ type: "text", text: item.text + note });
      }
      return { content, isError: true, errorCode: code, tabId: lastTabId };
    };

    // A blocked page taints everything gathered so far, so nothing is returned.
    const blocked = (index, cause, code) => {
      for (const id of [...(ctx.images?.keys() ?? [])]) {
        if (!imagesBefore.has(id)) ctx.images.delete(id);
      }
      const result = errorResult(
        `Batch stopped at item ${index + 1} of ${actions.length}: ${cause} Earlier results were discarded.`,
        code,
      );
      return { ...result, tabId: lastTabId };
    };

    for (const [i, action] of actions.entries()) {
      if (ctx.signal?.aborted) return stop(i, "the batch was cancelled.", "batch.cancelled");
      if (i > 0 && lastTabId !== undefined) await waitWhileLoading(lastTabId, ctx.signal);
      if (ctx.signal?.aborted) return stop(i, "the batch was cancelled.", "batch.cancelled");

      const target = Number(action.input.tabId ?? ctx.currentTabId);
      if (ctx.tabs?.tabIds(ctx.sessionId).includes(target)) {
        try {
          await ctx.gate.checkAfter(target);
        } catch (e) {
          return blocked(i, e.message, "batch.blocked_after_action");
        }
      }

      let result;
      try {
        result = await ctx.runTool(action.name, action.input);
      } catch (e) {
        return stop(i, e?.message ?? String(e), "batch.crashed");
      }
      const text = result.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      if (result.isError) {
        if (Object.hasOwn(BLOCK_CODES, result.errorCode)) return blocked(i, text, BLOCK_CODES[result.errorCode]);
        return stop(i, text, result.errorCode === "call.cancelled" ? "batch.cancelled" : "batch.step_failed");
      }
      if (result.tabId !== undefined) lastTabId = result.tabId;
      done.push({
        text: `[${labelOf(action)}] ${text || "ok"}`,
        images: result.content.filter((b) => b.type === "image"),
      });
    }

    return {
      content: done.flatMap((item) => [{ type: "text", text: item.text }, ...item.images]),
      tabId: lastTabId,
    };
  },
};
