// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { hostMatches, domainCovers, parseHostEntry, netlocOf } from "../../extension/safety/hosts.js";
import {
  DEFAULT_BLOCKLIST, categorizeHost, isMetadataHost, parseEntryList, resolveBlocklist,
} from "../../extension/safety/blocklist.js";
import {
  normalizePattern, globMatch, matchesManagedPatterns, resetManagedCache,
} from "../../extension/safety/managed.js";
import { evaluate, listPermissions, addPermission } from "../../extension/safety/permissions.js";
import { neutralize } from "../../extension/safety/sanitize.js";
import { createGate, isRestrictedUrl, resetDenialBackoff } from "../../extension/safety/gate.js";
import { promptViaWindow } from "../../extension/safety/prompt-window.js";
import { recordNavigation } from "../../extension/safety/nav-watch.js";

// ---- a minimal fake of the browser APIs the gate touches ----

let store;
let tabs;
let managed;
let windowsMade;
let messageListeners;
let removedListeners;

const managedMissing = () => Promise.reject(new Error("Managed storage manifest not found"));

globalThis.browser = {
  storage: {
    local: {
      get: async (key) => (key in store ? { [key]: structuredClone(store[key]) } : {}),
      set: async (patch) => Object.assign(store, structuredClone(patch)),
    },
    managed: { get: () => managed() },
  },
  tabs: {
    get: async (id) => {
      if (!tabs.has(id)) throw new Error(`Invalid tab ID: ${id}`);
      return { id, ...tabs.get(id) };
    },
    update: async (id, props) => Object.assign(tabs.get(id), props),
  },
  windows: {
    create: async (options) => { windowsMade.push(options); return { id: windowsMade.length }; },
    update: async () => {},
    remove: async () => {},
    onRemoved: { addListener: (f) => removedListeners.push(f) },
  },
  runtime: {
    id: "ext-id",
    getURL: (path) => `moz-extension://uuid/${path}`,
    onMessage: { addListener: (f) => messageListeners.push(f) },
  },
};
messageListeners = [];
removedListeners = [];

beforeEach(() => {
  resetDenialBackoff();
  store = {};
  tabs = new Map([[1, { url: "https://example.com/page" }]]);
  managed = managedMissing;
  windowsMade = [];
  resetManagedCache();
});

function makeCtx(overrides = {}) {
  const prompts = [];
  const ctx = {
    surface: "chat", sessionId: "chat-1", permissionMode: "confirm_each",
    plan: { approved: false, domains: new Set() },
    signal: new AbortController().signal,
    answer: { allowed: true, duration: "once" },
    ...overrides,
  };
  if (!("promptUser" in overrides)) {
    ctx.promptUser = async (request) => { prompts.push(request); return ctx.answer; };
  }
  return { ctx, gate: createGate(ctx), prompts };
}

const code = (expected) => (e) => e.code === expected;

// ---- host matching ----

test("grant host matching", () => {
  assert.ok(hostMatches("example.com", "www.example.com."));
  assert.ok(hostMatches("www.Example.com", "example.com"));
  assert.ok(!hostMatches("example.com", "a.example.com"));
  assert.ok(!hostMatches("example.com", "example.com:8443"));
  assert.ok(!hostMatches("localhost:3000", "localhost:4000"));
  assert.ok(hostMatches("*.example.com", "example.com"));
  assert.ok(hostMatches("*.example.com", "a.b.example.com"));
  assert.ok(!hostMatches("*.example.com", "evilexample.com"));
  assert.ok(!hostMatches("example.com", "example.com.evil.net"));
});

test("block-list matching is broad", () => {
  assert.ok(domainCovers("paypal.com", "login.paypal.com:8443"));
  assert.ok(domainCovers("*.bank", "my.some.bank"));
  assert.ok(!domainCovers("paypal.com", "notpaypal.com"));
  assert.equal(netlocOf("https://user:pw@WWW.PayPal.com.:443/x"), "paypal.com");
  assert.equal(netlocOf("blob:https://paypal.com/1234"), "paypal.com");
  assert.equal(netlocOf("data:text/html,x"), "");
  assert.equal(parseHostEntry("*.*.com"), null);
  assert.equal(parseHostEntry("a b.com"), null);
  assert.deepEqual(parseEntryList("Example.com/x\n# c\n*\n").invalid, ["*"]);
});

