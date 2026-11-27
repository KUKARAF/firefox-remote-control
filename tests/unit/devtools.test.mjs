// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

import { GifEncoder, encodeGif } from "../../extension/tools/gif-encoder.js";
import {
  LIMITS, capOutput, formatEnvelope, handlers as jsHandlers, pageRunner, redactText, sanitizeString, sanitizeValue,
} from "../../extension/tools/javascript.js";
import { addEntries, bufferFor, filterEntries, formatEntries, MAX_ENTRIES } from "../../extension/tools/console.js";
import { cleanUrl, createNetworkStore, formatRequests } from "../../extension/tools/network.js";
import {
  MAX_FRAMES, bytesToBase64, describeAction, drawOverlays, frameDelay, handlers as gifHandlers,
  pushFrame, sanitizeFilename,
} from "../../extension/tools/gif.js";

// ------------------------------------------------------------ GIF decoder

function decodeGif(b) {
  let p = 0;
  const byte = () => {
    assert.ok(p < b.length, "unexpected end of file");
    return b[p++];
  };
  const short = () => byte() | (byte() << 8);
  const text = (n) => String.fromCharCode(...b.subarray(p, (p += n)));
  const subBlocks = () => {
    const out = [];
    for (let n = byte(); n; n = byte()) for (let i = 0; i < n; i++) out.push(byte());
    return out;
  };
  assert.equal(text(6), "GIF89a");
  const width = short();
  const height = short();
  assert.equal(byte() & 0x80, 0);
  byte();
  byte();
  const canvas = new Uint8Array(width * height * 3);
  const frames = [];
  let loop = null;
  let delay = 0;
  for (;;) {
    const tag = byte();
    if (tag === 0x3b) break;
    if (tag === 0x21) {
      const label = byte();
      if (label === 0xf9) {
        assert.equal(byte(), 4);
        byte();
        delay = short() * 10;
        byte();
        assert.equal(byte(), 0);
      } else if (label === 0xff) {
        assert.equal(text(byte()), "NETSCAPE2.0");
        const data = subBlocks();
        loop = data[1] | (data[2] << 8);
      } else subBlocks();
      continue;
    }
    assert.equal(tag, 0x2c);
    const [x, y, w, h] = [short(), short(), short(), short()];
    const flags = byte();
    assert.ok(flags & 0x80, "local colour table expected");
    const table = b.subarray(p, (p += 3 << ((flags & 7) + 1)));
    const minSize = byte();
    const data = subBlocks();
    const clear = 1 << minSize;
    let size = minSize + 1;
    let dict = [];
    let prev = null;
    let bits = 0;
    let count = 0;
    let at = 0;
    const out = [];
    const reset = () => {
      dict = [];
      for (let i = 0; i < clear; i++) dict[i] = [i];
      dict[clear] = dict[clear + 1] = [];
      size = minSize + 1;
      prev = null;
    };
    reset();
    for (;;) {
      while (count < size) {
        assert.ok(at < data.length, "LZW stream ended without end code");
        bits |= data[at++] << count;
        count += 8;
      }
      const code = bits & ((1 << size) - 1);
      bits >>>= size;
      count -= size;
      if (code === clear) {
        reset();
        continue;
      }
      if (code === clear + 1) break;
      let entry;
      if (code < dict.length) entry = dict[code];
      else {
        assert.equal(code, dict.length, "invalid LZW code");
        entry = [...prev, prev[0]];
      }
      for (const v of entry) out.push(v);
      if (prev && dict.length < 4096) {
        dict.push([...prev, entry[0]]);
        if (dict.length === 1 << size && size < 12) size++;
      }
      prev = entry;
    }
    assert.equal(at, data.length, "trailing LZW data");
    assert.equal(out.length, w * h);
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const c = out[j * w + i] * 3;
        canvas.set(table.subarray(c, c + 3), ((y + j) * width + x + i) * 3);
      }
    }
    frames.push({ delay, rect: [x, y, w, h], rgb: canvas.slice() });
  }
  assert.equal(p, b.length);
  return { width, height, loop, frames };
}

function image(width, height, fn) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set([...fn(x, y), 255], (y * width + x) * 4);
  }
  return rgba;
}

function maxError(rgb, rgba) {
  let worst = 0;
  let total = 0;
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    for (let k = 0; k < 3; k++) {
      const d = Math.abs(rgb[i + k] - rgba[j + k]);
      worst = Math.max(worst, d);
      total += d;
    }
  }
  return { worst, mean: total / rgb.length };
}

