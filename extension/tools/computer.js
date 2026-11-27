// SPDX-License-Identifier: AGPL-3.0-or-later
// The `computer` tool: screenshots, zoom and simulated mouse and keyboard input.
import { ToolError } from "../lib/errors.js";
import {
  assertCaptureAllowed, checkAborted, documentOf, frameOffset, framePrefix, guardedCapture, hidden,
  parseRef, requireFrame, resolveTabId, sendPage, showCursor,
} from "./read.js";
import {
  captureRaw, captureRegion, captureScreenshot, newImageId, toCssCoords, toShotPoint,
} from "./screenshot.js";

const TICK_PX = 100;
const MAX_FRAME_DEPTH = 8;
const MAX_KEY_STROKES = 2000;
const PER_CHARACTER_LIMIT = 2000;

const CLICKS = {
  left_click: { count: 1, label: "Clicked" },
  right_click: { count: 1, label: "Right-clicked", button: "right" },
  double_click: { count: 2, label: "Double-clicked" },
  triple_click: { count: 3, label: "Triple-clicked" },
};

// ------------------------------------------------------------------ key parsing (pure)

const MODIFIER_NAMES = {
  ctrl: "ctrl", control: "ctrl", shift: "shift", alt: "alt", option: "alt",
  cmd: "meta", meta: "meta", command: "meta", win: "meta", windows: "meta", super: "meta",
};

const named = (key, code, keyCode) => ({ key, code, keyCode });

const NAMED_KEYS = {
  enter: named("Enter", "Enter", 13),
  return: named("Enter", "Enter", 13),
  kp_enter: named("Enter", "NumpadEnter", 13),
  tab: named("Tab", "Tab", 9),
  backspace: named("Backspace", "Backspace", 8),
  delete: named("Delete", "Delete", 46),
  del: named("Delete", "Delete", 46),
  escape: named("Escape", "Escape", 27),
  esc: named("Escape", "Escape", 27),
  space: named(" ", "Space", 32),
  insert: named("Insert", "Insert", 45),
  home: named("Home", "Home", 36),
  end: named("End", "End", 35),
  pageup: named("PageUp", "PageUp", 33),
  page_up: named("PageUp", "PageUp", 33),
  pagedown: named("PageDown", "PageDown", 34),
  page_down: named("PageDown", "PageDown", 34),
  arrowleft: named("ArrowLeft", "ArrowLeft", 37),
  left: named("ArrowLeft", "ArrowLeft", 37),
  arrowup: named("ArrowUp", "ArrowUp", 38),
  up: named("ArrowUp", "ArrowUp", 38),
  arrowright: named("ArrowRight", "ArrowRight", 39),
  right: named("ArrowRight", "ArrowRight", 39),
  arrowdown: named("ArrowDown", "ArrowDown", 40),
  down: named("ArrowDown", "ArrowDown", 40),
};
for (let i = 1; i <= 24; i++) NAMED_KEYS[`f${i}`] = named(`F${i}`, `F${i}`, 111 + i);

const CHARACTER_ALIASES = {
  plus: "+", minus: "-", equal: "=", equals: "=", add: "+", subtract: "-",
  kp_add: "+", kp_subtract: "-", kp_0: "0", numpad0: "0", numpadadd: "+", numpadsubtract: "-",
};

// US layout: [unshifted, shifted, code, Firefox keyCode].
const PUNCTUATION = [
  ["-", "_", "Minus", 173], ["=", "+", "Equal", 61], ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221], ["\\", "|", "Backslash", 220], [";", ":", "Semicolon", 59],
  ["'", '"', "Quote", 222], [",", "<", "Comma", 188], [".", ">", "Period", 190],
  ["/", "?", "Slash", 191], ["`", "~", "Backquote", 192],
];
const SHIFTED_DIGITS = ")!@#$%^&*(";

/** Key description for one character, or {insert} when no key is known for it. */
export function charStroke(ch) {
  if (ch === "\n" || ch === "\r") return { ...NAMED_KEYS.enter };
  if (ch === "\t") return { ...NAMED_KEYS.tab };
  if (ch === " ") return { ...NAMED_KEYS.space };
  if (/^[a-z]$/i.test(ch)) {
    const upper = ch.toUpperCase();
    return { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0), ...(ch === upper && { shift: true }) };
  }
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: 48 + Number(ch) };
  const digit = ch.length === 1 ? SHIFTED_DIGITS.indexOf(ch) : -1;
  if (digit >= 0) return { key: ch, code: `Digit${digit}`, keyCode: 48 + digit, shift: true };
  for (const [plain, shifted, code, keyCode] of PUNCTUATION) {
    if (ch === plain) return { key: ch, code, keyCode };
    if (ch === shifted) return { key: ch, code, keyCode, shift: true };
  }
  return { insert: ch };
}

