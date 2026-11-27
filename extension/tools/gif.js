// SPDX-License-Identifier: AGPL-3.0-or-later
// gif_creator: keeps screenshots of agent actions per session (one tab group) and
// renders them, with overlays, into an animated GIF.

import { ToolError } from "../lib/errors.js";
import { GifEncoder } from "./gif-encoder.js";

// About a minute of playback; also bounds the memory held by stored screenshots.
export const MAX_FRAMES = 40;
const MAX_SIDE = 1200; // page text stays legible while encoding stays quick
const SETTLE_MS = 150; // lets the page repaint after an action before it is captured
const SAVE_RELEASE_MS = 3 * 60 * 1000; // ample time to copy a local blob to disk
// How long each kind of frame stays on screen, in milliseconds.
const DELAY_PASSIVE = 450; // nothing to read: a pause or a bookend
const DELAY_POINTER = 1200; // the eye has to find the marker
const DELAY_NAVIGATE = 1700; // a new page needs reading
const DELAY_OTHER = 950; // a short caption over a familiar page
const HOLD_LAST = 2600; // the outcome stays up before the loop restarts
const COLORS = { accent: "#6d4aff", drag: "#d9730d", panel: "rgba(30, 24, 52, 0.88)", text: "#ffffff" };
const WATERMARK = "Remote Control for Firefox";

const recordings = new Map(); // sessionId -> {recording, frames}

function stateFor(sessionId) {
  let state = recordings.get(sessionId);
  if (!state) {
    state = { recording: false, frames: [] };
    recordings.set(sessionId, state);
  }
  return state;
}

/** Forget a session's frames: it ended, or the user stopped the agent. */
export function clearRecordings(sessionId) {
  const state = recordings.get(sessionId);
  if (!state) return;
  state.recording = false;
  state.frames = [];
  recordings.delete(sessionId);
}

export function recordedFrameCount(sessionId) {
  return recordings.get(sessionId)?.frames.length ?? 0;
}

const hostLabel = (url) => {
  try {
    return new URL(url).host || "a blank page";
  } catch {
    return "an unknown page";
  }
};

export function pushFrame(frames, frame) {
  frames.push(frame);
  if (frames.length > MAX_FRAMES) frames.splice(0, frames.length - MAX_FRAMES);
}

const NAMED_KEY =
  /^(enter|return|tab|escape|esc|backspace|delete|insert|home|end|pageup|pagedown|page_up|page_down|up|down|left|right|arrowup|arrowdown|arrowleft|arrowright|space|f\d{1,2})$/i;

/** Frame type and label. Typed text and bare character keys are never shown. */
export function describeAction(tool, args = {}) {
  if (tool === "navigate") {
    let target = String(args.url ?? "");
    if (target !== "back" && target !== "forward") {
      try {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `https://${target}`);
        target = u.host + (u.pathname === "/" ? "" : u.pathname);
      } catch {
        target = "a new page";
      }
    }
    if (target.length > 56) target = `${target.slice(0, 55)}\u2026`;
    return { type: "navigate", label: `Open ${target}` };
  }
  switch (args.action) {
    case "left_click":
      return { type: "click", label: "Click" };
    case "right_click":
      return { type: "click", label: "Context click" };
    case "double_click":
      return { type: "click", label: "Click \u00d72" };
    case "triple_click":
      return { type: "click", label: "Click \u00d73" };
    case "left_click_drag":
      return { type: "drag", label: "Drag" };
    case "scroll":
      return { type: "scroll", label: `Scroll ${args.scroll_direction ?? "down"}` };
    case "scroll_to":
      return { type: "scroll", label: "Bring element into view" };
    case "type":
      return { type: "type", label: "Text entry (not shown)" };
    case "key": {
      const tokens = String(args.text ?? "").trim().split(/\s+/);
      const safe = tokens.every((t) => NAMED_KEY.test(t) || /^((ctrl|control|alt|meta|cmd)\+)(shift\+)?\w+$/i.test(t));
      const shown = tokens.join(" ").slice(0, 36);
      return { type: "key", label: safe && shown ? `Keys: ${shown}` : "Keys (not shown)" };
    }
    case "wait":
      return { type: "wait", label: "Pause" };
    case "hover":
      return { type: "hover", label: "Pointer over" };
    case "zoom":
      return { type: "zoom", label: "Close-up" };
    default:
      return { type: "other", label: String(args.action ?? tool) };
  }
}

