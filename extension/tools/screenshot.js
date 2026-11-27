// SPDX-License-Identifier: AGPL-3.0-or-later
// Viewport capture, image size budget and screenshot-to-viewport coordinate mapping.
import { ToolError } from "../lib/errors.js";
import { hidden, sendPage } from "./read.js";

// Vision budget, from the standard resolution tier in Anthropic's public vision guide
// (platform.claude.com/docs/en/build-with-claude/vision): an image costs one token per
// 28x28 patch and is scaled down by the API beyond 1568 px on the long edge or 1568
// patches. Staying inside both means the model sees exactly the pixels we map clicks to,
// and the size is moderate for other vision models too.
const PATCH_PX = 28;
export const MAX_SIDE = 56 * PATCH_PX; // the documented long edge
export const MAX_TOKENS = 1568; // the documented patch budget
// 1 MiB, a common message limit of MCP gateways, less 128 KiB for text and JSON framing.
export const MAX_BASE64 = (1024 - 128) * 1024;
const START_QUALITY = 82; // small interface text stays crisp
const QUALITY_STEP = 12; // reaches the floor in five re-encodes at most
const MIN_QUALITY = 22; // below this, text becomes too smeared to be worth sending
const VIEWPORT_TIMEOUT_MS = 4000; // a responsive page answers in milliseconds
// A capture of a heavy page on a loaded machine can take many seconds, but not this long.
const CAPTURE_TIMEOUT_MS = 25000;

// ------------------------------------------------------------------ pure helpers

export function tokenCost(width, height) {
  return Math.ceil(width / PATCH_PX) * Math.ceil(height / PATCH_PX);
}

const fits = (w, h) => w <= MAX_SIDE && h <= MAX_SIDE && tokenCost(w, h) <= MAX_TOKENS;

/** Largest size with the same aspect ratio that satisfies both limits; never upscales. */
export function fitSize(width, height) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (fits(w, h)) return { width: w, height: h };
  const landscape = w >= h;
  const long = landscape ? w : h;
  const short = landscape ? h : w;
  const sizeFor = (side) => {
    const other = Math.max(1, Math.round((side * short) / long));
    return landscape ? { width: side, height: other } : { width: other, height: side };
  };
  let low = 1;
  let high = Math.min(long, MAX_SIDE);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const size = sizeFor(mid);
    if (fits(size.width, size.height)) low = mid;
    else high = mid - 1;
  }
  return sizeFor(low);
}

/** Screenshot size: within budget and never above CSS-pixel resolution. */
export function targetSize(cssWidth, cssHeight, dpr = 1) {
  const fitted = fitSize(cssWidth * dpr, cssHeight * dpr);
  if (fitted.width <= Math.round(cssWidth)) return fitted;
  return { width: Math.round(cssWidth), height: Math.round(cssHeight) };
}

/** Zoom output size for a CSS-pixel region: up to device resolution, within budget. */
export function zoomSize(cssWidth, cssHeight, dpr = 1) {
  return fitSize(cssWidth * dpr, cssHeight * dpr);
}

export function mapPoint(mapping, [x, y]) {
  if (!mapping) return [Math.round(x), Math.round(y)];
  return [
    Math.round((x * mapping.viewportWidth) / mapping.shotWidth),
    Math.round((y * mapping.viewportHeight) / mapping.shotHeight),
  ];
}

/** The inverse of mapPoint, used to draw a CSS point on a screenshot. */
export function toShotPoint(mapping, [x, y]) {
  return [
    Math.round((x * mapping.shotWidth) / mapping.viewportWidth),
    Math.round((y * mapping.shotHeight) / mapping.viewportHeight),
  ];
}

/** Lower JPEG quality step by step until the base64 data fits the limit. */
export async function encodeWithinBudget(firstData, encode, limit = MAX_BASE64) {
  let data = firstData;
  for (let q = START_QUALITY - QUALITY_STEP; data.length > limit && q >= MIN_QUALITY; q -= QUALITY_STEP) {
    data = await encode(q / 100);
  }
  return data;
}

// ------------------------------------------------------------------ capture

const mappings = new Map();
let watchingTabs = false;

function remember(tabId, mapping) {
  if (!watchingTabs && globalThis.browser?.tabs?.onRemoved) {
    watchingTabs = true;
    browser.tabs.onRemoved.addListener((id) => mappings.delete(id));
  }
  mappings.set(tabId, mapping);
}

/** Convert screenshot pixels of this tab to CSS viewport pixels. */
export function toCssCoords(tabId, point) {
  return mapPoint(mappings.get(tabId), point);
}