function shiftedCharacter(ch) {
  if (/^[a-z]$/.test(ch)) return ch.toUpperCase();
  if (/^[0-9]$/.test(ch)) return SHIFTED_DIGITS[Number(ch)];
  const pair = PUNCTUATION.find(([plain]) => plain === ch);
  return pair ? pair[1] : ch;
}

export function parseModifiers(text) {
  const result = {};
  for (const part of String(text ?? "").split("+").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (!Object.hasOwn(MODIFIER_NAMES, part)) {
      throw new ToolError(`modifiers: unknown modifier "${part}".`, "args.invalid");
    }
    result[MODIFIER_NAMES[part]] = true;
  }
  return result;
}

const lookupName = (table, name) => (Object.hasOwn(table, name) ? table[name] : undefined);

function modifierStroke(flag) {
  const data = {
    ctrl: named("Control", "ControlLeft", 17), shift: named("Shift", "ShiftLeft", 16),
    alt: named("Alt", "AltLeft", 18), meta: named("Meta", "MetaLeft", 224),
  };
  return { ...data[flag] };
}

/** One whitespace-free token: a key name, a '+' chord, or literal text. */
export function parseKeyToken(token) {
  const lower = token.toLowerCase();
  const single = lookupName(NAMED_KEYS, lower);
  if (single) return { ...single };
  const alias = lookupName(CHARACTER_ALIASES, lower);
  if (alias) return charStroke(alias);
  if (lookupName(MODIFIER_NAMES, lower)) return modifierStroke(MODIFIER_NAMES[lower]);
  if ([...token].length === 1) return charStroke(token);

  // "ctrl++" means ctrl and the plus key.
  const plusKey = token.endsWith("++");
  const parts = (plusKey ? token.slice(0, -2) : token).split("+");
  const last = plusKey ? "+" : parts.pop();
  const isChord = parts.length > 0 && parts.every((p) => lookupName(MODIFIER_NAMES, p.toLowerCase()));
  if (!isChord) return { insert: token };

  const mods = parseModifiers(parts.join("+"));
  const lastLower = last.toLowerCase();
  const key = lookupName(NAMED_KEYS, lastLower);
  if (key) return { ...key, ...mods };
  if (lookupName(MODIFIER_NAMES, lastLower)) {
    return { ...modifierStroke(MODIFIER_NAMES[lastLower]), ...mods };
  }
  let ch = lookupName(CHARACTER_ALIASES, lastLower) ?? last;
  if ([...ch].length !== 1) throw new ToolError(`text: unknown key "${last}" in "${token}".`, "args.invalid");
  if (/^[A-Z]$/.test(ch)) ch = ch.toLowerCase();
  if (mods.shift) ch = shiftedCharacter(ch);
  const stroke = charStroke(ch);
  if (stroke.insert !== undefined) {
    return { key: ch, code: "", keyCode: 0, ...mods };
  }
  // "ctrl+?" implies shift even though it was not written.
  return { ...stroke, ...mods };
}

export function parseKeys(text) {
  return String(text).split(/\s+/).filter(Boolean).map(parseKeyToken);
}

export function isZoomChord(stroke) {
  if (!(stroke.ctrl || stroke.meta) || stroke.alt) return false;
  if (stroke.shift) return stroke.key === "+";
  return ["+", "=", "-", "0"].includes(stroke.key);
}

/** "normal" or "bypass" when the whole key input is a reload shortcut, else null. */
export function reloadKind(strokes) {
  if (strokes.length !== 1) return null;
  const s = strokes[0];
  const accel = !!(s.ctrl || s.meta);
  if (s.alt) return null;
  if (s.key === "F5") {
    if (s.meta) return null;
    return s.ctrl || s.shift ? "bypass" : "normal";
  }
  if (accel && String(s.key).toLowerCase() === "r") return s.shift ? "bypass" : "normal";
  return null;
}