test("metadata and link-local addresses in any spelling", () => {
  for (const url of [
    "http://169.254.169.254/latest/", "http://2852039166/", "http://0xa9fea9fe/",
    "http://169.254.169.254./", "http://[::ffff:169.254.169.254]/", "http://[64:ff9b::a9fe:a9fe]/",
    "http://[fd00:ec2::254]/", "http://[fe80::1]/", "http://metadata.google.internal/",
    "http://metadata/", "http://100.100.100.200/",
  ]) {
    assert.ok(isMetadataHost(new URL(url).host), url);
  }
  for (const url of ["http://127.0.0.1/", "http://192.168.1.1/", "http://[::1]/", "https://example.com/"]) {
    assert.ok(!isMetadataHost(new URL(url).host), url);
  }
});

test("categories and default list", () => {
  assert.equal(categorizeHost("paypal.com", DEFAULT_BLOCKLIST), "always_ask");
  assert.equal(categorizeHost("vault.bitwarden.com", DEFAULT_BLOCKLIST), "user_blocked");
  assert.equal(categorizeHost("169.254.169.254", { blocked: [], alwaysAsk: [] }), "always_blocked");
  assert.equal(categorizeHost("example.com", DEFAULT_BLOCKLIST), "allowed");
  assert.equal(resolveBlocklist(null), DEFAULT_BLOCKLIST);
  assert.throws(() => resolveBlocklist({ blocked: "x" }));
  const all = [...DEFAULT_BLOCKLIST.blocked, ...DEFAULT_BLOCKLIST.alwaysAsk];
  assert.ok(all.every((e) => parseHostEntry(e)));
});

// ---- managed policy ----

test("managed pattern normalisation and matching", () => {
  assert.equal(normalizePattern("HTTPS://www.Example.com./"), "example.com/*");
  assert.equal(normalizePattern("example.com"), "example.com/*");
  assert.equal(normalizePattern("example.com/a"), "example.com/a");
  const hit = (p, u) => matchesManagedPatterns([p], u);
  assert.ok(hit("example.com", "https://www.example.com:8080/x?y=1"));
  assert.ok(!hit("example.com", "https://sub.example.com/"));
  assert.ok(hit("*.example.com", "https://sub.example.com/"));
  assert.ok(hit("example.com/admin*", "https://example.com/ADMIN/users"));
  assert.ok(!hit("example.com/admin", "https://example.com/admin/users"));
  assert.ok(!hit("example.com/a?b", "https://example.com/aXb"));
  assert.ok(globMatch("a*b*c", "aXXbYYc"));
  assert.ok(!globMatch("a*a*a*a*a*a*a*a*b", "a".repeat(5000)));
});

// ---- evaluation order ----

const base = {
  type: "page.pointer", netloc: "example.com", scheme: "https:", surface: "chat", permissionMode: "confirm_each",
};
const planFor = (...d) => ({ approved: true, domains: new Set(d) });
const record = (action, surface = "chat", netloc = "example.com") =>
  ({
    id: "r", action, surface, duration: "always", createdAt: 0,
    scope: { type: "netloc", netloc, ...(action === "allow" && { scheme: "https:", permission: "page.pointer" }) },
  });
const decide = (o) => evaluate({ ...base, ...o }).decision;

