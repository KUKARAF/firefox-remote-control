// SPDX-License-Identifier: AGPL-3.0-or-later
// Reads image attachments, enforcing limits and downscaling large PNG/JPEG files.

export const MAX_SOURCE_BYTES = 25 * 1024 * 1024; // PNG and JPEG
export const MAX_OTHER_BYTES = 3879731; // GIF and WebP are sent unchanged
const MAX_DIMENSION = 8000;
const TARGET_DIMENSION = 2576;
const TARGET_BYTES = 3 * 1024 * 1024;

export function planImage({ type, size, width, height }) {
  const resizable = type === "image/png" || type === "image/jpeg";
  if (!resizable && type !== "image/gif" && type !== "image/webp") {
    return { error: "Only PNG, JPEG, GIF and WebP images can be attached." };
  }
  if (size > (resizable ? MAX_SOURCE_BYTES : MAX_OTHER_BYTES)) return { error: "The image file is too large." };
  const longest = Math.max(width || 0, height || 0);
  if (!resizable) {
    return longest > MAX_DIMENSION ? { error: "The image dimensions are too large." } : { recompress: false };
  }
  const recompress = longest > TARGET_DIMENSION || size > TARGET_BYTES;
  const scale = longest > TARGET_DIMENSION ? TARGET_DIMENSION / longest : 1;
  return { recompress, scale };
}

function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(new Error("The file could not be read."));
    reader.readAsDataURL(blob);
  });
}

const encode = (canvas, quality) => new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));

async function compress(bitmap, scale) {
  for (let shrink = 1; shrink > 0.2; shrink *= 0.75) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale * shrink));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale * shrink));
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff"; // JPEG has no transparency
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.9, 0.8, 0.65, 0.5]) {
      const blob = await encode(canvas, quality);
      if (blob && blob.size <= TARGET_BYTES) return blob;
    }
  }
  throw new Error("The image could not be made small enough.");
}

export async function readImage(file) {
  const early = planImage({ type: file.type, size: file.size, width: 0, height: 0 });
  if (early.error) throw new Error(early.error);
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("The image could not be decoded.");
  }
  try {
    const plan = planImage({ type: file.type, size: file.size, width: bitmap.width, height: bitmap.height });
    if (plan.error) throw new Error(plan.error);
    const blob = plan.recompress ? await compress(bitmap, plan.scale) : file;
    return { data: await toBase64(blob), mimeType: blob.type, name: file.name || "image" };
  } finally {
    bitmap.close();
  }
}