/** Strokes for the `type` action. Very long text is inserted line by line. */
export function typeStrokes(text) {
  const normal = String(text).replace(/\r\n?/g, "\n");
  if (normal.length <= PER_CHARACTER_LIMIT) return Array.from(normal, charStroke);
  const strokes = [];
  normal.split("\n").forEach((line, i) => {
    if (i > 0) strokes.push(charStroke("\n"));
    if (line) strokes.push({ insert: line });
  });
  return strokes;
}

// ------------------------------------------------------------------ argument helpers

function numberList(value, length, field) {
  const list = Array.isArray(value) ? value.map(Number) : null;
  if (!list || list.length !== length || !list.every(Number.isFinite) || value.some((v) => v === "" || v === null)) {
    throw new ToolError(`${field} must be an array of ${length} numbers.`, "args.invalid");
  }
  return list;
}

function requireText(args) {
  if (typeof args.text !== "string" || !args.text) {
    throw new ToolError("text is required and must not be empty.", "args.invalid");
  }
  return args.text;
}

/** {ref} or {coordinate}; exactly one of them. */
function targetArgs(args, { refOnly = false } = {}) {
  const hasRef = args.ref !== undefined && args.ref !== null && args.ref !== "";
  const hasPoint = args.coordinate !== undefined && args.coordinate !== null;
  if (hasRef && hasPoint) throw new ToolError("Give either ref or coordinate, not both.", "args.invalid");
  if (refOnly && !hasRef) throw new ToolError("ref is required for this action.", "args.invalid");
  if (!hasRef && !hasPoint) throw new ToolError("Give a ref or a coordinate.", "args.invalid");
  return hasRef ? { ref: parseRef(args.ref) } : { point: numberList(args.coordinate, 2, "coordinate") };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ToolError("The tool call was cancelled.", "call.cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ------------------------------------------------------------------ frame routing

/**
 * Looks at what an action would hit, before permission is asked, following it into child
 * frames. Nothing is touched and nothing is returned to the model. Returns
 * Map(frameId -> {docId, key}).
 */
export async function probeTarget(ctx, tabId, frameId, payload) {
  const path = new Map();
  let current = frameId;
  let data = payload;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
    checkAborted(ctx);
    const { docId } = await documentOf(tabId, current, ctx);
    const result = await sendPage(tabId, current, "probe", { ...data, expectDoc: docId }, { signal: ctx.signal });
    path.set(current, { docId, key: result.key });
    if (!result.redirect) return path;
    current = result.redirect.frameId;
    data = { x: result.redirect.x, y: result.redirect.y };
  }
  throw new ToolError("Frames are nested too deeply at that point.", "frame.too_deep");
}

/**
 * Send a point or ref command, following the target into child frames. Each child frame
 * of another origin needs its own `type` permission. Coordinates in `payload` are relative
 * to the viewport of `frameId`. `path` comes from probeTarget; commands are bound to the
 * documents it saw, and with `strict` (the user was asked) also to the same elements.
 */
export async function routedAction(ctx, tabId, frameId, cmd, payload, {
  type, actionData, path = new Map(), strict = false,
} = {}) {
  const cache = new Map();
  let current = frameId;
  let data = payload;
  let mustMatch = strict;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
    checkAborted(ctx);
    const frame = await requireFrame(ctx, tabId, current, type, { actionData, cache });
    mustMatch ||= !!frame?.prompted;
    const seen = path.get(current);
    const result = await sendPage(tabId, current, cmd, {
      ...data,
      expectDoc: seen?.docId ?? frame?.docId,
      expectKey: mustMatch ? seen?.key : undefined,
    }, { signal: ctx.signal });
    if (!result.redirect) return { result, frameId: current };
    current = result.redirect.frameId;
    if (result.offset) {
      data = {
        ...data,
        startX: data.startX - result.offset.x, startY: data.startY - result.offset.y,
        x: data.x - result.offset.x, y: data.y - result.offset.y,
      };
    } else {
      data = { ...data, x: result.redirect.x, y: result.redirect.y };
    }
  }
  throw new ToolError("Frames are nested too deeply at that point.", "frame.too_deep");
}

