// SPDX-License-Identifier: AGPL-3.0-or-later
// read_page and get_page_text, plus the shared plumbing every page tool uses to talk to
// the content scripts (frame routing, refs, permission and overlay helpers).
import { ToolError } from "../lib/errors.js";

const PAGE_TIMEOUT_MS = 45000;
const DEFAULT_MAX_CHARS = 50000;
const DEFAULT_DEPTH = 15;
const MAX_NODES = 10000;
const MAX_FRAMES = 40;
const MAX_FRAME_NESTING = 6;
const CONTENT_FILES = ["/content/sensitive-rules.js", "/content/a11y-tree.js", "/content/page-actions.js"];

// ------------------------------------------------------------------ pure helpers

/** "ref_3" is in the top frame; "f12_ref_3" is element ref_3 of frame 12. */
export function parseRef(ref) {
  const match = /^(?:f(\d+)_)?(ref_\d+)$/.exec(String(ref ?? "").trim());
  if (!match) throw new ToolError(`"${String(ref).slice(0, 60)}" is not an element reference.`, "args.invalid");
  return { frameId: match[1] ? Number(match[1]) : 0, local: match[2] };
}

export function framePrefix(frameId) {
  return frameId ? `f${frameId}_` : "";
}

/** Cut at the last full line before the limit and explain what was left out. */
export function truncateTree(text, maxChars) {
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf("\n", maxChars);
  const kept = text.slice(0, cut > 0 ? cut : maxChars);
  return `${kept}\n[Tree truncated at ${maxChars} characters; the full tree has ${text.length}. ` +
    `Use ref_id to read one part, lower depth, use filter "interactive", or raise max_chars ` +
    `(default ${DEFAULT_MAX_CHARS}).]`;
}

// Characters that print nothing: controls other than tab and newline, soft hyphens,
// direction overrides and other format characters (the two joiners stay).
const UNPRINTABLE = /(?![\t\n\u200C\u200D])[\p{Cc}\p{Cf}]/gu;
const FENCE = "```";

/**
 * Tidy extracted page text: one kind of line break, no invisible characters, single
 * spaces, no indentation and at most one blank line in a row. Between ``` lines (the
 * page's preformatted blocks) spacing is left as it is.
 */
export function normalizeText(text) {
  const lines = String(text ?? "")
    .replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n")
    .replace(UNPRINTABLE, "")
    .split("\n");
  const out = [];
  let preformatted = false;
  let gap = false;
  for (const raw of lines) {
    const fence = raw.trim() === FENCE;
    const line = preformatted && !fence ? raw.trimEnd() : raw.replace(/[\t\p{Zs}]+/gu, " ").trim();
    if (!line && !preformatted) {
      gap = out.length > 0;
      continue;
    }
    if (gap) out.push("");
    gap = false;
    out.push(line);
    if (fence) preformatted = !preformatted;
  }
  return out.join("\n");
}

export function truncateText(text, maxChars) {
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf("\n", maxChars);
  const kept = text.slice(0, cut > 0 ? cut : maxChars);
  return `${kept}\n\n[Text truncated at ${maxChars} characters; the full text has ${text.length}. ` +
    "Raise max_chars, or use find or read_page to reach a specific part.]";
}

const oneLine = (s) => String(s ?? "").replace(/[\r\n\u0085\u2028\u2029]+/g, " ").trim();

// ------------------------------------------------------------------ shared plumbing

export function checkAborted(ctx) {
  if (ctx?.signal?.aborted) throw new ToolError("The tool call was cancelled.", "call.cancelled");
}

export async function resolveTabId(args, ctx) {
  const tabId = args.tabId ?? ctx.currentTabId;
  if (typeof tabId !== "number" || !Number.isInteger(tabId)) {
    throw new ToolError("tabId is required. Call tabs_context to get tab IDs.", "args.invalid");
  }
  await ctx.tabs.assertMember(ctx.sessionId, tabId);
  return tabId;
}

/** Run fn with the agent's overlays hidden. */
export async function hidden(tabId, fn) {
  let indicator = null;
  try {
    indicator = await import("../safety/indicator-controller.js");
  } catch {
    indicator = null;
  }
  return indicator?.withHidden ? indicator.withHidden(tabId, fn) : fn();
}

export async function showCursor(tabId, x, y) {
  try {
    const indicator = await import("../safety/indicator-controller.js");
    await indicator.moveCursor(tabId, x, y);
  } catch {
    // The cursor is cosmetic.
  }
}