test("evaluation order", () => {
  assert.equal(decide({}), "prompt");
  assert.equal(decide({ deniedDomains: ["example.com"], permissionMode: "no_prompts" }), "deny");
  assert.equal(decide({ netloc: "a.example.com", deniedDomains: ["example.com"] }), "deny");
  assert.equal(decide({ plan: planFor("other.com"), permissionMode: "no_prompts", records: [record("allow")] }), "deny");
  assert.equal(decide({ plan: planFor("example.com") }), "allow");
  assert.equal(decide({ plan: planFor("*.com") }), "deny");
  assert.equal(decide({ plan: { approved: false, domains: new Set(["x.com"]) } }), "prompt");
  assert.equal(decide({ permissionMode: "no_prompts", records: [record("deny")] }), "allow");
  assert.equal(decide({ records: [record("allow"), record("deny", "bridge")] }), "deny");
  assert.equal(decide({ records: [record("allow")] }), "allow");
  assert.equal(decide({ records: [record("allow", "bridge")] }), "prompt");
  assert.equal(decide({ surface: "bridge", records: [record("allow")] }), "prompt");
  assert.equal(decide({ type: "page.script", records: [record("allow")] }), "prompt");
});

test("force-prompt on always-ask sites and shortcuts", () => {
  for (const extra of [{ category: "always_ask" }, { type: "agent.shortcut" }]) {
    const verdict = evaluate({
      ...base, ...extra, permissionMode: "no_prompts", plan: planFor("example.com"),
      records: [record("allow")],
    });
    assert.equal(verdict.decision, "prompt");
    assert.equal(verdict.allowAlways, false);
    assert.equal(decide({ ...extra, records: [record("deny")] }), "deny");
  }
});

test("the bridge cannot skip without the user's setting", () => {
  const bridge = { surface: "bridge", permissionMode: "no_prompts" };
  assert.equal(decide(bridge), "prompt");
  assert.equal(decide({ ...bridge, bridgeSkipPermissions: "true" }), "prompt");
  assert.equal(decide({ ...bridge, bridgeSkipPermissions: true }), "allow");
  assert.equal(decide({ ...bridge, bridgeSkipPermissions: true, category: "always_ask" }), "prompt");
  assert.equal(decide({ surface: "other", permissionMode: "no_prompts" }), "prompt");
});

test("domain transitions", () => {
  const t = { ...base, type: "site.cross", netloc: "b.com", fromHost: "a.com" };
  const grant = {
    ...record("allow"),
    scope: { type: "site.cross", fromDomain: "a.com", toDomain: "b.com", scheme: "https:" },
  };
  assert.equal(evaluate({ ...t, records: [grant] }).decision, "allow");
  assert.equal(evaluate({ ...t, fromHost: "c.com", records: [grant] }).decision, "prompt");
  assert.equal(evaluate({ ...t, type: "page.pointer", records: [grant] }).decision, "prompt");
  assert.equal(evaluate({ ...t, fromHost: "" }).allowAlways, false);
});

// ---- gate ----

test("gate: a bridge context claiming no_prompts still prompts", async () => {
  const { gate, prompts } = makeCtx({ surface: "bridge", permissionMode: "no_prompts" });
  await gate.require("page.pointer", { tabId: 1 });
  assert.equal(prompts.length, 1);
  store.settings = { bridgeSkipPermissions: true };
  await gate.require("page.pointer", { tabId: 1 });
  assert.equal(prompts.length, 1);
  tabs.set(1, { url: "https://paypal.com/" });
  await gate.require("page.pointer", { tabId: 1 });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].allowAlways, false);
});

test("gate: refusals, malformed answers and prompt errors deny", async () => {
  for (const promptUser of [
    async () => ({ allowed: false }), async () => ({ allowed: "yes" }), async () => undefined,
    async () => { throw new Error("boom"); },
  ]) {
    const { gate } = makeCtx({ promptUser });
    await assert.rejects(gate.require("page.pointer", { tabId: 1 }), code("permission.refused"));
  }
});

test("gate: abort while waiting", async () => {
  const controller = new AbortController();
  const { gate } = makeCtx({ signal: controller.signal, promptUser: () => new Promise(() => {}) });
  const pending = gate.require("page.pointer", { tabId: 1 });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, code("call.cancelled"));
});