export function frameDelay(type, isLast = false) {
  let ms = DELAY_OTHER;
  if (type === "wait" || type === "screenshot") ms = DELAY_PASSIVE;
  else if (type === "click" || type === "drag") ms = DELAY_POINTER;
  else if (type === "navigate") ms = DELAY_NAVIGATE;
  return isLast ? ms + HOLD_LAST : ms;
}

export function sanitizeFilename(name, now = new Date()) {
  let out = String(name ?? "")
    .split(/[\\/]/)
    .pop()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿<>:"|?*]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 100);
  if (!out) out = `recording-${now.toISOString().replace(/[:.]/g, "-")}`;
  return /\.gif$/i.test(out) ? out : `${out}.gif`;
}

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// ---------------------------------------------------------------- capture

/** A frame is a capture of the page, so it needs the same permission as reading it. */
async function captureFrame(tabId, ctx) {
  // Never record a page that is on the blocked list.
  await ctx.gate.checkAfter(tabId);
  const [{ captureRaw }, { withHidden }, { guardedCapture }] = await Promise.all([
    import("./screenshot.js"),
    import("../safety/indicator-controller.js"),
    import("./read.js"),
  ]);
  const grant = await ctx.gate.require("page.view", { tabId });
  let source = "";
  const shot = await guardedCapture(ctx, tabId, () => withHidden(tabId, async () => {
    await grant.verify();
    source = (await browser.tabs.get(tabId)).url;
    const value = await captureRaw(tabId);
    await grant.verify();
    return value;
  }));
  return {
    tabId,
    source,
    data: shot.data,
    mimeType: shot.mimeType,
    width: shot.width,
    height: shot.height,
    viewportWidth: shot.viewportWidth,
  };
}

async function toViewport(tabId, point) {
  if (!isPoint(point)) return undefined;
  const { toCssCoords } = await import("./screenshot.js");
  const css = await toCssCoords(tabId, point);
  return isPoint(css) ? css : undefined;
}

export async function recordAction({ tool, args = {}, ctx, result, tabId }) {
  const state = recordings.get(ctx.sessionId);
  if (!state?.recording || result?.isError) return;
  if (tool !== "computer" && tool !== "navigate") return;
  if (tool === "computer" && args.action === "screenshot") return;
  const target = tabId ?? result?.tabId ?? args.tabId ?? ctx.currentTabId;
  if (target === undefined) return;

  const info = describeAction(tool, args);
  // Coordinates are converted before the new capture, against the mapping the
  // action itself used. Calls that use only a ref get no position marker.
  let point;
  let start;
  try {
    point = await toViewport(target, args.coordinate);
    start = await toViewport(target, args.start_coordinate);
  } catch {
    // no mapping for this tab
  }

  // Show where a click or drag is about to happen, on the screen it happened on.
  let marked = false;
  if ((info.type === "click" || info.type === "drag") && point) {
    const previous = state.frames.findLast((f) => f.tabId === target && f.viewportWidth);
    if (previous) {
      pushFrame(state.frames, { ...previous, ...info, point, start, marker: true });
      marked = true;
    }
  }

  await new Promise((r) => setTimeout(r, SETTLE_MS));
  let shot;
  const zoomImage =
    info.type === "zoom"
      ? (result?.images?.[0] ?? result?.content?.find((b) => b.type === "image"))
      : undefined;
  if (zoomImage) {
    shot = { tabId: target, data: zoomImage.data, mimeType: zoomImage.mimeType };
  } else {
    try {
      shot = await captureFrame(target, ctx);
    } catch (e) {
      // After a refusal, stop recording instead of asking again after every action.
      if (e?.code === "permission.refused") state.recording = false;
      throw e;
    }
  }
  // The recording may have been cleared or its session ended while we waited.
  if (!state.recording || recordings.get(ctx.sessionId) !== state) return;
  shot.source ??= (await browser.tabs.get(target)).url;
  pushFrame(state.frames, {
    ...shot,
    ...info,
    // The earlier annotated copy already carries the marker and the label.
    label: marked ? "" : info.label,
    point: marked || zoomImage ? undefined : point,
    start: marked || zoomImage ? undefined : start,
    marker: !marked,
  });
}