function withTimeout(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, new ToolError("The tool call was cancelled.", "call.cancelled"));
    const timer = setTimeout(() => finish(reject, new ToolError(
      "The page did not answer in time. It may be busy or showing a dialog.", "page.timeout")), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then((v) => finish(resolve, v), (e) => finish(reject, e));
  });
}

const NOT_DELIVERED = /receiving end does not exist|could not establish connection/i;
const UNLOADED = /actor .*destroyed|message manager disconnected|went out of scope|context unloaded/i;

async function inject(tabId, frameId) {
  try {
    for (const file of CONTENT_FILES) {
      await browser.tabs.executeScript(tabId, {
        file, frameId, matchAboutBlank: true, runAt: "document_end",
      });
    }
  } catch (error) {
    throw new ToolError(
      "This page cannot be automated (browser pages, extension pages, the add-on store and some " +
      `viewers are off limits), or the frame is gone. Details: ${error.message}`, "page.unscriptable");
  }
}

/** Send one command to the page scripts of a frame and return its result. */
export async function sendPage(tabId, frameId, cmd, payload = {}, { signal, timeout = PAGE_TIMEOUT_MS } = {}) {
  const message = { ...payload, ns: "page", cmd };
  for (let attempt = 0; ; attempt++) {
    let reply;
    try {
      reply = await withTimeout(browser.tabs.sendMessage(tabId, message, { frameId }), timeout, signal);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      // Only a message that certainly never arrived may be sent again.
      if (UNLOADED.test(error.message)) {
        throw new ToolError("The page navigated or closed while the command was running.", "page.unloaded");
      }
      if (!NOT_DELIVERED.test(error.message)) {
        throw new ToolError(`Could not reach the page: ${error.message}`, "page.unreachable");
      }
      reply = undefined;
    }
    if (reply === undefined) {
      if (attempt > 0) {
        throw new ToolError("The page tools are not available in this page. Reload it and try again.", "page.unreachable");
      }
      await inject(tabId, frameId);
      continue;
    }
    if (!reply.ok) throw new ToolError(reply.error, reply.code);
    return reply.result;
  }
}

export async function listFrames(tabId) {
  try {
    return (await browser.webNavigation.getAllFrames({ tabId })) || [];
  } catch {
    return [];
  }
}

const isWebUrl = (url) => /^(https?:|blob:https?:)/i.test(url ?? "");
const INHERITING = /^(about:(blank|srcdoc)|data:)/i;

/**
 * The address that stands for a frame's content. about:blank, about:srcdoc and data:
 * frames count as their nearest ancestor with a web address.
 */
export function effectiveFrameUrl(frames, frame) {
  let current = frame;
  for (let i = 0; current && i < 64; i++) {
    if (!INHERITING.test(current.url)) return current.url;
    const parent = frames.find((f) => f.frameId === current.parentFrameId);
    if (!parent) return current.url;
    current = parent;
  }
  return frame.url;
}

export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
}

async function frameState(ctx, tabId, frameId) {
  const frames = await listFrames(tabId);
  const frame = frames.find((f) => f.frameId === frameId);
  if (!frame) throw new ToolError("That frame no longer exists. Read the page again.", "element.unknown_ref");
  const top = frames.find((f) => f.frameId === 0);
  const topUrl = top ? effectiveFrameUrl(frames, top) : (await browser.tabs.get(tabId)).url;
  const url = effectiveFrameUrl(frames, frame);
  if (isWebUrl(url)) await ctx.gate.checkUrl(url);
  else if (!INHERITING.test(url)) {
    throw new ToolError("The agent cannot act on this kind of embedded frame.", "page.restricted");
  }
  return { url, topUrl, origin: originOf(url), foreign: isWebUrl(url) && originOf(url) !== originOf(topUrl) };
}

/** The identity of the document currently in a frame. */
export function documentOf(tabId, frameId, ctx) {
  return sendPage(tabId, frameId, "doc", {}, { signal: ctx.signal });
}

/**
 * Permission to read or operate a child frame. A frame of another origin needs its own
 * gate decision of the same type. Returns {docId, origin, prompted}: send commands to the
 * frame with `expectDoc: docId`, so that they fail if the frame has moved on.
 * `cache` (a Map) lets one operation ask once per origin.
 */
export async function requireFrame(ctx, tabId, frameId, type, { actionData, cache } = {}) {
  if (!frameId) return undefined;
  // The document is identified first: if the frame navigates after the address is read,
  // commands bound to this document fail.
  const { docId } = await documentOf(tabId, frameId, ctx);
  const state = await frameState(ctx, tabId, frameId);
  let prompted = false;
  if (state.foreign) {
    const key = `${type} ${state.origin}`;
    let pending = cache?.get(key);
    if (!pending) {
      pending = ctx.gate.require(type, {
        url: state.url, actionData: { ...actionData, frameOf: state.topUrl },
      });
      pending.catch(() => {});
      cache?.set(key, pending);
    }
    prompted = (await pending)?.prompted === true;
  }
  return { docId, origin: state.origin, prompted };
}