// Pseudo-random pixels from 256 colours force many LZW table resets.
function noise(width, height, colors, seed) {
  let s = seed;
  return image(width, height, () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const v = (s >>> 16) % colors;
    return [v, (v * 7) & 255, 255 - v];
  });
}

const W = 200;
const H = 150;
const flat = image(W, H, (x, y) => (x < 100 ? [255, 255, 255] : y < 75 ? [15, 157, 138] : [3, 5, 7]));
const changed = flat.slice();
for (let y = 20; y < 30; y++) for (let x = 40; x < 70; x++) changed.set([200, 10, 10, 255], (y * W + x) * 4);
const noisy = noise(W, H, 256, 42);
const gradient = image(W, H, (x, y) => [x, y, (x + y) >> 1]);
const SOURCES = [flat, changed, changed, noisy, gradient];
const DELAYS = [300, 1500, 800, 800, 2800];
const sample = () =>
  encodeGif({ width: W, height: H, frames: SOURCES.map((rgba, i) => ({ rgba, delayMs: DELAYS[i] })) });

test("GIF round trip: structure, delays, loop and pixels", () => {
  const gif = decodeGif(sample());
  assert.deepEqual([gif.width, gif.height, gif.loop], [W, H, 0]);
  assert.deepEqual(gif.frames.map((f) => f.delay), DELAYS);
  for (const i of [0, 1, 2, 3]) assert.equal(maxError(gif.frames[i].rgb, SOURCES[i]).worst, 0, `frame ${i}`);
  assert.ok(maxError(gif.frames[4].rgb, gradient).mean < 6);
  assert.deepEqual(gif.frames[1].rect, [40, 20, 30, 10]);
  assert.deepEqual(gif.frames[2].rect, [0, 0, 1, 1]);
});

test("GIF round trip: tiny and few-colour images at many sizes", () => {
  for (const [w, h, colors] of [[1, 1, 1], [2, 1, 2], [7, 3, 3], [64, 64, 5], [513, 7, 17], [300, 300, 2], [256, 256, 200]]) {
    for (const seed of [1, 9]) {
      const rgba = noise(w, h, colors, seed);
      const gif = decodeGif(encodeGif({ width: w, height: h, frames: [{ rgba, delayMs: 100 }] }));
      assert.equal(maxError(gif.frames[0].rgb, rgba).worst, 0, `${w}x${h}/${colors}`);
    }
  }
});

