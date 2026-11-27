// SPDX-License-Identifier: AGPL-3.0-or-later
// Single entry point for running browser tools, for both the chat and the bridge.
import { ToolError } from "../lib/errors.js";
import { coerceArgs } from "../lib/coerce.js";
import { formatTabContext } from "../lib/context-text.js";
import { ImageStore } from "../lib/image-store.js";
import { getSettings } from "../lib/settings.js";
import { tabGroups } from "../lib/tab-groups.js";
import { createGate, redactTabList } from "../safety/gate.js";
import * as indicator from "../safety/indicator-controller.js";

import * as batch from "./batch.js";
import * as computer from "./computer.js";
import * as consoleTools from "./console.js";
import * as find from "./find.js";
import * as form from "./form.js";
import * as gif from "./gif.js";
import * as javascript from "./javascript.js";
import * as navigate from "./navigate.js";
import * as network from "./network.js";
import * as plan from "./plan.js";
import * as read from "./read.js";
import * as shortcuts from "./shortcuts.js";
import * as tabs from "./tabs.js";
import * as upload from "./upload.js";
import * as windowTools from "./window.js";

const MODULES = [
  batch, computer, consoleTools, find, form, gif, javascript, navigate, network,
  plan, read, shortcuts, tabs, upload, windowTools,
];

const IDLE_MS = 20000;
/** A remote client's approved plan does not outlive this long without a call. */
export const PLAN_IDLE_MS = 10 * 60 * 1000;
const RECORDED = new Set(["computer", "navigate"]);

let handlerTable = null;
function handlerFor(name) {
  handlerTable ??= Object.assign(Object.create(null), ...MODULES.map((m) => m.handlers));
  return handlerTable[name];
}

let schemaPromise = null;
function loadSchemas() {
  schemaPromise ??= (async () => {
    const url = new URL("./schemas.json", import.meta.url);
    if (url.protocol === "file:") {
      const { readFile } = await import("node:fs/promises"); // unit tests only
      return JSON.parse(await readFile(url, "utf8")).tools;
    }
    return (await (await fetch(url)).json()).tools;
  })();
  schemaPromise.catch(() => { schemaPromise = null; });
  return schemaPromise;
}

const isDisabled = (name, settings) => name === "javascript_tool" && settings?.javascriptToolEnabled === false;

export async function listToolSchemas(surface) {
  const [tools, settings] = await Promise.all([loadSchemas(), getSettings()]);
  return structuredClone(tools.filter((t) => t.surfaces.includes(surface) && !isDisabled(t.name, settings)));
}

// ---------------------------------------------------------------- sessions

const sessionState = new Map(); // sessionId -> {images, plan, lastUsed}
const activity = new Map(); // sessionId -> {running, timer}

function stateFor(sessionId) {
  let state = sessionState.get(sessionId);
  if (!state) {
    state = { images: new ImageStore(), plan: { approved: false, domains: new Set() }, lastUsed: Date.now() };
    sessionState.set(sessionId, state);
  }
  return state;
}

export async function createContext(options) {
  const {
    surface, sessionId, sessionName, toolUseId, currentTabId, signal,
    permissionMode, plan: callerPlan, promptUser, llmComplete, permissionSurface,
  } = options;
  if (surface !== "chat" && surface !== "bridge") throw new Error(`unknown surface: ${surface}`);
  if (!sessionId) throw new Error("sessionId is required");
  const [settings] = await Promise.all([getSettings(), tabGroups.ready()]);
  const state = stateFor(sessionId);
  if (callerPlan) state.plan = callerPlan;
  if (surface === "bridge") {
    if (Date.now() - state.lastUsed > PLAN_IDLE_MS) clearPlan(state.plan);
    state.lastUsed = Date.now();
  }
  const ctx = {
    surface,
    permissionSurface,
    sessionId,
    sessionName: sessionName || sessionId,
    toolUseId,
    currentTabId,
    signal: signal ?? new AbortController().signal,
    // Remote controllers can never relax permissions.
    permissionMode: surface === "bridge" ? "confirm_each" : permissionMode ?? settings.permissionMode,
    plan: state.plan,
    promptUser,
    llmComplete,
    images: state.images,
    tabs: tabGroups,
    settings,
    gate: null,
  };
  ctx.gate = createGate(ctx);
  return ctx;
}

/** Mutated in place, so that calls already holding the plan lose it too. */
function clearPlan(plan) {
  plan.approved = false;
  plan.domains.clear();
}

/** Drop cached images, recordings and the approved plan of a finished session. */
export function disposeSession(sessionId) {
  const state = sessionState.get(sessionId);
  if (state) clearPlan(state.plan);
  sessionState.delete(sessionId);
  gif.clearRecordings(sessionId);
  endActivity(sessionId);
}

/**
 * Withdraw what was granted to every session whose id starts with `prefix`: approved plans
 * and recorded screenshots. Used on Stop and when the bridge connection ends.
 */
export function revokeSessions(prefix) {
  for (const [sessionId, state] of sessionState) {
    if (!sessionId.startsWith(prefix)) continue;
    clearPlan(state.plan);
    gif.clearRecordings(sessionId);
    endActivity(sessionId);
  }
}

// ---------------------------------------------------------------- indicator

const quietly = async (fn) => {
  try {
    await fn();
  } catch (e) {
    console.warn(e);
  }
};

function beginActivity(sessionId) {
  const a = activity.get(sessionId) ?? { running: 0, timer: null };
  clearTimeout(a.timer);
  a.running++;
  activity.set(sessionId, a);
  return a;
}