/** After extraction: the frame must still be on the origin that was checked. */
export async function recheckFrame(ctx, tabId, frameId, binding) {
  if (!binding) return;
  const state = await frameState(ctx, tabId, frameId);
  if (state.origin !== binding.origin) {
    throw new ToolError("An embedded frame moved to another site while it was being read.", "page.site_changed");
  }
}

async function frameIsVisible(ctx, tabId, frames, frame) {
  let current = frame;
  for (let i = 0; current && current.frameId !== 0 && i < 64; i++) {
    try {
      const reply = await sendPage(tabId, current.parentFrameId, "frameVisible",
        { childFrameId: current.frameId }, { signal: ctx.signal, timeout: 5000 });
      if (reply?.visible === false) return false;
    } catch (error) {
      if (error.code === "call.cancelled") throw error;
      return true; // when unsure, it counts as visible
    }
    current = frames.find((f) => f.frameId === current.parentFrameId);
  }
  return true;
}

/**
 * Refuses a capture whose pixels would include a visible blocked or denied frame, and asks
 * for visible "always ask" frames. `approved` holds origins already approved for this
 * capture; with prompt false, anything that would need asking is refused.
 */
export async function assertCaptureAllowed(ctx, tabId, { approved = new Set(), prompt = true } = {}) {
  const frames = await listFrames(tabId);
  const top = frames.find((f) => f.frameId === 0);
  if (!top) return;
  const topUrl = effectiveFrameUrl(frames, top);
  for (const frame of frames) {
    if (frame.frameId === 0) continue;
    const url = effectiveFrameUrl(frames, frame);
    if (!isWebUrl(url) || originOf(url) === originOf(topUrl)) continue;
    const status = await ctx.gate.frameStatus(url);
    if (status === "ok" || (status === "ask" && approved.has(originOf(url)))) continue;
    if (!(await frameIsVisible(ctx, tabId, frames, frame))) continue;
    if (status === "blocked" || !prompt) {
      throw new ToolError(
        "An embedded frame from a blocked or protected site is visible, so the page was not captured.",
        "frame.blocks_capture");
    }
    await ctx.gate.require("page.view", { url, actionData: { frameOf: topUrl } });
    approved.add(originOf(url));
  }
}

/** Run a capture with the frame check before it and again after it. */
export async function guardedCapture(ctx, tabId, capture) {
  const approved = new Set();
  await assertCaptureAllowed(ctx, tabId, { approved });
  const before = new Set(ctx.images?.keys() ?? []);
  try {
    const value = await capture();
    await assertCaptureAllowed(ctx, tabId, { approved, prompt: false });
    return value;
  } catch (error) {
    // A refused capture must not stay behind in the session's image store.
    for (const id of [...(ctx.images?.keys() ?? [])]) if (!before.has(id)) ctx.images.delete(id);
    throw error;
  }
}

/** Position of a frame's viewport inside the top frame's viewport. */
export async function frameOffset(tabId, frameId) {
  const offset = { x: 0, y: 0 };
  if (!frameId) return offset;
  const frames = await listFrames(tabId);
  let current = frames.find((f) => f.frameId === frameId);
  for (let i = 0; current && current.frameId !== 0 && i < MAX_FRAME_NESTING * 2; i++) {
    const part = await sendPage(tabId, current.parentFrameId, "frameOffset", { childFrameId: current.frameId });
    offset.x += part.x;
    offset.y += part.y;
    current = frames.find((f) => f.frameId === current.parentFrameId);
  }
  return offset;
}

/**
 * Collect the tree of a frame and splice child frame trees in place. `request` is
 * injectable for tests. Returns {lines, records, viewport, truncatedNodes}.
 */