// ---------------------------------------------------------------- rendering

function roundedRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

function dot(g, [x, y], r, color) {
  g.beginPath();
  g.arc(x, y, r, 0, Math.PI * 2);
  g.fillStyle = color;
  g.fill();
}

/** Draw the overlays for one frame on a 2D context of size width x height. */
export function drawOverlays(g, frame, { options = {}, scale = 1, width, height, index, total }) {
  const on = (key) => options[key] !== false;
  const at = (p) => (p ? [p[0] * scale, p[1] * scale] : undefined);
  const point = at(frame.point);
  const start = at(frame.start);
  const unit = Math.max(1, Math.min(width, height) / 600);
  g.save();

  if (frame.marker && point && frame.type === "drag" && start && on("showDragPaths")) {
    const angle = Math.atan2(point[1] - start[1], point[0] - start[0]);
    g.strokeStyle = COLORS.drag;
    g.lineWidth = 4 * unit;
    g.lineCap = "round";
    g.beginPath();
    g.moveTo(...start);
    g.lineTo(...point);
    g.stroke();
    const size = 16 * unit;
    g.beginPath();
    g.moveTo(...point);
    g.lineTo(point[0] - size * Math.cos(angle - 0.45), point[1] - size * Math.sin(angle - 0.45));
    g.lineTo(point[0] - size * Math.cos(angle + 0.45), point[1] - size * Math.sin(angle + 0.45));
    g.closePath();
    g.fillStyle = COLORS.drag;
    g.fill();
    dot(g, start, 6 * unit, COLORS.drag);
    dot(g, point, 4 * unit, COLORS.drag);
  } else if (frame.marker && point && (frame.type === "click" || frame.type === "scroll") && on("showClickIndicators")) {
    g.globalAlpha = 0.3;
    dot(g, point, 20 * unit, COLORS.accent);
    g.globalAlpha = 1;
    g.strokeStyle = COLORS.accent;
    g.lineWidth = 3 * unit;
    g.beginPath();
    g.arc(point[0], point[1], 20 * unit, 0, Math.PI * 2);
    g.stroke();
    dot(g, point, 4 * unit, COLORS.accent);
  }

  if (frame.label && on("showActionLabels")) {
    const size = Math.round(14 * unit);
    const pad = 8 * unit;
    g.font = `600 ${size}px sans-serif`;
    g.textBaseline = "middle";
    const w = Math.min(g.measureText(frame.label).width + 2 * pad, width - 2 * pad);
    const h = size + 2 * pad;
    const topLeft = !point || ["type", "key", "wait"].includes(frame.type);
    let x = topLeft ? pad : point[0] + 26 * unit;
    let y = topLeft ? pad : point[1] - h / 2;
    if (!topLeft && x + w > width - pad) x = point[0] - 26 * unit - w;
    x = Math.max(pad, Math.min(x, width - w - pad));
    y = Math.max(pad, Math.min(y, height - h - pad));
    roundedRect(g, x, y, w, h, 6 * unit);
    g.fillStyle = COLORS.panel;
    g.fill();
    g.fillStyle = COLORS.text;
    g.fillText(frame.label, x + pad, y + h / 2, w - 2 * pad);
  }

  const bar = on("showProgressBar") ? 5 * unit : 0;
  if (bar) {
    g.fillStyle = COLORS.panel;
    g.fillRect(0, height - bar, width, bar);
    g.fillStyle = COLORS.accent;
    g.fillRect(0, height - bar, (width * (index + 1)) / total, bar);
  }

  if (on("showWatermark")) {
    const size = Math.round(12 * unit);
    const pad = 6 * unit;
    g.font = `600 ${size}px sans-serif`;
    g.textBaseline = "middle";
    const mark = size;
    const w = g.measureText(WATERMARK).width + mark + 3 * pad;
    const h = size + 2 * pad;
    const x = width - w - pad;
    const y = height - h - pad - bar;
    roundedRect(g, x, y, w, h, h / 2);
    g.fillStyle = COLORS.panel;
    g.fill();
    // Logo: a ring with an off-centre dot.
    const center = [x + pad + mark / 2, y + h / 2];
    g.strokeStyle = COLORS.accent;
    g.lineWidth = 2 * unit;
    g.beginPath();
    g.arc(center[0], center[1], mark / 2 - unit, 0, Math.PI * 2);
    g.stroke();
    dot(g, [center[0] + 1.5 * unit, center[1] - 1.5 * unit], 2.5 * unit, COLORS.accent);
    g.fillStyle = COLORS.text;
    g.fillText(WATERMARK, x + 2 * pad + mark, y + h / 2);
  }
  g.restore();
}