test("gate: always is stored per surface and ignored when not offered", async () => {
  const { gate, ctx, prompts } = makeCtx();
  ctx.answer = { allowed: true, duration: "always" };
  await gate.require("page.pointer", { tabId: 1 });
  await gate.require("page.pointer", { tabId: 1 });
  assert.equal(prompts.length, 1);
  assert.equal((await listPermissions())[0].surface, "chat");
  assert.deepEqual((await listPermissions())[0].scope,
    { type: "netloc", netloc: "example.com", scheme: "https:", permission: "page.pointer" });
  store = {};
  tabs.set(1, { url: "https://paypal.com/" });
  await gate.require("page.pointer", { tabId: 1 });
  assert.deepEqual(await listPermissions(), []);
});

test("gate: verify detects site changes, downgrades and new blocks", async () => {
  const { gate } = makeCtx();
  const grant = await gate.require("page.keys", { tabId: 1 });
  await grant.verify();
  tabs.set(1, { url: "https://example.com/other" });
  await grant.verify();
  for (const url of ["https://evil.example/", "http://example.com/", "about:blank"]) {
    tabs.set(1, { url });
    await assert.rejects(grant.verify(), code("page.site_changed"));
  }
});

test("gate: blocked, restricted and unreadable cases fail closed", async () => {
  const { gate, prompts } = makeCtx({ permissionMode: "no_prompts" });
  await assert.rejects(gate.checkUrl("http://169.254.169.254/"), code("site.blocked"));
  await assert.rejects(gate.require("page.pointer", { url: "file:///etc/passwd" }), code("page.restricted"));
  await assert.rejects(gate.require("page.pointer", { url: "https://addons.mozilla.org/" }), code("page.restricted"));
  await assert.rejects(gate.require("page.pointer", { url: "about:blank" }), code("page.restricted"));
  await assert.rejects(gate.require("page.view", { url: "about:blank" }), code("page.restricted"));
  await assert.rejects(gate.require("page.pointer", { tabId: 99 }), code("tab.unavailable"));
  await assert.rejects(gate.require("made_up", { tabId: 1 }), code("permission.refused"));
  resetManagedCache();
  managed = () => Promise.reject(new Error("disk error"));
  await assert.rejects(gate.checkUrl("https://example.com/"), code("site.check_failed"));
  resetManagedCache();
  managed = async () => ({ blockedUrlPatterns: "oops" });
  await assert.rejects(gate.checkUrl("https://example.com/"), code("site.check_failed"));
  resetManagedCache();
  managed = async () => ({ blockedUrlPatterns: ["example.com"] });
  await assert.rejects(gate.checkUrl("https://example.com/"), code("site.blocked"));
  assert.equal(prompts.length, 0);
  assert.ok(isRestrictedUrl("about:addons"));
  assert.ok(isRestrictedUrl("view-source:https://example.com"));
  assert.ok(!isRestrictedUrl("https://example.com"));
});

test("gate: checkAfter blocks, redirects, and notices passing visits", async () => {
  const first = makeCtx().gate;
  await first.checkAfter(1);
  await first.checkAfter(42);
  recordNavigation(1, "https://lastpass.com/vault");
  await assert.rejects(first.checkAfter(1), code("site.blocked_after_action"));
  assert.match(tabs.get(1).url, /^moz-extension:\/\/uuid\/pages\/blocked\.html\?url=/);
});

test("gate: plan approval", async () => {
  const { gate, ctx, prompts } = makeCtx({ permissionMode: "plan_first" });
  await assert.rejects(gate.requestPlan({ domains: ["*.com"], approach: ["x"] }), code("args.invalid"));
  ctx.answer = { allowed: false };
  assert.deepEqual(await gate.requestPlan({ domains: ["example.com"], approach: ["x"] }), { approved: false });
  assert.equal(ctx.plan.approved, false);
  ctx.answer = { allowed: true };
  await gate.requestPlan({ domains: ["https://www.example.com/a", "lastpass.com", "paypal.com"], approach: ["x"] });
  assert.deepEqual([...ctx.plan.domains], ["example.com", "paypal.com"]);
  const count = prompts.length;
  await gate.require("page.pointer", { tabId: 1 });
  assert.equal(prompts.length, count);
  await gate.require("page.pointer", { url: "https://paypal.com/" });
  assert.equal(prompts.length, count + 1);
  await assert.rejects(gate.require("site.visit", { url: "https://other.net/" }), code("permission.refused"));
  // A plan with only blocked sites must not lift the restriction.
  assert.deepEqual(await gate.requestPlan({ domains: ["lastpass.com"], approach: ["x"] }), { approved: false });
});

