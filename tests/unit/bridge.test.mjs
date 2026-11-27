// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

import { backoffDelay, createBridgeClient, handshakeProof } from "../../extension/bridge/client.js";

const TOKEN = "unit-test-extension-token-0123456789abcdef";
const SERVER_NONCE = "ab".repeat(32);
const hmac = (...parts) => createHmac("sha256", TOKEN).update(parts.join("|")).digest("hex");
const challengeFor = (hello, nonce = SERVER_NONCE) =>
  ({ type: "challenge", nonce, proof: hmac("rcff-bridge", hello.nonce, nonce) });

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function harness(overrides = {}, { executeTool, store = {} } = {}) {
  const sockets = [];
  const timers = new Map();
  const log = { contexts: [], calls: [], ended: [], broadcasts: [], alarms: [], revoked: [], remoteStops: 0, resets: 0 };
  let nextTimer = 1;
  let time = 0;
  let settingsListener = null;
  let alarmListener = null;
  const settings = {
    bridgeEnabled: true, bridgeUrl: "ws://127.0.0.1:8765/ws", bridgeToken: TOKEN, browserName: "", ...overrides,
  };

  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    async open() { this.readyState = 1; this.onopen(); await settle(); }
    async receive(message) {
      this.onmessage?.({ data: JSON.stringify(message) });
      await settle();
      // WebCrypto finishes outside the event loop's immediate queue.
      if (message.type === "challenge") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        await settle();
      }
    }
    async drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); await settle(); }
    results() { return this.sent.filter((m) => m.type === "tool_result"); }
  }

  const schedule = (fn, ms, repeat) => {
    const id = nextTimer++;
    timers.set(id, { fn, ms, due: time + ms, repeat });
    return id;
  };

  const client = createBridgeClient({
    WebSocket: FakeSocket,
    browser: {
      runtime: {
        id: "ext@id",
        getURL: () => "moz-extension://uuid/",
        getBrowserInfo: async () => ({ name: "Firefox", version: "142.0" }),
        getManifest: () => ({ version: "1.2.3" }),
        sendMessage: async (message) => { log.broadcasts.push(message.status.state); },
      },
      storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (v) => Object.assign(store, v) } },
      alarms: {
        create: (name) => log.alarms.push(name),
        onAlarm: { addListener: (fn) => { alarmListener = fn; } },
      },
    },
    getSettings: async () => ({ ...settings }),
    onSettingsChanged: (fn) => { settingsListener = fn; },
    isSecureEndpoint: (url) => url.startsWith("wss:") || url.startsWith("ws://127.0.0.1"),
    listToolSchemas: async () => [{ name: "navigate" }, { name: "tabs_context" }],
    createContext: async (options) => { log.contexts.push(options); return options; },
    executeTool: executeTool ?? (async (name, args, ctx) => {
      log.calls.push({ name, args, sessionId: ctx.sessionId });
      return { content: [{ type: "text", text: "done" }], isError: false };
    }),
    disposeSession: (id) => log.ended.push(["dispose", id]),
    releaseSession: async (id) => log.ended.push(["release", id]),
    revokeSessions: (prefix) => log.revoked.push(prefix),
    stopRemoteRuns: () => { log.remoteStops++; },
    userReconnected: () => { log.resets++; },
    setTimeout: (fn, ms) => schedule(fn, ms, false),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => schedule(fn, ms, true),
    clearInterval: (id) => timers.delete(id),
    now: () => time,
    random: () => 0.5,
  });

  async function advance(ms) {
    const end = time + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!due) break;
      const [id, timer] = due;
      time = timer.due;
      if (timer.repeat) timer.due += timer.ms;
      else timers.delete(id);
      timer.fn();
      await settle();
    }
    time = end;
  }

  async function connected() {
    const socket = sockets.at(-1);
    await socket.open();
    await socket.receive(challengeFor(socket.sent[0]));
    await socket.receive({ type: "welcome", protocol: 2, serverVersion: "0" });
    return socket;
  }

  return {
    client, sockets, log, advance, connected, settings,
    async changeSettings(patch) { Object.assign(settings, patch); settingsListener(); await settle(); },
    async alarm() { alarmListener({ name: "bridge-watchdog" }); await settle(); },
    state: () => client.getStatus().state,
  };
}

