// SPDX-License-Identifier: AGPL-3.0-or-later
// A small GIF89a encoder written for this project: per-frame palettes built by
// median cut, LZW compression, per-frame delays, endless looping, and cropping of
// each frame to the rectangle that changed since the previous one. Input is RGBA;
// alpha is ignored (frames are expected to be opaque).

const MAX_COLORS = 256;

class ByteWriter {
  constructor() {
    this.buf = new Uint8Array(1 << 16);
    this.length = 0;
  }
  reserve(n) {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  byte(v) {
    this.reserve(1);
    this.buf[this.length++] = v;
  }
  short(v) {
    this.byte(v & 0xff);
    this.byte((v >> 8) & 0xff);
  }
  bytes(arr) {
    this.reserve(arr.length);
    this.buf.set(arr, this.length);
    this.length += arr.length;
  }
  ascii(s) {
    for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i));
  }
  result() {
    return this.buf.slice(0, this.length);
  }
}

/** Exact palette and indices when the rectangle has at most 256 colours. */
function exactPalette(pixels) {
  const lookup = new Map();
  const palette = [];
  const indices = new Uint8Array(pixels.length);
  let lastColor = -1;
  let lastIndex = 0;
  for (let i = 0; i < pixels.length; i++) {
    const c = pixels[i];
    if (c !== lastColor) {
      let idx = lookup.get(c);
      if (idx === undefined) {
        if (palette.length === MAX_COLORS) return null;
        idx = palette.length;
        palette.push([c >> 16, (c >> 8) & 0xff, c & 0xff]);
        lookup.set(c, idx);
      }
      lastColor = c;
      lastIndex = idx;
    }
    indices[i] = lastIndex;
  }
  return { palette, indices };
}

const key15 = (c) => ((c >> 9) & 0x7c00) | ((c >> 6) & 0x03e0) | ((c >> 3) & 0x001f);

/** Median cut over a 5-bit-per-channel histogram of every `step`-th pixel. */
function medianCut(pixels, step) {
  const count = new Uint32Array(32768);
  const sum = [new Float64Array(32768), new Float64Array(32768), new Float64Array(32768)];
  for (let i = 0; i < pixels.length; i += step) {
    const c = pixels[i];
    const k = key15(c);
    count[k]++;
    sum[0][k] += c >> 16;
    sum[1][k] += (c >> 8) & 0xff;
    sum[2][k] += c & 0xff;
  }
  const bins = [];
  for (let k = 0; k < 32768; k++) {
    const n = count[k];
    if (n) bins.push({ n, c: [sum[0][k] / n, sum[1][k] / n, sum[2][k] / n] });
  }

  const makeBox = (items) => {
    let axis = 0;
    let range = -1;
    let weight = 0;
    for (const b of items) weight += b.n;
    for (let a = 0; a < 3; a++) {
      let lo = 255;
      let hi = 0;
      for (const b of items) {
        if (b.c[a] < lo) lo = b.c[a];
        if (b.c[a] > hi) hi = b.c[a];
      }
      if (hi - lo > range) {
        range = hi - lo;
        axis = a;
      }
    }
    // Square root of the weight keeps small but distinct accents from being merged away.
    const score = items.length > 1 ? range * Math.sqrt(weight) : -1;
    return { items, axis, weight, score };
  };

  const boxes = [makeBox(bins)];
  while (boxes.length < MAX_COLORS) {
    let best = -1;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].score >= 0 && (best < 0 || boxes[i].score > boxes[best].score)) best = i;
    }
    if (best < 0) break;
    const { items, axis, weight } = boxes[best];
    items.sort((x, y) => x.c[axis] - y.c[axis]);
    let acc = 0;
    let cut = 0;
    while (cut < items.length - 1 && acc < weight / 2) acc += items[cut++].n;
    boxes[best] = makeBox(items.slice(0, cut));
    boxes.push(makeBox(items.slice(cut)));
  }

  return boxes.map(({ items, weight }) =>
    [0, 1, 2].map((a) => Math.round(items.reduce((s, b) => s + b.c[a] * b.n, 0) / weight)),
  );
}

function mapToPalette(pixels, palette) {
  const cache = new Int16Array(32768).fill(-1);
  const indices = new Uint8Array(pixels.length);
  for (let i = 0; i < pixels.length; i++) {
    const k = key15(pixels[i]);
    let idx = cache[k];
    if (idx < 0) {
      // Match the centre of the 15-bit cell.
      const r = ((k >> 10) << 3) + 4;
      const g = (((k >> 5) & 31) << 3) + 4;
      const b = ((k & 31) << 3) + 4;
      let bestDistance = Infinity;
      for (let p = 0; p < palette.length; p++) {
        const dr = r - palette[p][0];
        const dg = g - palette[p][1];
        const db = b - palette[p][2];
        const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
        if (d < bestDistance) {
          bestDistance = d;
          idx = p;
        }
      }
      cache[k] = idx;
    }
    indices[i] = idx;
  }
  return indices;
}

export function quantize(pixels, quality = 10) {
  const exact = exactPalette(pixels);
  if (exact) return exact;
  const step = Math.max(1, Math.min(30, Math.round(quality)));
  // Small rectangles are sampled in full.
  const palette = medianCut(pixels, pixels.length < 65536 ? 1 : step);
  return { palette, indices: mapToPalette(pixels, palette) };
}