// ---- popup prompts ----

const tick = () => new Promise((r) => setTimeout(r, 10));
const send = (message, sender) => messageListeners[0](message, sender);
const pageSender = (id, windowId) => ({
  id: "ext-id", url: `moz-extension://uuid/pages/permission.html?requestId=${id}`, tab: { windowId },
});

test("popup prompts are serialised, sender-checked and time out", async () => {
  const a = promptViaWindow({ id: "a", allowAlways: false });
  const b = promptViaWindow({ id: "b", allowAlways: false }, { timeoutMs: 30 });
  await tick();
  assert.equal(windowsMade.length, 1);
  const answer = { ns: "permission", type: "answer", requestId: "a", allowed: true, duration: "always" };
  for (const sender of [
    { ...pageSender("a", 1), id: "other" },
    { ...pageSender("a", 1), url: "https://evil.example/pages/permission.html?requestId=a" },
    { ...pageSender("a", 1), url: "moz-extension://uuid/sidebar/sidebar.html?requestId=a" },
    pageSender("a", 77),
  ]) {
    assert.deepEqual(await send(answer, sender), { ok: false });
  }
  assert.equal(send({ ns: "bridge" }, pageSender("a", 1)), undefined);
  await send(answer, pageSender("a", 1));
  assert.deepEqual(await a, { allowed: true, duration: "once" });
  assert.deepEqual(await b, { allowed: false });
  assert.equal(windowsMade.length, 2);
});

test("closing the popup denies", async () => {
  windowsMade = [];
  const p = promptViaWindow({ id: "c" });
  await tick();
  removedListeners.forEach((f) => f(1));
  assert.deepEqual(await p, { allowed: false });
});

// ---- prompt text ----

test("hidden and bidirectional characters are made visible", () => {
  assert.equal(neutralize("a\u202Eb\u200Bc\u0000"), "a[U+202E]b[U+200B]c[U+0000]");
  assert.equal(neutralize("x\u{E0041}"), "x[U+E0041]");
  assert.equal(neutralize("a\n\tb", { multiline: true }), "a\n\tb");
  assert.equal(neutralize("a\nb"), "a[U+000A]b");
  assert.match(neutralize("abcdef", { max: 3 }), /^abc .*3 more characters/);
});

test("concurrent grant writes are not lost", async () => {
  await Promise.all(["a.com", "b.com"].map((n) => addPermission({
    scope: { type: "netloc", netloc: n, scheme: "https:", permission: "page.pointer" }, action: "allow", surface: "chat",
  })));
  assert.equal((await listPermissions()).length, 2);
});

// ---- regressions: scoped grants, bridge plans, back-off, blank tabs ----

test("a standing read allow implies no other action and no other scheme", () => {
  const read = record("allow");
  read.scope.permission = "page.view";
  assert.equal(decide({ type: "page.view", records: [read] }), "allow");
  for (const type of ["page.pointer", "page.keys", "page.attach", "site.visit", "page.script",
    "debug.console", "disk.save"]) {
    assert.equal(decide({ type, records: [read] }), "prompt", type);
  }
  assert.equal(decide({ type: "page.view", scheme: "http:", records: [read] }), "prompt");
  // A refusal stays broad.
  assert.equal(decide({ type: "page.keys", scheme: "http:", records: [record("deny")] }), "deny");
});

test("unscoped allows from earlier versions are dropped", async () => {
  store.permissions = [
    { id: "a", action: "allow", surface: "bridge", duration: "always", scope: { type: "netloc", netloc: "a.com" } },
    { id: "d", action: "deny", surface: "bridge", duration: "always", scope: { type: "netloc", netloc: "b.com" } },
  ];
  assert.deepEqual((await listPermissions()).map((r) => r.id), ["d"]);
});