/** Screenshot and click position for the permission prompt. Best effort. */
async function promptData(ctx, tabId, { point, ref, start }) {
  if (ctx.permissionMode === "no_prompts") return undefined;
  try {
    await assertCaptureAllowed(ctx, tabId, { prompt: false });
    const shot = await hidden(tabId, () => captureRaw(tabId));
    await assertCaptureAllowed(ctx, tabId, { prompt: false });
    const mapping = {
      shotWidth: shot.width, shotHeight: shot.height,
      viewportWidth: shot.viewportWidth, viewportHeight: shot.viewportHeight,
    };
    const data = {
      screenshot: { data: shot.data, mimeType: shot.mimeType, width: shot.width, height: shot.height },
    };
    let css = point;
    if (ref) {
      const spot = await sendPage(tabId, ref.frameId, "peek", { ref: ref.local });
      if (spot.inViewport) {
        const offset = await frameOffset(tabId, ref.frameId);
        css = [spot.x + offset.x, spot.y + offset.y];
      }
    }
    if (css) data.coordinate = toShotPoint(mapping, css);
    if (start) data.start = toShotPoint(mapping, start);
    return data;
  } catch {
    return undefined;
  }
}

async function showRefCursor(tabId, frameId, point) {
  try {
    const offset = await frameOffset(tabId, frameId);
    await showCursor(tabId, point.x + offset.x, point.y + offset.y);
  } catch {
    // The cursor is cosmetic.
  }
}

/** Input can navigate away before the page replies; that is not a failure. */
async function tolerateUnload(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error.code === "page.unloaded") return null;
    throw error;
  }
}

const UNLOADED_NOTE = " The page navigated or the frame closed while the input was being delivered.";

const withNotes = (text, notes) => (notes?.length ? `${text}\n${notes.join("\n")}` : text);

// ------------------------------------------------------------------ actions

async function doScreenshot(args, ctx, tabId) {
  const grant = await ctx.gate.require("page.view", { tabId });
  const shot = await guardedCapture(ctx, tabId, async () => {
    await grant.verify();
    const value = await captureScreenshot(tabId, ctx);
    await grant.verify();
    return value;
  });
  return screenshotResult(shot, "Captured a screenshot");
}

function screenshotResult(shot, lead) {
  const format = shot.mimeType.split("/")[1];
  return {
    output: `${lead} (${shot.width}x${shot.height}, ${format}). ID: ${shot.imageId}`,
    images: [{ data: shot.data, mimeType: shot.mimeType, imageId: shot.imageId }],
  };
}

async function doZoom(args, ctx, tabId) {
  const region = numberList(args.region, 4, "region");
  if (region[0] < 0 || region[1] < 0 || region[2] <= region[0] || region[3] <= region[1]) {
    throw new ToolError("region must be [x0, y0, x1, y1] with x1 > x0 >= 0 and y1 > y0 >= 0.", "args.invalid");
  }
  const grant = await ctx.gate.require("page.view", { tabId });
  const css = [...toCssCoords(tabId, region.slice(0, 2)), ...toCssCoords(tabId, region.slice(2))];
  const image = await guardedCapture(ctx, tabId, () => hidden(tabId, async () => {
    await grant.verify();
    const captured = await captureRegion(tabId, css);
    await grant.verify();
    return captured;
  }));
  const imageId = newImageId();
  ctx.images.set(imageId, { data: image.data, mimeType: image.mimeType });
  return screenshotResult({ ...image, imageId }, `Zoomed into region [${region.join(", ")}]`);
}

async function doClick(args, ctx, tabId) {
  const spec = CLICKS[args.action];
  const target = targetArgs(args);
  const modifiers = parseModifiers(args.modifiers);
  const css = target.point ? toCssCoords(tabId, target.point) : null;
  const actionData = await promptData(ctx, tabId, { point: css, ref: target.ref });
  const startFrame = target.ref?.frameId || 0;
  const aim = target.ref ? { ref: target.ref.local } : { x: css[0], y: css[1] };
  const path = await probeTarget(ctx, tabId, startFrame, aim);
  const grant = await ctx.gate.require("page.pointer", { tabId, actionData });
  const where = target.ref ? args.ref : `(${target.point.join(", ")})`;

  const outcome = await hidden(tabId, async () => {
    await grant.verify();
    checkAborted(ctx);
    if (css) await showCursor(tabId, css[0], css[1]);
    const payload = { count: spec.count, button: spec.button, modifiers, ...aim };
    return tolerateUnload(() => routedAction(ctx, tabId, startFrame, "click", payload,
      { type: "page.pointer", actionData, path, strict: grant.prompted }));
  });

  if (!outcome) return { output: `${spec.label} at ${where}.${UNLOADED_NOTE}` };
  const { result, frameId } = outcome;
  if (target.ref) await showRefCursor(tabId, frameId, result);
  return { output: withNotes(`${spec.label} ${where} (${result.target}).`, result.notes) };
}