const call = (id, tool = "tabs_context", session = "default", args = {}) =>
  ({ type: "tool_call", id, tool, args, session: { id: session, name: session } });

test("backoff grows by 1.5 from 2 s, jittered and capped", () => {
  assert.equal(backoffDelay(0, () => 0.5), 2000);
  assert.equal(backoffDelay(1, () => 0.5), 3000);
  assert.equal(backoffDelay(0, () => 0), 1600);
  assert.equal(backoffDelay(0, () => 1), 2400);
  assert.equal(backoffDelay(50, () => 1), 60000);
});

test("handshake, tool call and bridge-only context options", async () => {
  const h = harness();
  await h.client.init();
  await settle();
  const socket = await h.connected();
  assert.equal(socket.sent[0].type, "hello");
  assert.equal(socket.sent[0].protocol, 2);
  assert.match(socket.sent[0].nonce, /^[0-9a-f]{64}$/);
  assert.deepEqual(socket.sent[1], {
    type: "auth", proof: hmac("rcff-extension", SERVER_NONCE, socket.sent[0].nonce),
  });
  assert.ok(!JSON.stringify(socket.sent).includes(TOKEN), "the token was sent");
  assert.equal(socket.sent[0].browser.extensionVersion, "1.2.3");
  assert.equal(h.state(), "connected");
  await socket.receive({ ...call("a", "tabs_context", "work"), permissionMode: "no_prompts" });
  assert.deepEqual(socket.results(), [
    { type: "tool_result", id: "a", content: [{ type: "text", text: "done" }], isError: false },
  ]);
  assert.deepEqual(Object.keys(h.log.contexts[0]).sort(),
    ["sessionId", "sessionName", "signal", "surface", "toolUseId"]);
  assert.equal(h.log.contexts[0].sessionId, "bridge-work");
  assert.equal(h.log.contexts[0].surface, "bridge");
  await socket.receive(call("b", "javascript_tool"));
  assert.equal(socket.results()[1].errorCode, "tool.unavailable");
  await socket.receive(call("c", "navigate", "../etc"));
  assert.equal(socket.results()[2].errorCode, "bridge.bad_call");
  assert.equal(h.log.calls.length, 1);
});

test("calls of one session are serialised, other sessions are not; cancel and stop", async () => {
  const started = [];
  const releases = new Map();
  const h = harness({}, {
    executeTool: (name, args, ctx) => new Promise((resolve) => {
      started.push(ctx.toolUseId);
      releases.set(ctx.toolUseId, () => resolve({ content: [], isError: false }));
    }),
  });
  await h.client.init();
  await settle();
  const socket = await h.connected();
  await socket.receive(call("a1", "navigate", "a"));
  await socket.receive(call("a2", "navigate", "a"));
  await socket.receive(call("b1", "navigate", "b"));
  assert.deepEqual(started, ["a1", "b1"]);
  await socket.receive({ type: "cancel", id: "a1" }); // the tool ignores the signal
  assert.deepEqual(started, ["a1", "b1", "a2"]);
  assert.equal(h.log.contexts[0].signal.aborted, true);
  assert.equal(socket.results().length, 0);

  h.client.stopSession("bridge-a");
  await settle();
  // Stop on one session halts all of them, whatever id the client picks next.
  assert.deepEqual(socket.results().map((r) => [r.id, r.errorCode]).sort(),
    [["a2", "session.stopped"], ["b1", "session.stopped"]]);
  assert.ok(h.log.contexts.every((c) => c.signal.aborted));
  assert.ok(h.log.revoked.includes("bridge-"));
  assert.equal(h.log.remoteStops, 1);
  assert.equal(h.state(), "stopped");
  for (const [id, session] of [["a3", "a"], ["n1", "never-seen"], ["n2", "default"]]) {
    await socket.receive(call(id, "navigate", session));
    assert.equal(socket.results().at(-1).errorCode, "session.stopped", id);
  }
  releases.get("b1")();
  await settle();
  assert.deepEqual(started, ["a1", "b1", "a2"]);

  // Neither an automatic reconnect nor editing the settings lifts the stop.
  await socket.drop();
  await h.advance(2000);
  const second = await h.connected();
  await second.receive(call("a4", "navigate", "a"));
  assert.equal(second.results()[0].errorCode, "session.stopped");
  await h.changeSettings({ bridgeToken: `${TOKEN}-changed`, bridgeEnabled: false });
  await h.changeSettings({ bridgeToken: TOKEN, bridgeEnabled: true });
  const third = await h.connected();
  await third.receive(call("a5", "navigate", "a"));
  assert.equal(third.results()[0].errorCode, "session.stopped");
  await h.client.reconnect();
  await settle();
  assert.equal(h.log.resets, 1);
  const fourth = await h.connected();
  assert.equal(h.state(), "connected");
  await fourth.receive(call("a6", "navigate", "a"));
  assert.equal(started.at(-1), "a6");
});