test("a bridge plan never covers scripts; downloads always ask", () => {
  const plan = planFor("example.com");
  assert.equal(decide({ surface: "bridge", plan }), "allow");
  assert.equal(decide({ surface: "bridge", plan, type: "page.script" }), "prompt");
  assert.equal(decide({ surface: "chat", plan, type: "page.script" }), "allow");
  const download = evaluate({ ...base, type: "disk.save", permissionMode: "no_prompts", plan });
  assert.equal(download.decision, "prompt");
  assert.equal(download.allowAlways, false);
});

test("repeated bridge refusals stop further prompts until the user acts", async () => {
  resetDenialBackoff();
  const { gate, ctx, prompts } = makeCtx({ surface: "bridge" });
  ctx.answer = { allowed: false };
  for (let i = 0; i < 6; i++) {
    await assert.rejects(gate.require("page.pointer", { tabId: 1 }), code("permission.refused"));
  }
  assert.equal(prompts.length, 3);
  // The sidebar's own agent is not affected.
  const chat = makeCtx();
  await chat.gate.require("page.pointer", { tabId: 1 });
  assert.equal(chat.prompts.length, 1);
  resetDenialBackoff();
  ctx.answer = { allowed: true };
  await gate.require("page.pointer", { tabId: 1 });
  assert.equal(prompts.length, 4);
});

test("cancelling a shown prompt counts towards the back-off", async () => {
  resetDenialBackoff();
  let shown = 0;
  for (let i = 0; i < 6; i++) {
    const controller = new AbortController();
    const { gate } = makeCtx({
      surface: "bridge", signal: controller.signal,
      promptUser: () => {
        shown++;
        setTimeout(() => controller.abort(), 1);
        return new Promise(() => {});
      },
    });
    await assert.rejects(gate.require("page.pointer", { tabId: 1 }));
  }
  assert.equal(shown, 3);
  resetDenialBackoff();
});

test("a chat run started by a remote client is judged by bridge rules", async () => {
  resetDenialBackoff();
  const { gate, prompts } = makeCtx({ permissionMode: "no_prompts", permissionSurface: "bridge" });
  await gate.require("page.pointer", { tabId: 1 });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].surface, "bridge");
});

function blankPage(info, frames = 1) {
  globalThis.browser.tabs.sendMessage = async () => ({ ok: true, result: { docId: "d1", ...info } });
  globalThis.browser.webNavigation = { getAllFrames: async () => Array.from({ length: frames }, (_, frameId) => ({ frameId })) };
}

test("only a truly empty blank tab is free to read", async (t) => {
  t.after(() => {
    delete globalThis.browser.tabs.sendMessage;
    delete globalThis.browser.webNavigation;
  });
  tabs.set(1, { url: "about:blank" });
  const read = (gate) => gate.require("page.view", { tabId: 1 });

  blankPage({ origin: "null", empty: true });
  const empty = makeCtx();
  await (await read(empty.gate)).verify();
  assert.equal(empty.prompts.length, 0);

  // Filled with something but without an origin, or holding frames: refused.
  blankPage({ origin: "null", empty: false });
  await assert.rejects(read(makeCtx().gate), code("page.restricted"));
  blankPage({ origin: "null", empty: true }, 2);
  await assert.rejects(read(makeCtx().gate), code("page.restricted"));

  // Opened and filled by a site: judged as that site.
  blankPage({ origin: "https://paypal.com", empty: false });
  const opened = makeCtx({ permissionMode: "no_prompts" });
  await read(opened.gate);
  assert.equal(opened.prompts.length, 1);
  assert.equal(opened.prompts[0].host, "paypal.com");
  blankPage({ origin: "https://lastpass.com", empty: false });
  await assert.rejects(read(makeCtx().gate), code("site.blocked"));
  globalThis.browser.tabs.sendMessage = async () => { throw new Error("no access"); };
  await assert.rejects(read(makeCtx().gate), code("page.restricted"));
});