/** GIF-flavoured LZW, written out as length-prefixed sub-blocks. */
export function lzwEncode(indices, minCodeSize, out) {
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  const HASH = 1 << 14; // comfortably above the 4096 possible entries
  const keys = new Int32Array(HASH).fill(-1);
  const values = new Uint16Array(HASH);

  const block = new Uint8Array(255);
  let blockLength = 0;
  let bits = 0;
  let bitCount = 0;
  let codeSize = minCodeSize + 1;
  let next = endCode + 1;

  const flushBlock = () => {
    if (!blockLength) return;
    out.byte(blockLength);
    out.bytes(block.subarray(0, blockLength));
    blockLength = 0;
  };
  const emit = (code) => {
    bits |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      block[blockLength++] = bits & 0xff;
      if (blockLength === 255) flushBlock();
      bits >>>= 8;
      bitCount -= 8;
    }
  };
  // The decoder's table trails ours by one entry, so widen right after emitting.
  const widen = () => {
    if (next >= 1 << codeSize && codeSize < 12) codeSize++;
  };

  out.byte(minCodeSize);
  emit(clearCode);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    let slot = ((key >>> 6) ^ (key << 4) ^ key) & (HASH - 1);
    while (keys[slot] !== -1 && keys[slot] !== key) slot = (slot + 1) & (HASH - 1);
    if (keys[slot] === key) {
      prefix = values[slot];
      continue;
    }
    emit(prefix);
    if (next < 4096) {
      widen();
      keys[slot] = key;
      values[slot] = next++;
    } else {
      emit(clearCode);
      keys.fill(-1);
      codeSize = minCodeSize + 1;
      next = endCode + 1;
    }
    prefix = k;
  }
  emit(prefix);
  widen();
  emit(endCode);
  if (bitCount > 0) {
    block[blockLength++] = bits & 0xff;
  }
  flushBlock();
  out.byte(0);
}

function changedRect(prev, cur, width, height) {
  let top = 0;
  let bottom = height - 1;
  const rowSame = (y) => {
    for (let i = y * width, end = i + width; i < end; i++) if (prev[i] !== cur[i]) return false;
    return true;
  };
  while (top < height && rowSame(top)) top++;
  if (top === height) return { x: 0, y: 0, w: 1, h: 1 };
  while (rowSame(bottom)) bottom--;
  let left = width - 1;
  let right = 0;
  for (let y = top; y <= bottom; y++) {
    const row = y * width;
    for (let x = 0; x < left; x++) {
      if (prev[row + x] !== cur[row + x]) {
        left = x;
        break;
      }
    }
    for (let x = width - 1; x > right; x--) {
      if (prev[row + x] !== cur[row + x]) {
        right = x;
        break;
      }
    }
  }
  right = Math.max(right, left);
  return { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
}

export class GifEncoder {
  constructor(width, height, { quality = 10, loop = 0 } = {}) {
    for (const v of [width, height]) {
      if (!Number.isInteger(v) || v < 1 || v > 0xffff) throw new RangeError("GIF dimensions must be 1-65535");
    }
    this.width = width;
    this.height = height;
    this.quality = quality;
    this.frameCount = 0;
    this.previous = null;
    this.finished = false;
    const out = (this.out = new ByteWriter());
    out.ascii("GIF89a");
    out.short(width);
    out.short(height);
    out.byte(0x70); // no global colour table; 8 bits of colour resolution
    out.byte(0);
    out.byte(0);
    // NETSCAPE2.0 application extension; loop count 0 means forever.
    out.bytes([0x21, 0xff, 0x0b]);
    out.ascii("NETSCAPE2.0");
    out.bytes([0x03, 0x01]);
    out.short(loop);
    out.byte(0);
  }

  /** @param {Uint8Array|Uint8ClampedArray} rgba width*height*4 bytes */
  addFrame(rgba, delayMs) {
    if (this.finished) throw new Error("GIF already finished");
    const { width, height, out } = this;
    if (rgba.length !== width * height * 4) throw new RangeError("Frame size does not match the GIF size");
    const full = new Int32Array(width * height);
    for (let i = 0, j = 0; i < full.length; i++, j += 4) {
      full[i] = (rgba[j] << 16) | (rgba[j + 1] << 8) | rgba[j + 2];
    }
    const rect = this.previous
      ? changedRect(this.previous, full, width, height)
      : { x: 0, y: 0, w: width, h: height };
    let pixels = full;
    if (rect.w !== width || rect.h !== height) {
      pixels = new Int32Array(rect.w * rect.h);
      for (let y = 0; y < rect.h; y++) {
        const start = (rect.y + y) * width + rect.x;
        pixels.set(full.subarray(start, start + rect.w), y * rect.w);
      }
    }
    this.previous = full;

    const { palette, indices } = quantize(pixels, this.quality);
    let tableBits = 1;
    while (1 << tableBits < palette.length) tableBits++;

    // Graphic control extension: disposal "keep", delay in hundredths of a second.
    out.bytes([0x21, 0xf9, 0x04, 0x04]);
    out.short(Math.max(0, Math.min(0xffff, Math.round(delayMs / 10))));
    out.byte(0);
    out.byte(0);

    out.byte(0x2c);
    out.short(rect.x);
    out.short(rect.y);
    out.short(rect.w);
    out.short(rect.h);
    out.byte(0x80 | (tableBits - 1)); // local colour table
    const table = new Uint8Array(3 << tableBits);
    palette.forEach((rgb, i) => table.set(rgb, i * 3));
    out.bytes(table);

    lzwEncode(indices, Math.max(2, tableBits), out);
    this.frameCount++;
  }

  finish() {
    if (!this.frameCount) throw new Error("A GIF needs at least one frame");
    if (!this.finished) {
      this.out.byte(0x3b);
      this.finished = true;
    }
    return this.out.result();
  }
}

export function encodeGif({ width, height, frames, quality, loop }) {
  const encoder = new GifEncoder(width, height, { quality, loop });
  for (const f of frames) encoder.addFrame(f.rgba, f.delayMs);
  return encoder.finish();
}