test("a stop survives a restart of the extension", async () => {
  const store = {};
  const first = harness({}, { store });
  await first.client.init();
  await settle();
  await first.connected();
  await first.client.stopSession("bridge-x");
  const again = harness({}, { store });
  await again.client.init();
  await settle();
  const socket = await again.connected();
  await socket.receive(call("a", "navigate", "fresh"));
  assert.equal(socket.results()[0].errorCode, "session.stopped");
  assert.equal(again.log.calls.length, 0);
});

test("disconnecting or losing the connection withdraws approvals", async () => {
  const h = harness();
  await h.client.init();
  await settle();
  const socket = await h.connected();
  assert.equal(h.log.revoked.length, 0);
  await socket.drop();
  assert.deepEqual(h.log.revoked, ["bridge-"]);
  await h.advance(2000);
  await h.connected();
  await h.client.disconnect();
  await settle();
  assert.ok(h.log.revoked.length >= 2);
  assert.equal(h.log.remoteStops, 1);
});

test("a peer without the token gets no proof and runs no tool", async () => {
  for (const attack of [
    // Straight to welcome, as protocol 1 allowed.
    async (s) => { await s.receive({ type: "welcome", protocol: 2 }); },
    async (s) => { await s.receive(call("evil")); },
    // A wrong proof, then the rest of the handshake and a call.
    async (s) => { await s.receive({ type: "challenge", nonce: SERVER_NONCE, proof: "0".repeat(64) }); },
    // The client's own nonce reflected back.
    async (s) => { await s.receive(challengeFor(s.sent[0], s.sent[0].nonce)); },
    // A valid challenge followed by a tool call before welcome.
    async (s) => { await s.receive(challengeFor(s.sent[0])); await s.receive(call("evil")); },
  ]) {
    const h = harness();
    await h.client.init();
    await settle();
    const socket = h.sockets.at(-1);
    await socket.open();
    await attack(socket);
    await socket.receive({ type: "welcome", protocol: 2 });
    await socket.receive(call("evil2"));
    assert.equal(socket.readyState, 3);
    assert.equal(h.log.calls.length, 0);
    assert.equal(h.log.contexts.length, 0);
    assert.ok(!JSON.stringify(socket.sent).includes(TOKEN));
    if (!socket.sent.some((m) => m.type === "auth")) assert.notEqual(h.state(), "connected");
  }
  // A failed proof is not retried by itself.
  const h = harness();
  await h.client.init();
  await settle();
  const socket = h.sockets.at(-1);
  await socket.open();
  await socket.receive({ type: "challenge", nonce: SERVER_NONCE, proof: "f".repeat(64) });
  await h.advance(600_000);
  await h.alarm();
  assert.equal(h.sockets.length, 1);
  assert.equal(socket.sent.length, 1, "no proof for an unverified peer");
});

test("the handshake proof matches HMAC-SHA256, and short tokens are refused", async () => {
  assert.equal(await handshakeProof(TOKEN, "rcff-bridge", "c", "s"), hmac("rcff-bridge", "c", "s"));
  const h = harness({ bridgeToken: "short-token" });
  await h.client.init();
  await settle();
  assert.equal(h.sockets.length, 0);
  assert.equal(h.state(), "error");
});