test("GIF round trip agrees with Pillow", (t) => {
  if (spawnSync("python3", ["-I", "-c", "import PIL"]).status !== 0) return t.skip("Pillow not installed");
  const dir = mkdtempSync(join(tmpdir(), "rcff-gif-"));
  try {
    const bytes = sample();
    writeFileSync(join(dir, "a.gif"), bytes);
    const script = `
import sys
from PIL import Image
im = Image.open(sys.argv[1])
print(im.n_frames, im.info.get("loop"), im.size[0], im.size[1])
with open(sys.argv[2], "wb") as out:
    delays = []
    for i in range(im.n_frames):
        im.seek(i)
        im.load()
        delays.append(im.info["duration"])
        out.write(im.convert("RGB").tobytes())
print(*delays)
`;
    const run = spawnSync("python3", ["-I", "-c", script, join(dir, "a.gif"), join(dir, "a.raw")], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const [head, delays] = run.stdout.trim().split("\n");
    assert.equal(head, `5 0 ${W} ${H}`);
    assert.equal(delays, DELAYS.join(" "));
    const raw = readFileSync(join(dir, "a.raw"));
    const ours = decodeGif(bytes);
    ours.frames.forEach((f, i) => {
      assert.ok(Buffer.from(f.rgb).equals(raw.subarray(i * W * H * 3, (i + 1) * W * H * 3)), `frame ${i}`);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GIF encoder rejects bad input", () => {
  assert.throws(() => new GifEncoder(0, 5));
  assert.throws(() => new GifEncoder(2, 2).addFrame(new Uint8Array(4), 10));
  assert.throws(() => new GifEncoder(2, 2).finish());
});

// ------------------------------------------------------------ secret filter

// Test data is assembled at run time, so that no scanner mistakes this file for a leak.
const part = (...pieces) => pieces.join("");
const WEB_TOKEN = part("eyJ", "0eXAiOiJKV1QifQ", ".", "eyJ1c2VyIjoidGVzdGVyIn0", ".", "c2lnbmF0dXJlLWJ5dGVz");
const VENDOR = part("ghp", "_", "Q7w8E9r0T1y2U3i4O5p6A7s8D9f0");
const RANDOM = part("q7Rk2Lm9", "Xa4Tz8Wc1", "Nv6Bp3Hs5Jd0Fg2Qy");

test("secrets are replaced where they stand and the rest is kept", () => {
  const cases = [
    [`token is ${WEB_TOKEN} here`, "token is «hidden: web token» here"],
    [`Authorization: Bearer ${RANDOM}`, "Authorization: Bearer «hidden: authorization value»"],
    [`use ${VENDOR} now`, "use «hidden: API key» now"],
    [part("-----BEGIN RSA ", "PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\ndone"), "«hidden: private key»\ndone"],
    ["postgres://admin:s3cret@db.example/app", "postgres://admin:«hidden: URL password»@db.example/app"],
    ["https://x.example/cb?access_token=abc12345&page=2", "https://x.example/cb?access_token=«hidden: named secret»&page=2"],
    ['{"user":"ann","password":"two words"}', '{"user":"ann","password":"«hidden: named secret»"}'],
    ["PHPSESSID=r8d2k1m4n7; lang=en", "PHPSESSID=«hidden: named secret»; lang=en"],
    [`zz=${RANDOM}; lang=en`, "zz=«hidden: cookie value»; lang=en"],
    ["paid with 4242 4242 4242 4242 today", "paid with «hidden: card number» today"],
    ["to DE89 3704 0044 0532 0130 00 please", "to «hidden: bank account number» please"],
    ["ssn 536-22-1234.", "ssn «hidden: national ID number»."],
    [RANDOM, "«hidden: opaque token»"],
  ];
  for (const [input, expected] of cases) assert.equal(redactText(input), expected, input);
});

test("ordinary results pass through unchanged", () => {
  for (const text of [
    "Welcome back, Ann", "theme=dark; lang=en", "?page=3&sort=name&code=PL", "Password: required",
    "const token = getToken();", "sk-navigation-drawer-container", "Basic configuration-of-everything",
    "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "123e4567-e89b-12d3-a456-426614174000", "AbstractWidgetFactoryProviderBeanV2Impl",
    "1732665600000", "order 4242424242424241", "https://example.com/some/long/path/Page2",
    "nextPageToken=CAoQAA", "version 10.20.3000-4",
  ]) {
    assert.equal(redactText(text), text);
  }
});

test("matching hostile text stays fast", () => {
  const started = Date.now();
  for (const unit of ["eyJ", "eyJ-", "a.", "a=", '"a":"', "1 ", "AB12 ", "-----BEGIN ", "a://b:"]) {
    redactText(unit.repeat(60000 / unit.length));
  }
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
});

test("values under secret names, records and pairs are withheld", () => {
  const hidden = "«hidden: named secret»";
  const out = sanitizeValue({
    userPassword: "x", API_KEY: "k", "set-cookie": ["a=b"], clientSecret: { v: 1 }, passwordHash: "h", cvv: 123,
    hasPassword: true, tokenCount: 4, maxToken: 9, nextPageToken: "p2", author: "Ann", password: "",
    jar: [{ name: "sessionid", value: "abc", domain: "a.example" }, { name: "theme", value: "dark" }],
    field: { type: "password", value: "pw" },
    entries: [["refresh_token", "r-123456"], ["color", "green99"]],
  });
  for (const key of ["userPassword", "API_KEY", "set-cookie", "clientSecret", "passwordHash", "cvv"]) {
    assert.equal(out[key], hidden, key);
  }
  assert.deepEqual([out.hasPassword, out.tokenCount, out.maxToken, out.nextPageToken, out.author, out.password],
    [true, 4, 9, "p2", "Ann", ""]);
  assert.deepEqual(out.jar, [
    { name: "sessionid", value: hidden, domain: "a.example" }, { name: "theme", value: "dark" },
  ]);
  assert.equal(out.field.value, hidden);
  assert.deepEqual(out.entries, [["refresh_token", hidden], ["color", "green99"]]);
  assert.equal(sanitizeValue({ n: 4242424242424242 }).n, "«hidden: card number»");
  assert.deepEqual(Object.keys(sanitizeValue({ [VENDOR]: 1 })), ["«hidden: API key»"]);
});

test("depth, breadth, node and length limits", () => {
  let deep = 1;
  for (let i = 0; i <= LIMITS.maxDepth; i++) deep = [deep];
  assert.match(JSON.stringify(sanitizeValue(deep)), /nested too deeply/);
  const long = sanitizeValue(Array.from({ length: LIMITS.maxEntries + 7 }, (_, i) => i));
  assert.equal(long.length, LIMITS.maxEntries + 1);
  assert.equal(long.at(-1), "«cut: 7 more items»");
  const wide = sanitizeValue(Object.fromEntries(Array.from({ length: LIMITS.maxEntries + 3 }, (_, i) => [`k${i}`, i])));
  assert.equal(wide["«cut»"], "3 more keys");
  const bushy = Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => 1));
  assert.match(JSON.stringify(sanitizeValue(bushy)), /result too large/);
  assert.match(sanitizeString("word ".repeat(5000), LIMITS.maxString), /«cut: \d+ more characters/);
  assert.ok(sanitizeString("word ".repeat(9000)).length <= LIMITS.maxOutput);
  // A secret straddling the cut is recognised first.
  assert.doesNotMatch(sanitizeString(`${"w ".repeat(40)}${VENDOR}`, 90), /ghp_/);
  const proto = sanitizeValue(JSON.parse('{"__proto__": {"a": 1}}'));
  assert.deepEqual(Object.keys(proto), ["__proto__"]);
});

test("envelope formatting and output cap", () => {
  assert.equal(formatEnvelope({ kind: "undefined" }), "undefined");
  assert.equal(formatEnvelope({ kind: "null" }), "null");
  assert.equal(formatEnvelope({ kind: "string", value: "hi" }), "hi");
  assert.equal(formatEnvelope({ kind: "string", value: WEB_TOKEN }), "«hidden: web token»");
  assert.equal(formatEnvelope({ kind: "function", value: `() => "${VENDOR}"` }), '() => "«hidden: API key»"');
  assert.equal(formatEnvelope({ kind: "json", value: { a: [1] } }), JSON.stringify({ a: [1] }, null, 2));
  const big = formatEnvelope({ kind: "json", value: Array(100).fill("word ".repeat(200)) });
  assert.ok(big.length <= LIMITS.maxOutput);
  assert.match(big, /«cut: \d+ more characters/);
  assert.equal(capOutput("short"), "short");
});

// pageRunner runs from its source text, as it does when injected into a page.
async function runInRealm(code, context = vm.createContext({}), options) {
  const runner = vm.runInContext(`(${pageRunner.toString()})`, context, options);
  return JSON.parse(JSON.stringify(await runner(code)));
}

test("pageRunner: REPL values, await, return, isolation and errors", async () => {
  const context = vm.createContext({ setTimeout });
  const value = async (code) => {
    const env = await runInRealm(code, context);
    assert.ok(env.ok, `${code}: ${env.error}`);
    return env.result.value ?? env.result.kind;
  };
  assert.equal(await value("1 + 1"), 2);
  assert.equal(await value("const a = 2; a * 3"), 6);
  assert.equal(await value("const a = 5; a"), 5, "declarations must not leak between calls");
  assert.equal(await value("await Promise.resolve(7)"), 7);
  assert.equal(await value("const x = await Promise.resolve(2);\nx + 1;"), 3);
  assert.equal(await value("const x = await 2; // note; here\nx * 5; // trailing"), 10);
  assert.equal(await value("const u = 'http://a;b';\nawait u"), "http://a;b");
  assert.deepEqual(await value("await 0;\n({\n  k: [1, 2]\n})"), { k: [1, 2] });
  assert.equal(await value("if (true) { return 4 }\n5"), 4);
  assert.equal(await value("let n = 0;\nfor (const i of [1, 2, 3])\n  n += await i;\nn"), 6);
  assert.equal(await value("Promise.resolve('p')"), "p");
  assert.equal(await value("void 0"), "undefined");
  assert.equal(await value("null"), "null");
  assert.equal((await runInRealm("(function f() {})")).result.kind, "function");
  assert.equal(await value("const o = {}; o.self = o; o").then((v) => v.self), "[Circular]");
  assert.equal((await value("Array.from({length: 500}, (_, i) => i)")).length, 500);
  assert.equal(await value("({ nodeType: 1, nodeName: 'DIV', id: 'a', className: 'b c' })"), "<div#a.b.c>");
  assert.match((await runInRealm("throw new TypeError('boom')")).error, /TypeError: boom/);
  assert.match((await runInRealm("syntax error here")).error, /SyntaxError/);
  assert.match((await runInRealm("JSON.parse('{')")).error, /SyntaxError/);
});

test("pageRunner reports a CSP block before running any code", async () => {
  const context = vm.createContext({}, { codeGeneration: { strings: false } });
  assert.deepEqual(await runInRealm("globalThis.ran = true", context), { cspBlocked: true });
  assert.equal(context.ran, undefined);
});

test("javascript_tool honours the setting and the gate, and filters output", async (t) => {
  const calls = [];
  const ctx = {
    sessionId: "chat-1",
    settings: { javascriptToolEnabled: false },
    tabs: { assertMember: async () => {} },
    gate: {
      require: async (type, o) => {
        calls.push([type, o.actionData.code]);
        return { verify: async () => calls.push(["verify"]) };
      },
    },
  };
  const args = { action: "javascript_exec", text: "document.cookie", tabId: 1 };
  await assert.rejects(jsHandlers.javascript_tool(args, ctx), { code: "script.disabled" });
  assert.equal(calls.length, 0);

  ctx.settings.javascriptToolEnabled = true;
  let isolated = 0;
  let main;
  globalThis.browser = {
    scripting: {
      executeScript: async (details) => {
        assert.equal(details.world, "MAIN");
        return [main];
      },
    },
    tabs: {
      executeScript: async () => { isolated++; return [{ ok: true }]; },
      sendMessage: async () => ({ ok: true, result: { docId, href: "https://a.example/", timeOrigin: 1 } }),
    },
  };
  var docId = "one";
  t.after(() => delete globalThis.browser);

  main = { result: { ok: true, result: { kind: "string", value: "sessionid=k3j4h5g6f7; lang=en" } } };
  const result = await jsHandlers.javascript_tool(args, ctx);
  assert.deepEqual(calls, [["page.script", "document.cookie"], ["verify"]]);
  assert.equal(result.output, "sessionid=«hidden: named secret»; lang=en");

  // A CSP block refuses the call. The code is never evaluated in any other realm.
  for (const blocked of [{ result: { cspBlocked: true } }, { error: { message: "call to eval() blocked by CSP" } }]) {
    main = blocked;
    await assert.rejects(jsHandlers.javascript_tool(args, ctx), { code: "script.csp_blocked" });
  }
  assert.equal(isolated, 0);

  // The document is replaced while the user is deciding: nothing runs.
  let executed = 0;
  globalThis.browser.scripting.executeScript = async () => { executed++; return [main]; };
  const approve = ctx.gate.require;
  ctx.gate.require = async (...a) => {
    docId = "two";
    return approve(...a);
  };
  await assert.rejects(jsHandlers.javascript_tool(args, ctx), { code: "page.replaced" });
  assert.equal(executed, 0);
});

// ------------------------------------------------------------ console and network

test("console buffer, host reset, filters and formatting", () => {
  const entry = (type, text) => JSON.stringify({ type, text, time: 0 });
  addEntries(5, "a.example", [entry("log", "one [x"), entry("error", "Two"), "not json", entry("exception", "three")]);
  let buf = bufferFor(5, "a.example");
  assert.equal(buf.entries.length, 3);
  assert.equal(filterEntries(buf.entries, { onlyErrors: true }).length, 2);
  assert.equal(filterEntries(buf.entries, { pattern: "two|THREE" }).length, 2);
  assert.equal(filterEntries(buf.entries, { pattern: "^two$" }).length, 0, "not a regular expression");
  assert.equal(filterEntries(buf.entries, { pattern: "[x" }).length, 1);
  // An expression that would backtrack for ever returns at once.
  const started = Date.now();
  filterEntries([{ type: "log", text: `${"a".repeat(5000)}!` }], { pattern: "(a+)+$" });
  assert.ok(Date.now() - started < 500);
  const text = formatEntries(buf.entries, 2);
  assert.match(text, /^2 of 3 console messages/);
  assert.match(text, /\[2\] .* ERROR\nTwo/);
  addEntries(5, "a.example", Array(MAX_ENTRIES + 5).fill(entry("log", "x")));
  assert.equal(bufferFor(5, "a.example").entries.length, MAX_ENTRIES);
  assert.equal(bufferFor(5, "b.example").entries.length, 0);
});

test("network store tracks status, failures, redirects and host changes", () => {
  const store = createNetworkStore();
  const req = (requestId, url, type = "xmlhttprequest") =>
    store.request({ tabId: 1, requestId, url, method: "GET", type });
  req("1", "https://a.example/", "main_frame");
  req("2", "https://user:pw@cdn.example/x");
  req("3", "https://a.example/down");
  store.finish({ tabId: 1, requestId: "1", statusCode: 200 });
  store.finish({ tabId: 1, requestId: "3", error: "NS_ERROR_CONNECTION_REFUSED" });
  let { entries } = store.get(1);
  assert.deepEqual(entries.map((e) => e.status), [200, "pending", "failed (NS_ERROR_CONNECTION_REFUSED)"]);
  assert.equal(entries[1].url, "https://cdn.example/x");
  assert.match(formatRequests(entries, 2, "x"), /only 2 listed[\s\S]*\[1\] GET 200 https:\/\/a\.example\//);
  req("4", "https://b.example/", "main_frame");
  assert.equal(store.get(1).entries.length, 1);
  for (let i = 0; i < 1100; i++) req(`n${i}`, "https://b.example/i");
  assert.equal(store.get(1).entries.length, 500);
  assert.ok(cleanUrl(`data:text/plain,${"a".repeat(500)}`).length <= 83);
});

// ------------------------------------------------------------ recorder helpers

test("action labels never reveal typed text", () => {
  assert.equal(describeAction("computer", { action: "type", text: "hunter2" }).label, "Text entry (not shown)");
  assert.equal(describeAction("computer", { action: "key", text: "h u n t e r 2" }).label, "Keys (not shown)");
  assert.equal(describeAction("computer", { action: "key", text: "ctrl+a Enter" }).label, "Keys: ctrl+a Enter");
  assert.equal(describeAction("computer", { action: "key", text: "shift+p" }).label, "Keys (not shown)");
  assert.equal(
    describeAction("navigate", { url: "https://u:p@example.com/reset?token=abc#x" }).label,
    "Open example.com/reset",
  );
});

test("delays, frame cap and file names", () => {
  assert.deepEqual(
    ["wait", "screenshot", "click", "drag", "navigate", "type"].map((x) => frameDelay(x)),
    [450, 450, 1200, 1200, 1700, 950],
  );
  assert.equal(frameDelay("click", true), 3800);
  const frames = [];
  for (let i = 0; i < 60; i++) pushFrame(frames, i);
  assert.deepEqual([frames.length, frames[0]], [MAX_FRAMES, 60 - MAX_FRAMES]);
  assert.equal(sanitizeFilename("../../etc/pass:wd"), "pass_wd.gif");
  assert.equal(sanitizeFilename("a.GIF"), "a.GIF");
  assert.equal(sanitizeFilename(undefined, new Date(0)), "recording-1970-01-01T00-00-00-000Z.gif");
  assert.equal(Buffer.from(bytesToBase64(new Uint8Array(100000).fill(7)), "base64").length, 100000);
});

test("overlays can be switched off individually", () => {
  const draw = (options) => {
    const calls = [];
    const g = new Proxy(
      {},
      {
        get: (_, name) => (name === "measureText" ? () => ({ width: 50 }) : (...a) => calls.push([name, ...a])),
        set: () => true,
      },
    );
    drawOverlays(g, { type: "click", label: "Clicked", point: [10, 10], marker: true }, {
      options, scale: 2, width: 800, height: 600, index: 0, total: 2,
    });
    return calls;
  };
  assert.ok(draw({}).some((c) => c[0] === "arc" && c[1] === 20 && c[2] === 20), "marker is scaled");
  const off = {
    showClickIndicators: false, showDragPaths: false, showActionLabels: false,
    showProgressBar: false, showWatermark: false,
  };
  assert.deepEqual(draw(off).map((c) => c[0]), ["save", "restore"]);
});

test("gif_creator state messages and export validation", async () => {
  const ctx = {
    sessionId: "chat-gif",
    tabs: { assertMember: async () => {} },
    gate: { checkAfter: async () => { throw new Error("blocked"); } },
  };
  const run = (action, extra = {}) => gifHandlers.gif_creator({ action, tabId: 1, ...extra }, ctx);
  assert.match((await run("stop_recording")).output, /No recording/);
  assert.match((await run("start_recording")).output, /Recording started.*could not be captured/);
  assert.match((await run("start_recording")).output, /already in progress/);
  await run("stop_recording");
  await assert.rejects(run("export", { download: true }), { code: "gif.empty" });
  assert.match((await run("clear")).output, /Discarded 0/);
});