async function decode(frame) {
  const bytes = base64ToBytes(frame.data);
  return createImageBitmap(new Blob([bytes], { type: frame.mimeType }));
}

async function renderGif(frames, options, signal) {
  let maxW = 1;
  let maxH = 1;
  for (const frame of frames) {
    if (!frame.width || !frame.height) {
      const bitmap = await decode(frame);
      frame.width = bitmap.width;
      frame.height = bitmap.height;
      bitmap.close();
    }
    maxW = Math.max(maxW, frame.width);
    maxH = Math.max(maxH, frame.height);
  }
  const fit = Math.min(1, MAX_SIDE / Math.max(maxW, maxH));
  const width = Math.max(1, Math.round(maxW * fit));
  const height = Math.max(1, Math.round(maxH * fit));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext("2d", { willReadFrequently: true });
  const quality = Math.max(1, Math.min(30, Number(options.quality) || 10));
  const encoder = new GifEncoder(width, height, { quality });
  for (let i = 0; i < frames.length; i++) {
    if (signal?.aborted) throw new ToolError("GIF export was cancelled.", "call.cancelled");
    const frame = frames[i];
    const bitmap = await decode(frame);
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, width, height);
    g.drawImage(bitmap, 0, 0, bitmap.width * fit, bitmap.height * fit);
    bitmap.close();
    const scale = frame.viewportWidth ? (frame.width * fit) / frame.viewportWidth : fit;
    drawOverlays(g, frame, { options, scale, width, height, index: i, total: frames.length });
    encoder.addFrame(g.getImageData(0, 0, width, height).data, frameDelay(frame.type, i === frames.length - 1));
    // Let the background process other events between frames.
    await new Promise((r) => setTimeout(r, 0));
  }
  return { bytes: encoder.finish(), width, height };
}

// ---------------------------------------------------------------- output

async function download(bytes, filename) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "image/gif" }));
  let id;
  const release = () => {
    clearTimeout(timer);
    browser.downloads.onChanged.removeListener(onChanged);
    URL.revokeObjectURL(url);
  };
  const onChanged = (delta) => {
    if (delta.id === id && delta.state && delta.state.current !== "in_progress") release();
  };
  const timer = setTimeout(release, SAVE_RELEASE_MS);
  browser.downloads.onChanged.addListener(onChanged);
  try {
    id = await browser.downloads.download({ url, filename, saveAs: false, conflictAction: "uniquify" });
  } catch (e) {
    release();
    throw new ToolError(`Could not save the GIF: ${e.message ?? e}`, "gif.save_failed");
  }
}

// Injected into the page world (Firefox does not let the page read a DataTransfer
// built in the isolated world); must stay self-contained.
function dropFile(base64, filename, x, y, href) {
  if (location.href !== href) return { ok: false, reason: "the page changed after permission was given" };
  let target = document.elementFromPoint(x, y);
  while (target?.shadowRoot) {
    const inner = target.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === target) break;
    target = inner;
  }
  if (!target) return { ok: false, reason: "there is no element at that point" };
  if (target.localName === "iframe" || target.localName === "frame") {
    return { ok: false, reason: "the point is inside a frame, which is not supported" };
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], filename, { type: "image/gif" }));
  let accepted = false;
  for (const type of ["dragenter", "dragover", "drop"]) {
    const event = new DragEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      dataTransfer: transfer,
    });
    if (!target.dispatchEvent(event) && type === "drop") accepted = true;
  }
  return { ok: true, accepted, element: target.localName };
}

// ---------------------------------------------------------------- tool