test("session_end cancels, disposes and releases before later calls run", async () => {
  const h = harness({}, {
    executeTool: (name, args, ctx) => (ctx.toolUseId === "x"
      ? new Promise(() => {})
      : Promise.resolve({ content: [{ type: "text", text: String(h.log.ended.length) }], isError: false })),
  });
  await h.client.init();
  await settle();
  const socket = await h.connected();
  await socket.receive(call("x", "navigate", "s"));
  socket.onmessage({ data: JSON.stringify({ type: "session_end", sessionId: "s" }) });
  socket.onmessage({ data: JSON.stringify(call("y", "navigate", "s")) });
  await settle();
  assert.deepEqual(h.log.ended, [["dispose", "bridge-s"], ["release", "bridge-s"]]);
  assert.equal(socket.results().find((r) => r.id === "x").errorCode, "session.ended");
  assert.equal(socket.results().find((r) => r.id === "y").content[0].text, "2");
});

test("socket loss aborts calls and reconnects with backoff", async () => {
  const h = harness({}, { executeTool: () => new Promise(() => {}) });
  await h.client.init();
  await settle();
  const socket = await h.connected();
  await socket.receive(call("a"));
  await socket.drop();
  assert.equal(h.log.contexts[0].signal.aborted, true);
  assert.equal(h.state(), "error");
  await h.advance(1999);
  assert.equal(h.sockets.length, 1);
  await h.advance(1);
  assert.equal(h.sockets.length, 2);
  await h.sockets[1].drop(4002);
  await h.advance(3000);
  assert.equal(h.sockets.length, 3);
});

test("4003 and 4001 stop automatic reconnection", async () => {
  for (const [code, state] of [[4003, "replaced"], [4001, "error"]]) {
    const h = harness();
    await h.client.init();
    await settle();
    const socket = await h.connected();
    await socket.drop(code);
    await h.advance(600_000);
    await h.alarm();
    h.client.networkBack();
    await h.changeSettings({ model: "unrelated" });
    await settle();
    assert.equal(h.sockets.length, 1);
    assert.equal(h.state(), state);
    await h.client.reconnect();
    await settle();
    assert.equal(h.sockets.length, 2);
  }
});

test("heartbeat pings and drops a silent connection after 60 s", async () => {
  const h = harness();
  await h.client.init();
  await settle();
  const socket = await h.connected();
  await h.advance(20_000);
  assert.equal(socket.sent.at(-1).type, "ping");
  await socket.receive({ type: "pong" });
  await h.advance(40_000);
  assert.equal(h.state(), "connected");
  await h.advance(20_000);
  assert.equal(socket.readyState, 3);
  await h.advance(5_000);
  assert.equal(h.sockets.length, 2);
});

test("connect timeout, disabled, insecure URL and disconnect", async () => {
  const off = harness({ bridgeEnabled: false });
  await off.client.init();
  await settle();
  assert.equal(off.state(), "disabled");
  assert.equal(off.sockets.length, 0);

  const insecure = harness({ bridgeUrl: "ws://bridge.example/ws" });
  await insecure.client.init();
  await settle();
  assert.equal(insecure.state(), "error");
  assert.equal(insecure.sockets.length, 0);
  await insecure.changeSettings({ bridgeUrl: "wss://bridge.example/ws" });
  assert.equal(insecure.sockets.length, 1);
  await insecure.advance(30_000);
  assert.equal(insecure.sockets[0].readyState, 3);

  const h = harness();
  await h.client.init();
  await settle();
  await h.connected();
  await h.client.disconnect();
  await settle();
  await h.advance(600_000);
  await h.alarm();
  assert.equal(h.state(), "stopped");
  assert.equal(h.sockets.length, 1);
});

test("runtime messages are accepted from extension pages only", async () => {
  const h = harness();
  await h.client.init();
  await settle();
  const message = { ns: "bridge", type: "status" };
  assert.equal(h.client.onMessage(message, { id: "ext@id", url: "https://evil.example/" }), undefined);
  assert.equal(h.client.onMessage(message, { id: "other", url: "moz-extension://uuid/x.html" }), undefined);
  assert.equal(h.client.onMessage({ ns: "page" }, {}), undefined);
  const reply = await h.client.onMessage(message, { id: "ext@id", url: "moz-extension://uuid/options.html" });
  assert.equal(reply.state, "connecting");
});
