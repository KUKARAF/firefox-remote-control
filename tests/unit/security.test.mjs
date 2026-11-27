// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression tests for security fixes that cross several areas.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { assertCaptureAllowed, collectTree, requireFrame } from "../../extension/tools/read.js";
import { createRequestGuard } from "../../extension/safety/request-guard.js";
import { redactTabList } from "../../extension/safety/gate.js";
import { describeFiles } from "../../extension/tools/upload.js";
import { handlers as formHandlers } from "../../extension/tools/form.js";
import { handlers as shortcutHandlers } from "../../extension/tools/shortcuts.js";
import { handlers as gifHandlers, clearRecordings, recordAction, recordedFrameCount } from "../../extension/tools/gif.js";
import { createContext, disposeSession, revokeSessions, PLAN_IDLE_MS } from "../../extension/tools/registry.js";

let store;
let frames;
let sent;
let pages;

globalThis.browser = {
  storage: {
    local: {
      get: async (key) => (key in store ? { [key]: structuredClone(store[key]) } : {}),
      set: async (patch) => Object.assign(store, structuredClone(patch)),
    },
    session: { get: async () => ({}), set: async () => {} },
    managed: { get: () => Promise.reject(new Error("Managed storage manifest not found")) },
  },
  webNavigation: { getAllFrames: async () => frames.map((f) => ({ ...f })) },
  tabs: {
    get: async (id) => ({ id, url: frames[0].url }),
    sendMessage: async (tabId, message, { frameId }) => {
      sent.push({ frameId, ...message });
      return { ok: true, result: await pages(message, frameId) };
    },
  },
  runtime: { id: "ext", sendMessage: async () => {} },
};

beforeEach(() => {
  store = {};
  sent = [];
  frames = [
    { frameId: 0, parentFrameId: -1, url: "https://a.example/page" },
    { frameId: 3, parentFrameId: 0, url: "https://a.example/same" },
    { frameId: 5, parentFrameId: 0, url: "https://pay.example/card" },
    { frameId: 7, parentFrameId: 5, url: "about:blank" },
  ];
  pages = (message, frameId) => {
    if (message.cmd === "doc") return { docId: `doc-${frameId}` };
    if (message.cmd === "frameVisible") return { visible: true };
    return {};
  };
});

function frameContext(overrides = {}) {
  const asked = [];
  const ctx = {
    sessionId: "bridge-t",
    gate: {
      checkUrl: async (url) => {
        if (url.includes("blocked.example")) throw Object.assign(new Error("blocked"), { code: "site.blocked" });
      },
      frameStatus: async (url) => {
        if (url.includes("blocked.example")) return "blocked";
        return url.includes("pay.example") ? "ask" : "ok";
      },
      require: async (type, options) => {
        asked.push([type, options.url, options.actionData?.frameOf]);
        return { prompted: true, verify: async () => {} };
      },
    },
    ...overrides,
  };
  return { ctx, asked };
}

test("a frame of another origin needs its own permission, also through about:blank", async () => {
  const { ctx, asked } = frameContext();
  assert.equal(await requireFrame(ctx, 1, 0, "page.pointer"), undefined);
  assert.equal((await requireFrame(ctx, 1, 3, "page.pointer")).docId, "doc-3");
  assert.equal(asked.length, 0, "same origin is covered by the tab's permission");
  const cache = new Map();
  await requireFrame(ctx, 1, 5, "page.keys", { cache, actionData: { text: "x" } });
  // The blank child inherits its parent's origin and shares the answer.
  const child = await requireFrame(ctx, 1, 7, "page.keys", { cache });
  assert.deepEqual(asked, [["page.keys", "https://pay.example/card", "https://a.example/page"]]);
  assert.equal(child.prompted, true);
  await requireFrame(ctx, 1, 5, "page.pointer", { cache });
  assert.equal(asked.length, 2, "another kind of action asks again");
});

test("a refused frame is withheld from the tree and its content is never requested", async () => {
  const { ctx } = frameContext();
  ctx.gate.require = async () => { throw Object.assign(new Error("no"), { code: "permission.refused" }); };
  const base = pages;
  pages = (message, frameId) => (message.cmd === "tree" ? {
    lines: [`line-${frameId}`], viewport: {},
    frames: frameId === 0 ? [{ index: 1, frameId: 5, depth: 1, visible: true }] : [],
  } : base(message, frameId));
  const tree = await collectTree(1, ctx, { filter: "all" });
  assert.deepEqual(tree.lines, ["line-0", " [frame content withheld: no permission for the embedded site]"]);
  assert.ok(!sent.some((m) => m.cmd === "tree" && m.frameId === 5));
});