export async function viewportInfo(tabId) {
  try {
    return await sendPage(tabId, 0, "viewport", {}, { timeout: VIEWPORT_TIMEOUT_MS });
  } catch {
    const tab = await browser.tabs.get(tabId);
    if (!tab.width || !tab.height) {
      throw new ToolError("The size of the tab could not be determined.", "capture.failed");
    }
    return { width: tab.width, height: tab.height, scrollX: 0, scrollY: 0, devicePixelRatio: 1 };
  }
}

async function captureDataUrl(tabId, options) {
  let timer;
  try {
    return await Promise.race([
      browser.tabs.captureTab(tabId, options),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("capture timed out")), CAPTURE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    throw new ToolError(`Could not capture the tab: ${error.message}`, "capture.failed");
  } finally {
    clearTimeout(timer);
  }
}

const base64Of = (dataUrl) => dataUrl.slice(dataUrl.indexOf(",") + 1);

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Make sure an encoded capture has exactly the wanted size and fits the byte budget.
 * Returns {data, mimeType, width, height}.
 */
async function finishImage(dataUrl, wanted, format) {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  try {
    const resize = bitmap.width !== wanted.width || bitmap.height !== wanted.height;
    let data = base64Of(dataUrl);
    let mimeType = `image/${format}`;
    if (resize || data.length > MAX_BASE64) {
      const canvas = new OffscreenCanvas(wanted.width, wanted.height);
      const painter = canvas.getContext("2d");
      painter.imageSmoothingQuality = "high";
      painter.drawImage(bitmap, 0, 0, wanted.width, wanted.height);
      const encode = async (quality) => blobToBase64(
        await canvas.convertToBlob({ type: "image/jpeg", quality }));
      if (format === "png") {
        data = await blobToBase64(await canvas.convertToBlob({ type: "image/png" }));
        if (data.length > MAX_BASE64) {
          mimeType = "image/jpeg";
          data = await encodeWithinBudget(await encode(START_QUALITY / 100), encode);
        }
      } else {
        data = await encodeWithinBudget(await encode(START_QUALITY / 100), encode);
      }
    }
    return { data, mimeType, width: wanted.width, height: wanted.height };
  } finally {
    bitmap.close();
  }
}

/** Capture the visible viewport without registering an image or changing the mapping. */
export async function captureRaw(tabId) {
  const viewport = await viewportInfo(tabId);
  const dpr = viewport.devicePixelRatio || 1;
  const wanted = targetSize(viewport.width, viewport.height, dpr);
  const dataUrl = await captureDataUrl(tabId, {
    format: "jpeg",
    quality: START_QUALITY,
    // `scale` is output pixels per CSS pixel; `wanted` never exceeds CSS resolution.
    scale: wanted.width / viewport.width,
  });
  const image = await finishImage(dataUrl, wanted, "jpeg");
  return {
    ...image,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
    devicePixelRatio: dpr,
  };
}

export function newImageId() {
  return `shot_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export async function captureScreenshot(tabId, ctx) {
  const raw = await hidden(tabId, async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return captureRaw(tabId);
  });
  const imageId = newImageId();
  remember(tabId, {
    shotWidth: raw.width,
    shotHeight: raw.height,
    viewportWidth: raw.viewportWidth,
    viewportHeight: raw.viewportHeight,
  });
  ctx.images.set(imageId, { data: raw.data, mimeType: raw.mimeType });
  return { data: raw.data, mimeType: raw.mimeType, width: raw.width, height: raw.height, imageId };
}

/** Capture a CSS-pixel viewport region [x0, y0, x1, y1] at up to device resolution. */
export async function captureRegion(tabId, [x0, y0, x1, y1]) {
  const viewport = await viewportInfo(tabId);
  if (x0 < 0 || y0 < 0 || x1 <= x0 || y1 <= y0 || x1 > viewport.width + 1 || y1 > viewport.height + 1) {
    throw new ToolError(
      `The zoom region must lie inside the viewport (${viewport.width}x${viewport.height} CSS pixels).`,
      "args.invalid");
  }
  const width = x1 - x0;
  const height = y1 - y0;
  const dpr = viewport.devicePixelRatio || 1;
  const wanted = zoomSize(width, height, dpr);
  // captureTab rectangles are relative to the document, in CSS pixels.
  const dataUrl = await captureDataUrl(tabId, {
    format: "png",
    rect: { x: x0 + viewport.scrollX, y: y0 + viewport.scrollY, width, height },
    scale: wanted.width / width,
  });
  return finishImage(dataUrl, wanted, "png");
}