async function doHover(args, ctx, tabId) {
  const target = targetArgs(args);
  const css = target.point ? toCssCoords(tabId, target.point) : null;
  const grant = await ctx.gate.require("page.view", { tabId });
  const { result, frameId } = await hidden(tabId, async () => {
    await grant.verify();
    if (css) await showCursor(tabId, css[0], css[1]);
    return routedAction(ctx, tabId, target.ref?.frameId || 0, "hover", {
      modifiers: parseModifiers(args.modifiers),
      ...(target.ref ? { ref: target.ref.local } : { x: css[0], y: css[1] }),
    }, { type: "page.view" });
  });
  if (target.ref) await showRefCursor(tabId, frameId, result);
  const where = target.ref ? args.ref : `(${target.point.join(", ")})`;
  return {
    output: `Moved the pointer over ${where} (${result.target}). Hover events were sent; ` +
      "styles that depend only on CSS :hover do not change with simulated input.",
  };
}

async function doDrag(args, ctx, tabId) {
  const start = numberList(args.start_coordinate, 2, "start_coordinate");
  const end = numberList(args.coordinate, 2, "coordinate");
  const from = toCssCoords(tabId, start);
  const to = toCssCoords(tabId, end);
  const actionData = await promptData(ctx, tabId, { point: to, start: from });
  const path = await probeTarget(ctx, tabId, 0, { x: from[0], y: from[1] });
  const grant = await ctx.gate.require("page.pointer", { tabId, actionData });
  const outcome = await hidden(tabId, async () => {
    await grant.verify();
    checkAborted(ctx);
    await showCursor(tabId, from[0], from[1]);
    const value = await tolerateUnload(() => routedAction(ctx, tabId, 0, "drag", {
      startX: from[0], startY: from[1], x: to[0], y: to[1], modifiers: parseModifiers(args.modifiers),
    }, { type: "page.pointer", actionData, path, strict: grant.prompted }));
    await showCursor(tabId, to[0], to[1]);
    return value;
  });
  let output = `Dragged from (${start.join(", ")}) to (${end.join(", ")}).`;
  if (!outcome) output += UNLOADED_NOTE;
  else if (outcome.result.html5 && !outcome.result.accepted) {
    output += " The drop target did not accept the drag.";
  }
  return { output };
}

/** Focused-frame origin check used to bind typed text to a site. */
async function assertFocusOrigin(tabId, frameId, expected) {
  const info = await sendPage(tabId, frameId, "focusInfo");
  if (!info.redirect && info.origin && info.origin !== "null" && info.origin !== expected) {
    throw new ToolError(`The focused frame is on ${info.origin}, not ${expected}.`, "input.origin_mismatch");
  }
}

async function assertTabOrigin(tabId, expected) {
  let wanted;
  try {
    wanted = new URL(expected).origin;
  } catch {
    throw new ToolError("expected_origin is not a valid origin.", "args.invalid");
  }
  const tab = await browser.tabs.get(tabId);
  const actual = new URL(tab.url).origin;
  if (actual !== wanted) {
    throw new ToolError(`The tab is on ${actual}, not ${wanted}; nothing was typed.`, "input.origin_mismatch");
  }
  return wanted;
}

/**
 * What typing would go into, before permission is asked: the document and focused node of
 * every frame along the focus. Returns Map(frameId -> {docId, key}).
 */
async function probeFocus(ctx, tabId) {
  const path = new Map();
  let frameId = 0;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
    const { docId } = await documentOf(tabId, frameId, ctx);
    const { key, redirect } = await sendPage(tabId, frameId, "focusKey", { expectDoc: docId },
      { signal: ctx.signal });
    path.set(frameId, { docId, key });
    if (!redirect) break;
    frameId = redirect.frameId;
  }
  return path;
}

/**
 * Deliver strokes to whichever frame has focus, following focus into child frames; a frame
 * of another origin needs its own "type" permission. Cancelling the call also stops the
 * delivery inside the page.
 */