test("a frame that moves to another origin during extraction is withheld", async () => {
  const { ctx } = frameContext();
  const base = pages;
  pages = (message, frameId) => {
    if (message.cmd !== "tree") return base(message, frameId);
    if (frameId === 5) {
      assert.equal(message.expectDoc, "doc-5");
      frames[2].url = "https://elsewhere.example/";
    }
    return {
      lines: [`secret-${frameId}`], viewport: {},
      frames: frameId === 0 ? [{ index: 1, frameId: 5, depth: 1, visible: true }] : [],
    };
  };
  const tree = await collectTree(1, ctx, { filter: "all" });
  assert.ok(!tree.lines.join().includes("secret-5"), tree.lines.join("\n"));
});

test("hidden foreign frames are skipped without asking", async () => {
  const { ctx, asked } = frameContext();
  const base = pages;
  pages = (message, frameId) => (message.cmd === "tree" ? {
    lines: [`line-${frameId}`], viewport: {},
    frames: frameId === 0 ? [{ index: 1, frameId: 5, depth: 1, visible: false }] : [],
  } : base(message, frameId));
  const tree = await collectTree(1, ctx, { filter: "all" });
  assert.match(tree.lines[1], /hidden frame/);
  assert.equal(asked.length, 0);
});

test("captures are refused while a blocked frame is visible, and ask for protected ones", async () => {
  const { ctx, asked } = frameContext();
  await assertCaptureAllowed(ctx, 1);
  assert.deepEqual(asked.map((a) => a[1]), ["https://pay.example/card"]);
  await assert.rejects(assertCaptureAllowed(ctx, 1, { prompt: false }), { code: "frame.blocks_capture" });
  frames.push({ frameId: 9, parentFrameId: 0, url: "https://blocked.example/" });
  await assert.rejects(assertCaptureAllowed(ctx, 1), { code: "frame.blocks_capture" });
  // Certainly invisible frames do not matter.
  const base = pages;
  pages = (message, frameId) => (message.cmd === "frameVisible" ? { visible: false } : base(message, frameId));
  await assertCaptureAllowed(ctx, 1, { prompt: false });
});

test("the request guard cancels blocked documents and metadata requests of agent tabs", async () => {
  const noted = [];
  const guard = createRequestGuard({
    isAgentTab: (id) => id === 1,
    categorize: async (url) => (url.includes("vault") ? "user_blocked" : "allowed"),
    record: (tabId, url) => noted.push(url),
  });
  const request = (url, type = "main_frame", tabId = 1) => guard({ url, type, tabId });
  assert.deepEqual(await request("https://vault.example/"), { cancel: true });
  assert.deepEqual(await request("https://vault.example/", "sub_frame"), { cancel: true });
  assert.deepEqual(await request("https://ok.example/"), {});
  assert.deepEqual(request("http://169.254.169.254/latest", "xmlhttprequest"), { cancel: true });
  assert.deepEqual(request("ws://169.254.169.254/", "websocket"), { cancel: true });
  assert.equal(request("https://vault.example/", "main_frame", 2), undefined, "other tabs are untouched");
  assert.deepEqual(noted, ["https://vault.example/"]);
  const broken = createRequestGuard({ isAgentTab: () => true, categorize: async () => { throw new Error("x"); }, record() {} });
  assert.deepEqual(await broken({ url: "https://a.example/", type: "main_frame", tabId: 1 }), { cancel: true });
});

test("tab lists never name blocked pages", async () => {
  const list = await redactTabList([
    { tabId: 1, title: "Vault of Ada", url: "https://vault.bitwarden.com/x?item=1" },
    { tabId: 2, title: "Fine", url: "https://a.example/" },
    { tabId: 3, title: "meta", url: "http://169.254.169.254/token" },
  ]);
  assert.ok(!JSON.stringify(list).includes("Ada"));
  assert.ok(!JSON.stringify(list).includes("169.254"));
  assert.equal(list[1].title, "Fine");
});

test("upload prompts name the files and preview images", () => {
  const [image, other] = describeFiles([
    { name: "shot.jpg", mimeType: "image/jpeg", data: "aGVsbG8=" },
    { name: "a.txt", mimeType: "text/plain", data: "aGVsbG8=" },
  ]);
  assert.deepEqual(image, { name: "shot.jpg", mimeType: "image/jpeg", size: 5, thumbnail: "aGVsbG8=" });
  assert.equal(other.thumbnail, undefined);
});

