// SPDX-License-Identifier: AGPL-3.0-or-later
// upload_image and file_upload. File bytes always arrive inline or from the session's
// image store; local paths are never read.
import { ToolError } from "../lib/errors.js";
import { probeTarget, routedAction } from "./computer.js";
import { checkAborted, hidden, parseRef, resolveTabId } from "./read.js";
import { toCssCoords } from "./screenshot.js";

const MAX_TOTAL_BASE64 = 24 * 1024 * 1024;

/** Validate and normalise one {data, name, mimeType?} entry. */
export function normalizeFile(file, index = 0) {
  if (!file || typeof file.data !== "string" || !file.data || typeof file.name !== "string" || !file.name) {
    throw new ToolError(`files[${index}] needs both data (base64) and name.`, "args.invalid");
  }
  const data = file.data.replace(/^data:[^,]*;base64,/, "").replace(/\s+/g, "");
  if (!data || data.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    throw new ToolError(`files[${index}].data is not valid base64.`, "args.invalid");
  }
  // Only a base name: path separators and control characters are removed.
  const name = file.name.split(/[\\/]/).pop().replace(/\p{Cc}/gu, "").slice(0, 255) || "file";
  const mimeType = typeof file.mimeType === "string" && file.mimeType ? file.mimeType : "application/octet-stream";
  return { data, name, mimeType };
}

export function byteLength(base64) {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

const THUMBNAIL_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_THUMBNAIL_BASE64 = 2 * 1024 * 1024;
const MAX_THUMBNAILS = 4;

/** What the permission prompt shows about the files: names, sizes and image previews. */
export function describeFiles(files) {
  let thumbnails = 0;
  return files.map((f) => {
    const preview = THUMBNAIL_TYPES.has(f.mimeType) && f.data.length <= MAX_THUMBNAIL_BASE64 &&
      thumbnails < MAX_THUMBNAILS;
    if (preview) thumbnails++;
    return {
      name: f.name, mimeType: f.mimeType, size: byteLength(f.data),
      ...(preview && { thumbnail: f.data }),
    };
  });
}

async function deliver(ctx, tabId, { ref, point, files, inputOnly }) {
  if (files.reduce((sum, f) => sum + f.data.length, 0) > MAX_TOTAL_BASE64) {
    throw new ToolError("The files are too large to transfer (limit about 18 MB in total).", "upload.too_large");
  }
  const payload = ref ? { ref: ref.local } : { x: point[0], y: point[1] };
  const frameId = ref?.frameId || 0;
  const path = await probeTarget(ctx, tabId, frameId, payload);
  const actionData = { files: describeFiles(files) };
  const grant = await ctx.gate.require("page.attach", { tabId, actionData });
  return hidden(tabId, async () => {
    await grant.verify();
    checkAborted(ctx);
    const { result } = await routedAction(ctx, tabId, frameId, "files",
      { ...payload, files, inputOnly },
      { type: "page.attach", actionData, path, strict: grant.prompted });
    return result;
  });
}

async function uploadImage(args, ctx) {
  const hasRef = typeof args.ref === "string" && args.ref !== "";
  const hasPoint = Array.isArray(args.coordinate);
  if (hasRef === hasPoint) throw new ToolError("Give exactly one of ref or coordinate.", "args.invalid");
  const tabId = await resolveTabId(args, ctx);
  const image = ctx.images.get(args.imageId);
  if (!image) {
    throw new ToolError(
      "No image with that ID is available in this session. Take a new screenshot and use its ID.",
      "upload.image_missing");
  }
  const extension = image.mimeType.split("/")[1]?.replace("jpeg", "jpg") || "png";
  const requested = args.filename || "image.png";
  // Keep the default name's extension truthful.
  const filename = args.filename ? requested : `image.${extension}`;
  const file = normalizeFile({ data: image.data, name: filename, mimeType: image.mimeType });

  let point = null;
  if (hasPoint) {
    const raw = args.coordinate.map(Number);
    if (raw.length !== 2 || !raw.every(Number.isFinite)) {
      throw new ToolError("coordinate must be [x, y].", "args.invalid");
    }
    point = toCssCoords(tabId, raw);
  }
  const result = await deliver(ctx, tabId, {
    ref: hasRef ? parseRef(args.ref) : null, point, files: [file], inputOnly: false,
  });
  let output;
  if (result.mode === "input") {
    output = `Attached ${file.name} to the file input.`;
  } else {
    output = `Dropped ${file.name} onto ${result.target}.`;
    if (!result.accepted) {
      output += " The page did not signal that it handled the drop; check the result, or target a file input with file_upload.";
    }
  }
  return { output, tabId };
}

async function fileUpload(args, ctx) {
  if (!Array.isArray(args.files) || !args.files.length) {
    const why = args.paths
      ? "File paths are not supported: the extension never reads local files. "
      : "";
    throw new ToolError(`${why}Send files as [{name, data (base64), mimeType}].`, "args.invalid");
  }
  const files = args.files.map(normalizeFile);
  const ref = parseRef(args.ref);
  const tabId = await resolveTabId(args, ctx);
  await deliver(ctx, tabId, { ref, files, inputOnly: true });
  const total = files.reduce((sum, f) => sum + byteLength(f.data), 0);
  return {
    output: `Set ${files.length} file${files.length === 1 ? "" : "s"} on the input: ` +
      `${files.map((f) => f.name).join(", ")} (${(total / 1024).toFixed(1)} KB total).`,
    tabId,
  };
}

export const handlers = {
  upload_image: uploadImage,
  file_upload: fileUpload,
};