async function sendStrokes(ctx, tabId, strokes, expectedOrigin, { seen, strict, text } = {}) {
  const total = { done: 0, notes: new Set(), wasEditable: false, sensitive: false };
  const cache = new Map();
  const visited = new Set();
  let frameId = 0;
  let remaining = strokes;
  for (let hops = 0; remaining.length && hops < 50; hops++) {
    checkAborted(ctx);
    const frame = await requireFrame(ctx, tabId, frameId, "page.keys", { actionData: { text }, cache });
    if (expectedOrigin) await assertFocusOrigin(tabId, frameId, expectedOrigin);
    const before = seen?.get(frameId);
    const opId = crypto.randomUUID();
    const target = frameId;
    const abort = () => {
      browser.tabs.sendMessage(tabId, { ns: "page", cmd: "abort", opId }, { frameId: target }).catch(() => {});
    };
    ctx.signal?.addEventListener("abort", abort, { once: true });
    let result;
    try {
      result = await sendPage(tabId, frameId, "keys", {
        strokes: remaining, opId,
        expectDoc: before?.docId ?? frame?.docId,
        // Only for the first delivery to a frame: typing itself may move the focus on.
        expectKey: (strict || frame?.prompted) && !visited.has(frameId) ? before?.key : undefined,
      }, { signal: ctx.signal, timeout: 45000 + remaining.length * 20 });
    } finally {
      ctx.signal?.removeEventListener("abort", abort);
    }
    // A frame that only passed the focus on has not been typed into yet.
    if (result.done) visited.add(frameId);
    total.done += result.done;
    total.wasEditable ||= result.wasEditable;
    total.sensitive ||= result.sensitive;
    for (const note of result.notes) total.notes.add(note);
    if (!result.redirect) return total;
    remaining = remaining.slice(result.done);
    frameId = result.redirect.frameId;
  }
  if (remaining.length) {
    throw new ToolError("Keyboard focus kept moving between frames; input was only partly delivered.", "frame.too_deep");
  }
  return total;
}

async function doType(args, ctx, tabId) {
  const text = requireText(args);
  const seen = await probeFocus(ctx, tabId);
  const grant = await ctx.gate.require("page.keys", { tabId, actionData: { text } });
  await grant.verify();
  const expected = args.expected_origin ? await assertTabOrigin(tabId, args.expected_origin) : null;
  const result = await tolerateUnload(() => sendStrokes(ctx, tabId, typeStrokes(text), expected,
    { seen, strict: grant.prompted, text }));
  if (!result) return { output: `Typed the text.${UNLOADED_NOTE}` };
  const shown = result.sensitive ? "[redacted]" : JSON.stringify(text);
  const notes = [...result.notes];
  if (!result.wasEditable) {
    notes.push("No editable element had focus, so only key events were sent. Click a text field first if text should appear.");
  }
  return { output: withNotes(`Typed ${shown}.`, notes) };
}

async function doKey(args, ctx, tabId) {
  const text = requireText(args);
  if (!text.replace(/[\s\p{C}]/gu, "")) {
    throw new ToolError("text must name at least one visible key.", "args.invalid");
  }
  const repeat = args.repeat === undefined ? 1 : Number(args.repeat);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) {
    throw new ToolError("repeat must be an integer from 1 to 100.", "args.invalid");
  }
  const strokes = parseKeys(text);
  if (strokes.some(isZoomChord)) {
    throw new ToolError(
      "Page zoom shortcuts are not supported. Use the zoom action to look at part of the page more closely.",
      "input.zoom_shortcut");
  }
  if (strokes.length * repeat > MAX_KEY_STROKES) {
    throw new ToolError(`Too many key presses at once (limit ${MAX_KEY_STROKES}).`, "args.invalid");
  }
  const seen = await probeFocus(ctx, tabId);
  const grant = await ctx.gate.require("page.keys", { tabId, actionData: { text } });
  await grant.verify();

  const reload = reloadKind(strokes);
  if (reload) {
    await browser.tabs.reload(tabId, { bypassCache: reload === "bypass" });
    return { output: `Reloaded the tab${reload === "bypass" ? " without using the cache" : ""}.` };
  }

  const sequence = [];
  for (let i = 0; i < repeat; i++) sequence.push(...strokes);
  const result = await tolerateUnload(() => sendStrokes(ctx, tabId, sequence, null,
    { seen, strict: grant.prompted, text }));
  const keys = text.trim().split(/\s+/);
  let output = `Pressed ${keys.length} key${keys.length === 1 ? "" : "s"}: ${keys.join(" ")}`;
  if (repeat > 1) output += ` (repeated ${repeat} times)`;
  output += ".";
  if (!result) return { output: output + UNLOADED_NOTE };
  return { output: withNotes(output, [...result.notes]) };
}