function finishActivity(sessionId, a) {
  a.running--;
  if (a.running > 0 || activity.get(sessionId) !== a) return;
  a.timer = setTimeout(() => endActivity(sessionId), IDLE_MS);
}

/** Hide the indicator now (idle timeout, user Stop, or end of session). */
export function endActivity(sessionId) {
  const a = activity.get(sessionId);
  if (!a) return;
  clearTimeout(a.timer);
  activity.delete(sessionId);
  quietly(() => indicator.hide(sessionId));
  quietly(() => tabGroups.setStatus(sessionId, "done"));
}

// ---------------------------------------------------------------- execution

const failure = (text, errorCode, tabId) => ({
  content: [{ type: "text", text }], isError: true, errorCode, tabId,
});

function toBlocks(result) {
  if (result.content) return result.content;
  if (result.isError) return [{ type: "text", text: result.output || "The tool failed." }];
  const blocks = [];
  if (result.output) blocks.push({ type: "text", text: result.output });
  for (const img of result.images ?? []) blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
  return blocks.length ? blocks : [{ type: "text", text: "ok" }];
}

async function availableTool(name, ctx) {
  const tool = (await loadSchemas()).find((t) => t.name === name);
  if (!tool || !tool.surfaces.includes(ctx.surface) || !handlerFor(name)) return null;
  return tool;
}

/** One tool call through the whole pipeline, without the bridge tab-context block. */
async function runCall(name, rawArgs, ctx) {
  let tool;
  let args;
  let imagesBefore;
  try {
    tool = await availableTool(name, ctx);
    if (!tool) return failure(`Unknown tool: ${String(name).slice(0, 80)}.`, "tool.unknown");
    if (isDisabled(name, ctx.settings)) return failure(`The user has turned off ${name}.`, "tool.disabled");
    if (ctx.signal?.aborted) return failure("The call was cancelled.", "call.cancelled");
    const takesTab = !!tool.inputSchema.properties?.tabId;
    let input = rawArgs ?? {};
    // Closing is destructive, so its target is never implied.
    if (takesTab && name !== "tabs_close" && input.tabId == null && ctx.currentTabId !== undefined) {
      input = { ...input, tabId: ctx.currentTabId };
    }
    args = coerceArgs(tool.inputSchema, input);
    if (takesTab && args.tabId !== undefined) await ctx.tabs.assertMember(ctx.sessionId, args.tabId);
  } catch (e) {
    if (e instanceof ToolError) return failure(e.message, e.code);
    console.error(e);
    return failure(`Could not start ${name}: ${e?.message ?? e}`, "tool.crashed");
  }

  const original = structuredClone(args);
  imagesBefore = new Set(ctx.images.keys());
  const active = beginActivity(ctx.sessionId);
  try {
    if (args.tabId !== undefined && name !== "tabs_close") {
      await quietly(() => indicator.showActive(args.tabId, ctx.sessionId));
    }
    await quietly(() => ctx.tabs.setStatus(ctx.sessionId, "working"));

    let result;
    try {
      result = (await handlerFor(name)(args, ctx)) ?? {};
    } catch (e) {
      if (!(e instanceof ToolError)) console.error(`${name} failed`, e);
      result = e instanceof ToolError
        ? { isError: true, output: e.message, errorCode: e.code }
        : { isError: true, output: `${name} failed: ${e?.message ?? e}`, errorCode: "tool.crashed" };
    }

    // Applies to failures too: error text can carry page content.
    const tabId = result.tabId ?? args.tabId;
    if (tabId !== undefined && name !== "tabs_close") {
      try {
        await ctx.gate.checkAfter(tabId);
      } catch (e) {
        for (const id of [...ctx.images.keys()]) if (!imagesBefore.has(id)) ctx.images.delete(id);
        return failure(e.message, e.code ?? "site.blocked_after_action", tabId);
      }
    }

    if (!result.isError && RECORDED.has(name)) {
      await quietly(() => gif.recordAction({ tool: name, args: original, ctx, result, tabId }));
    }
    const out = { content: toBlocks(result), isError: !!result.isError, tabId };
    if (result.errorCode) out.errorCode = result.errorCode;
    return out;
  } finally {
    finishActivity(ctx.sessionId, active);
  }
}

/** The session's tab list, with details of blocked pages withheld. */
async function tabContextBlock(executedOn, ctx) {
  const safe = await redactTabList(await ctx.tabs.listTabs(ctx.sessionId));
  return { type: "text", text: formatTabContext(executedOn, safe) };
}

export async function executeTool(name, args, ctx) {
  ctx.runTool = (inner, input) => runCall(inner, input, ctx);
  ctx.hasTool = async (inner) => !!(await availableTool(inner, ctx)) && !isDisabled(inner, ctx.settings);
  const { content, isError, errorCode, tabId } = await runCall(name, args, ctx);
  const state = sessionState.get(ctx.sessionId);
  // The idle time of a plan starts when the last call ends.
  if (state) state.lastUsed = Date.now();
  const out = { content: [...content], isError };
  if (errorCode) out.errorCode = errorCode;
  if (ctx.surface === "bridge" && !isError) {
    await quietly(async () => {
      const block = await tabContextBlock(tabId, ctx);
      // Text goes before any images.
      const firstImage = out.content.findIndex((b) => b.type === "image");
      if (name === "browser_batch" || firstImage < 0) out.content.push(block);
      else out.content.splice(firstImage, 0, block);
    });
  }
  return out;
}