async function exportGif(args, ctx, tabId, state) {
  if (!state.frames.length) {
    throw new ToolError("There are no recorded frames to export. Use start_recording first.", "gif.empty");
  }
  const upload = args.coordinate !== undefined;
  if (!upload && !args.download) {
    throw new ToolError("export needs download: true or a coordinate to drop the GIF on.", "args.invalid");
  }
  if (upload && !isPoint(args.coordinate)) {
    throw new ToolError("coordinate must be [x, y].", "args.invalid");
  }
  const frames = state.frames.slice();
  // The block list may have changed since the frames were taken.
  const sources = [...new Set(frames.map((f) => f.source).filter(Boolean))];
  for (const url of sources) {
    if (/^https?:/i.test(url)) await ctx.gate.checkUrl(url);
  }
  const hosts = [...new Set(sources.map(hostLabel))].join(", ");
  const preview = frames.findLast((f) => f.width && f.height) ?? frames.at(-1);
  const filename = sanitizeFilename(args.filename);
  const summary = `${frames.length} recorded screenshots as ${filename}, taken on: ${hosts}`;
  const actionData = {
    text: summary,
    files: [{
      name: `Last recorded screen (${frames.length} frames)`, mimeType: preview.mimeType,
      thumbnail: preview.data,
    }],
  };
  // Both questions come first, so a refusal leaves nothing half done.
  const grant = upload
    ? await ctx.gate.require("page.attach", { tabId, actionData: { ...actionData, coordinate: args.coordinate } })
    : null;
  const downloadGrant = args.download
    ? await ctx.gate.require("disk.save", { tabId, actionData })
    : null;
  const pageUrl = upload ? (await browser.tabs.get(tabId)).url : "";

  const { bytes, width, height } = await renderGif(frames, args.options ?? {}, ctx.signal);
  if (recordings.get(ctx.sessionId) !== state) {
    throw new ToolError("The recording was discarded.", "call.cancelled");
  }
  const done = [];

  if (upload) {
    const { withHidden } = await import("../safety/indicator-controller.js");
    await grant.verify();
    const [x, y] = args.coordinate;
    const [injection] = await withHidden(tabId, () =>
      browser.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: dropFile,
        args: [bytesToBase64(bytes), filename, x, y, pageUrl],
      }),
    );
    const outcome = injection?.result;
    if (!outcome?.ok) {
      const reason = outcome?.reason ?? injection?.error?.message ?? "the page rejected the script";
      throw new ToolError(`Could not drop the GIF: ${reason}.`, "upload.failed");
    }
    done.push(
      `Dropped on a <${outcome.element}> element at (${x}, ${y})` +
        (outcome.accepted ? "." : "; the page did not clearly accept it, so check the result with a screenshot."),
    );
  }
  if (downloadGrant) {
    if (ctx.signal?.aborted) throw new ToolError("GIF export was cancelled.", "call.cancelled");
    await download(bytes, filename);
    done.push("Saved to the downloads folder.");
  }

  // Keep any frames recorded while encoding.
  state.frames = state.frames.filter((f) => !frames.includes(f));
  return {
    output:
      `Exported ${frames.length} frames to ${filename} (${(bytes.length / 1024).toFixed(1)} KB, ` +
      `${width}x${height}). ${done.join(" ")}`,
    tabId,
  };
}

async function gifCreator(args, ctx) {
  const tabId = args.tabId ?? ctx.currentTabId;
  await ctx.tabs.assertMember(ctx.sessionId, tabId);
  const state = stateFor(ctx.sessionId);
  const bookend = async (label) => {
    try {
      pushFrame(state.frames, { ...(await captureFrame(tabId, ctx)), type: "screenshot", label, marker: false });
      return "";
    } catch (e) {
      return ` The current screen could not be captured (${e.message ?? e}).`;
    }
  };

  switch (args.action) {
    case "start_recording": {
      if (state.recording) return { output: "Recording is already in progress.", tabId };
      state.recording = true;
      state.frames = [];
      const warning = await bookend("");
      return { output: `Recording started.${warning}`, tabId };
    }
    case "stop_recording": {
      if (!state.recording) return { output: "No recording is in progress.", tabId };
      state.recording = false;
      const warning = await bookend("");
      return {
        output: `Recording stopped with ${state.frames.length} frames. Use export to create the GIF.${warning}`,
        tabId,
      };
    }
    case "export":
      return exportGif(args, ctx, tabId, state);
    case "clear": {
      const count = state.frames.length;
      state.frames = [];
      state.recording = false;
      return { output: `Discarded ${count} recorded frames.`, tabId };
    }
    default:
      throw new ToolError("action must be start_recording, stop_recording, export or clear.", "args.invalid");
  }
}

export const handlers = { gif_creator: gifCreator };