export async function assembleTree(request, rootFrameId, options) {
  const records = [];
  let truncatedNodes = false;
  let frameCount = 0;
  let nodeCount = 0;

  async function visit(frameId, frameOptions, nesting, element) {
    const part = await request(frameId, {
      ...frameOptions, prefix: framePrefix(frameId), maxNodes: MAX_NODES - nodeCount,
    }, element);
    if (part.error === "element.unknown_ref") {
      throw new ToolError("That ref_id is unknown or the element is gone. Read the page again.", "element.unknown_ref");
    }
    nodeCount += part.lines.length;
    truncatedNodes ||= !!part.truncatedNodes;
    if (part.records) records.push(...part.records);
    const lines = [];
    let copied = 0;
    for (const child of part.frames || []) {
      while (copied < child.index) lines.push(part.lines[copied++]);
      if (nesting >= MAX_FRAME_NESTING || frameCount >= MAX_FRAMES || nodeCount >= MAX_NODES) continue;
      frameCount++;
      const indent = " ".repeat(child.depth);
      try {
        const sub = await visit(child.frameId, {
          ...frameOptions, refId: undefined, depth: frameOptions.depth - child.depth,
        }, nesting + 1, child);
        for (const line of sub.lines) lines.push(indent + line);
      } catch (error) {
        if (error.code === "call.cancelled") throw error;
        let why = "not readable";
        if (/^site\.blocked|^frame\.blocks_capture$/.test(error.code || "")) why = "withheld: blocked site";
        else if (error.code === "permission.refused") why = "withheld: no permission for the embedded site";
        else if (error.code === "frame.hidden") why = "not shown: hidden frame from another site";
        lines.push(`${indent}[frame content ${why}]`);
      }
    }
    while (copied < part.lines.length) lines.push(part.lines[copied++]);
    return { lines, viewport: part.viewport };
  }

  const root = await visit(rootFrameId, options, 0);
  return { lines: root.lines, viewport: root.viewport, records, truncatedNodes };
}

export async function collectTree(tabId, ctx, { filter, depth = DEFAULT_DEPTH, refId, records = false } = {}) {
  const target = refId ? parseRef(refId) : null;
  const cache = new Map();
  const request = async (frameId, options, element) => {
    checkAborted(ctx);
    if (!frameId) return sendPage(tabId, 0, "tree", { options }, { signal: ctx.signal });
    // A frame the user cannot see is not worth a permission question.
    if (element && element.visible === false && (await frameState(ctx, tabId, frameId)).foreign) {
      throw new ToolError("Hidden frame.", "frame.hidden");
    }
    const binding = await requireFrame(ctx, tabId, frameId, "page.view", { cache });
    const part = await sendPage(tabId, frameId, "tree", { options, expectDoc: binding.docId },
      { signal: ctx.signal });
    await recheckFrame(ctx, tabId, frameId, binding);
    return part;
  };
  return assembleTree(request, target ? target.frameId : 0, {
    filter, depth, records, refId: target?.local,
  });
}

/** Require a permission, then read inside the hidden-overlay window with a TOCTOU check. */
export async function guardedRead(ctx, tabId, fn) {
  const grant = await ctx.gate.require("page.view", { tabId });
  return hidden(tabId, async () => {
    await grant.verify();
    const value = await fn();
    // A navigation during extraction must not leak another site's content.
    await grant.verify();
    return value;
  });
}

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

// ------------------------------------------------------------------ handlers

async function readPage(args, ctx) {
  const tabId = await resolveTabId(args, ctx);
  const maxChars = positive(args.max_chars, DEFAULT_MAX_CHARS);
  const depth = Number.isFinite(args.depth) && args.depth >= 0 ? Math.floor(args.depth) : DEFAULT_DEPTH;
  const tree = await guardedRead(ctx, tabId, () => collectTree(tabId, ctx, {
    filter: args.filter, depth, refId: args.ref_id || undefined,
  }));
  let body = tree.lines.join("\n");
  body = body ? truncateTree(body, maxChars) : "(no matching elements)";
  if (tree.truncatedNodes) body += `\n[Stopped after ${MAX_NODES} elements.]`;
  return { output: `${body}\n\nViewport: ${tree.viewport.width}x${tree.viewport.height}`, tabId };
}

async function getPageText(args, ctx) {
  const tabId = await resolveTabId(args, ctx);
  const maxChars = positive(args.max_chars, DEFAULT_MAX_CHARS);
  const page = await guardedRead(ctx, tabId, () => sendPage(tabId, 0, "text", {}, { signal: ctx.signal }));
  const text = normalizeText(page.text);
  if (text.length < 10) {
    throw new ToolError(
      "No readable text was found. The page may be drawn with images or canvas, or live inside a " +
      "frame; try a screenshot or read_page.", "page.no_text");
  }
  return {
    output: [
      `Title: ${oneLine(page.title)}`,
      `URL: ${oneLine(page.url)}`,
      `Source element: ${page.source}`,
      "---",
      truncateText(text, maxChars),
    ].join("\n"),
    tabId,
  };
}

export const handlers = {
  read_page: readPage,
  get_page_text: getPageText,
};