async function doScroll(args, ctx, tabId) {
  const target = targetArgs(args);
  const direction = args.scroll_direction || "down";
  const axes = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
  if (!Object.hasOwn(axes, direction)) {
    throw new ToolError("scroll_direction must be up, down, left or right.", "args.invalid");
  }
  const ticks = args.scroll_amount === undefined ? 3 : Number(args.scroll_amount);
  if (!(ticks >= 1 && ticks <= 10)) throw new ToolError("scroll_amount must be from 1 to 10.", "args.invalid");
  const dx = axes[direction][0] * ticks * TICK_PX;
  const dy = axes[direction][1] * ticks * TICK_PX;
  const css = target.point ? toCssCoords(tabId, target.point) : null;
  const grant = await ctx.gate.require("page.view", { tabId });

  const moved = await hidden(tabId, async () => {
    await grant.verify();
    let frameId = target.ref?.frameId || 0;
    let point = css;
    if (target.ref) {
      await requireFrame(ctx, tabId, frameId, "page.view");
      const spot = await sendPage(tabId, frameId, "peek", { ref: target.ref.local });
      point = [spot.x, spot.y];
    }
    const first = await routedAction(ctx, tabId, frameId, "scroll", { x: point[0], y: point[1], dx, dy },
      { type: "page.view" });
    if (first.result.moved) return true;
    // Chain outwards: when a frame cannot scroll, its parent gets a turn.
    frameId = first.frameId;
    if (!frameId) return false;
    const frames = await browser.webNavigation.getAllFrames({ tabId });
    for (let i = 0; frameId && i < MAX_FRAME_DEPTH; i++) {
      const parent = frames.find((f) => f.frameId === frameId)?.parentFrameId;
      if (parent === undefined || parent < 0) break;
      await requireFrame(ctx, tabId, parent, "page.view");
      const result = await sendPage(tabId, parent, "scroll", { fromFrame: frameId, x: 0, y: 0, dx, dy });
      if (result.moved) return true;
      frameId = parent;
    }
    return false;
  });

  const output = moved
    ? `Scrolled ${direction} by ${ticks} tick${ticks === 1 ? "" : "s"}.`
    : `Tried to scroll ${direction}, but nothing at that point could move further.`;
  try {
    const shot = await guardedCapture(ctx, tabId, async () => {
      await grant.verify();
      const value = await captureScreenshot(tabId, ctx);
      await grant.verify();
      return value;
    });
    const attached = screenshotResult(shot, "Screenshot after scrolling");
    return { output: `${output}\n${attached.output}`, images: attached.images };
  } catch {
    return { output };
  }
}

async function doScrollTo(args, ctx, tabId) {
  const { ref } = targetArgs(args, { refOnly: true });
  const grant = await ctx.gate.require("page.view", { tabId });
  await grant.verify();
  const frame = await requireFrame(ctx, tabId, ref.frameId, "page.view");
  const result = await sendPage(tabId, ref.frameId, "scrollTo", { ref: ref.local, expectDoc: frame?.docId },
    { signal: ctx.signal });
  return { output: `Scrolled ${framePrefix(ref.frameId)}${ref.local} into view (${result.target}).` };
}

async function doWait(args, ctx) {
  const seconds = Number(args.duration);
  if (!(seconds > 0 && seconds <= 10)) {
    throw new ToolError("duration must be more than 0 and at most 10 seconds.", "args.invalid");
  }
  await sleep(seconds * 1000, ctx.signal);
  return { output: `Waited ${seconds} second${seconds === 1 ? "" : "s"}.` };
}

const ACTIONS = {
  screenshot: doScreenshot,
  zoom: doZoom,
  left_click: doClick,
  right_click: doClick,
  double_click: doClick,
  triple_click: doClick,
  hover: doHover,
  left_click_drag: doDrag,
  type: doType,
  key: doKey,
  scroll: doScroll,
  scroll_to: doScrollTo,
  wait: (args, ctx) => doWait(args, ctx),
};

async function computer(args, ctx) {
  if (!Object.hasOwn(ACTIONS, args.action)) {
    throw new ToolError(`action must be one of: ${Object.keys(ACTIONS).join(", ")}.`, "args.invalid");
  }
  const tabId = await resolveTabId(args, ctx);
  checkAborted(ctx);
  const result = await ACTIONS[args.action](args, ctx, tabId);
  return { ...result, tabId };
}

export const handlers = { computer };