test("form_input shows the agent's value, masked, even for a field the page calls secret", async () => {
  pages = (message) => {
    if (message.cmd === "doc") return { docId: "d" };
    if (message.cmd === "peek") return { sensitive: true };
    if (message.cmd === "probe") return { key: "k" };
    return {};
  };
  const seen = [];
  const ctx = {
    sessionId: "s", tabs: { assertMember: async () => {} },
    gate: { require: async (type, o) => { seen.push(o.actionData); return { prompted: true, verify: async () => {} }; } },
  };
  await formHandlers.form_input({ tabId: 1, ref: "ref_1", value: "agent-held-data" }, ctx);
  assert.deepEqual(seen, [{ text: "agent-held-data", masked: true }]);
  const set = sent.find((m) => m.cmd === "setValue");
  assert.deepEqual([set.expectDoc, set.expectKey], ["d", "k"]);
});

test("a shortcut started by the bridge is confirmed in full with its rules", async () => {
  const prompt = `${"x".repeat(3000)} END-OF-PROMPT`;
  const record = { id: "s1", command: "go", title: "Go", prompt, skipPermissions: true };
  const { STORAGE_KEY: SHORTCUT_KEY } = await import("../../extension/automations/shortcuts.js");
  store[SHORTCUT_KEY] = [record];
  let summary;
  const ctx = {
    surface: "bridge", sessionId: "bridge-a", settings: {}, currentTabId: undefined,
    tabs: { listTabs: async () => [] },
    gate: {
      checkUrl: async () => {},
      require: async (type, o) => {
        summary = o.actionData.text;
        throw new Error("stop here");
      },
    },
  };
  await assert.rejects(shortcutHandlers.shortcuts_execute({ command: "go" }, ctx), /stop here/);
  assert.match(summary, /END-OF-PROMPT/);
  assert.match(summary, /remote-control permission rules/);
  assert.doesNotMatch(summary, /will NOT ask/);
});

test("recording needs read permission, and recordings end with Stop and disposal", async () => {
  const requested = [];
  const ctx = {
    sessionId: "bridge-gif", currentTabId: 1,
    tabs: { assertMember: async () => {} },
    gate: {
      checkAfter: async () => {},
      require: async (type) => {
        requested.push(type);
        throw Object.assign(new Error("no"), { code: "permission.refused" });
      },
    },
  };
  const result = await gifHandlers.gif_creator({ action: "start_recording", tabId: 1 }, ctx);
  assert.match(result.output, /could not be captured/);
  assert.deepEqual(requested, ["page.view"]);
  assert.equal(recordedFrameCount("bridge-gif"), 0);
  // A refusal during the recording ends it instead of asking after every action.
  await assert.rejects(recordAction({ tool: "computer", args: { action: "wait" }, ctx, result: {}, tabId: 1 }));
  await recordAction({ tool: "computer", args: { action: "wait" }, ctx, result: {}, tabId: 1 });
  assert.equal(requested.length, 2);
  for (const end of [() => clearRecordings("bridge-gif"), () => revokeSessions("bridge-"), () => disposeSession("bridge-gif")]) {
    await createContext({ surface: "bridge", sessionId: "bridge-gif", sessionName: "g", toolUseId: "t" });
    await gifHandlers.gif_creator({ action: "start_recording", tabId: 1 }, ctx);
    end();
    const again = await gifHandlers.gif_creator({ action: "stop_recording", tabId: 1 }, ctx);
    assert.match(again.output, /No recording/);
  }
});

test("bridge plans end on revocation, disposal and after being idle", async (t) => {
  const make = () => createContext({ surface: "bridge", sessionId: "bridge-plan", sessionName: "p", toolUseId: "t" });
  const approve = (ctx) => { ctx.plan.approved = true; ctx.plan.domains.add("a.example"); };
  for (const end of [() => revokeSessions("bridge-"), () => disposeSession("bridge-plan")]) {
    const ctx = await make();
    approve(ctx);
    end();
    assert.equal(ctx.plan.approved, false, "calls already running lose it too");
    assert.equal((await make()).plan.domains.size, 0);
  }
  const ctx = await make();
  approve(ctx);
  assert.equal((await make()).plan.approved, true);
  const real = Date.now;
  t.after(() => { Date.now = real; });
  Date.now = () => real() + PLAN_IDLE_MS + 1000;
  assert.equal((await make()).plan.approved, false);
});
