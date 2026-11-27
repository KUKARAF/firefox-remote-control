// SPDX-License-Identifier: AGPL-3.0-or-later
// Background side of the remote-control bridge: WebSocket protocol v2 (docs/ARCHITECTURE.md).
// The bridge is only a source of tool calls. Nothing it sends can change settings,
// the permission mode, or answer a permission prompt.

const PROTOCOL = 2;
// The bridge's proof can be tested offline against guesses, so the token must be long.
export const MIN_TOKEN_LENGTH = 32;
const NONCE = /^[0-9a-f]{64}$/;
const STOPPED_KEY = "bridgeStopped";
const STOPPED_TEXT = "You stopped the agent. Remote control stays blocked until you press Connect.";
const PING_INTERVAL_MS = 20_000;
const SILENCE_LIMIT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 30_000;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_FACTOR = 1.5;
const BACKOFF_CAP_MS = 60_000;
const BACKOFF_JITTER = 0.2;
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_RUNNING_CALLS = 32;
const WATCHDOG_ALARM = "bridge-watchdog";
const SESSION_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const PREFIX = "bridge-";

const CLOSE_BAD_TOKEN = 4001;
const CLOSE_BAD_HELLO = 4002;
const CLOSE_REPLACED = 4003;

export function backoffDelay(attempt, random = Math.random) {
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * BACKOFF_FACTOR ** attempt);
  const jitter = 1 + BACKOFF_JITTER * (2 * random() - 1);
  return Math.min(BACKOFF_CAP_MS, Math.round(base * jitter));
}

const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function newNonce() {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

/** hex HMAC-SHA256 with the token as key over the parts joined by "|". */
export async function handshakeProof(token, ...parts) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(parts.join("|")));
  return toHex(new Uint8Array(signature));
}

function sameProof(given, expected) {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

function errorFrame(id, text, errorCode) {
  return { type: "tool_result", id, content: [{ type: "text", text }], isError: true, errorCode };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * deps: { browser, WebSocket, getSettings, onSettingsChanged, isSecureEndpoint,
 *         createContext, executeTool, listToolSchemas, disposeSession, releaseSession,
 *         revokeSessions, stopRemoteRuns, userReconnected,
 *         setTimeout, clearTimeout, setInterval, clearInterval, now, random }
 */
export function createBridgeClient(deps) {
  const { browser } = deps;
  let status = { state: "disabled" };
  let config = null; // settings the current connection policy is based on
  let halted = null; // "stopped" | "replaced" | "auth": no automatic reconnect
  let connection = null; // {ws, welcomed, lastReceived, pingTimer, connectTimer}
  let retryTimer = null;
  let attempt = 0;
  let applying = Promise.resolve();
  let instanceId = null;
  const running = new Map(); // call id -> {sessionId, controller, connection}
  const queues = new Map(); // sessionId -> promise of the last queued call
  // Set by a user Stop on any session. Only the user's reconnect lifts it.
  let surfaceStopped = false;

  function setStatus(state, error) {
    if (surfaceStopped && state !== "disabled") {
      state = "stopped";
      error = STOPPED_TEXT;
    }
    const next = error ? { state, error } : { state };
    if (next.state === status.state && next.error === status.error) return;
    status = next;
    Promise.resolve(browser.runtime.sendMessage({ ns: "bridge", type: "statusChanged", status: { ...status } }))
      .catch(() => {}); // no extension page is listening
  }

  const wanted = () => Boolean(config?.enabled) && !halted;

  // ---- connection ----------------------------------------------------------

  function configProblem() {
    let url;
    try {
      url = new URL(config.url);
    } catch {
      return "The bridge URL is not valid.";
    }
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return "The bridge URL must start with ws: or wss:.";
    if (!deps.isSecureEndpoint(config.url)) return "Use wss: for a bridge that is not on this computer.";
    if (!config.token) return "The bridge token is not set.";
    if (config.token.length < MIN_TOKEN_LENGTH) {
      return `The bridge token must have at least ${MIN_TOKEN_LENGTH} characters. Use one the bridge generated.`;
    }
    return null;
  }

  async function getInstanceId() {
    if (instanceId) return instanceId;
    const key = "bridgeInstanceId";
    const stored = (await browser.storage.local.get(key))[key];
    instanceId = stored || crypto.randomUUID();
    if (!stored) await browser.storage.local.set({ [key]: instanceId });
    return instanceId;
  }

  /** The token itself is never sent; both sides prove they hold it. */
  async function helloFrame(nonce) {
    const info = await browser.runtime.getBrowserInfo();
    return {
      type: "hello",
      protocol: PROTOCOL,
      nonce,
      browser: {
        instanceId: await getInstanceId(),
        name: config.browserName || info.name,
        version: info.version,
        extensionVersion: browser.runtime.getManifest().version,
      },
    };
  }

  function connect() {
    clearRetry();
    if (!wanted() || connection) return;
    const problem = configProblem();
    if (problem) {
      setStatus("error", problem);
      return;
    }
    setStatus("connecting");
    let ws;
    try {
      ws = new deps.WebSocket(config.url);
    } catch {
      setStatus("error", "Could not open the bridge connection.");
      scheduleReconnect();
      return;
    }
    const current = {
      ws, welcomed: false, lastReceived: deps.now(), pingTimer: null, connectTimer: null,
      stage: "hello", nonce: newNonce(),
    };
    connection = current;
    const token = config.token;
    current.connectTimer = deps.setTimeout(() => lose(current, 0, "The bridge did not answer in time."),
      CONNECT_TIMEOUT_MS);
    ws.onopen = async () => {
      try {
        const hello = await helloFrame(current.nonce);
        if (connection === current) {
          current.stage = "challenge";
          send(current, hello);
        }
      } catch {
        lose(current, 0, "Could not start the bridge handshake.");
      }
    };
    ws.onmessage = (event) => {
      if (connection === current) onFrame(current, event.data, token);
    };
    ws.onclose = (event) => lose(current, event.code, null);
    ws.onerror = () => {}; // a close event always follows
  }

  function send(target, message) {
    if (connection !== target || target.ws.readyState !== 1) return false;
    try {
      target.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /** Forget a socket, abort its calls and close it. Returns false if it was already gone. */
  function teardown(target) {
    if (!target || connection !== target) return false;
    connection = null;
    deps.clearTimeout(target.connectTimer);
    deps.clearInterval(target.pingTimer);
    target.ws.onopen = target.ws.onmessage = target.ws.onclose = null;
    try {
      target.ws.close(1000);
    } catch {
      // already closing
    }
    // Results can no longer be delivered, so stop acting on the browser.
    for (const call of running.values()) {
      if (call.connection === target) call.controller.abort("closed");
    }
    // Approvals and recordings belong to the connection they were made on.
    if (target.welcomed) revoke();
    return true;
  }

  function revoke() {
    Promise.resolve()
      .then(() => deps.revokeSessions(PREFIX))
      .catch((error) => console.warn("bridge: could not withdraw approvals", error));
  }

  function lose(target, code, reason) {
    if (!teardown(target)) return;
    if (code === CLOSE_REPLACED) {
      halted = "replaced";
      setStatus("replaced", "Another browser connected to the bridge. Reconnect to take over again.");
      return;
    }
    if (code === CLOSE_BAD_TOKEN) {
      halted = "auth";
      setStatus("error", "The bridge rejected the token. Check it in the options, then reconnect.");
      return;
    }
    setStatus("error", reason || (code === CLOSE_BAD_HELLO
      ? "The bridge rejected the handshake. The extension and bridge versions may not match."
      : "Not connected to the bridge. Retrying."));
    scheduleReconnect();
  }

  function clearRetry() {
    if (retryTimer !== null) deps.clearTimeout(retryTimer);
    retryTimer = null;
  }

  function scheduleReconnect() {
    clearRetry();
    if (!wanted()) return;
    retryTimer = deps.setTimeout(() => {
      retryTimer = null;
      connect();
    }, backoffDelay(attempt++, deps.random));
  }

  function checkSilence(target) {
    if (deps.now() - target.lastReceived < SILENCE_LIMIT_MS) return false;
    lose(target, 0, "The bridge stopped responding. Retrying.");
    return true;
  }

  /** A peer that cannot prove it holds the token gets nothing more until the user acts. */
  function refusePeer(target) {
    if (!teardown(target)) return;
    halted = "auth";
    setStatus("error",
      "The program at the bridge address could not prove it knows the token. Check the address and the token, then reconnect.");
  }

  async function answerChallenge(current, message, token) {
    current.stage = "proving";
    const serverNonce = message.nonce;
    if (typeof serverNonce !== "string" || !NONCE.test(serverNonce) || serverNonce === current.nonce) {
      lose(current, CLOSE_BAD_HELLO, null);
      return;
    }
    try {
      const expected = await handshakeProof(token, "rcff-bridge", current.nonce, serverNonce);
      if (connection !== current) return;
      if (!sameProof(message.proof, expected)) {
        refusePeer(current);
        return;
      }
      const proof = await handshakeProof(token, "rcff-extension", serverNonce, current.nonce);
      if (connection !== current) return;
      current.stage = "welcome";
      send(current, { type: "auth", proof });
    } catch {
      lose(current, 0, "Could not complete the bridge handshake.");
    }
  }

  function onFrame(current, data, token) {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!isPlainObject(message)) return;
    current.lastReceived = deps.now();
    if (!current.welcomed) {
      // Strictly challenge, then welcome. Anything else, tool calls included, ends it.
      if (current.stage === "challenge" && message.type === "challenge") {
        answerChallenge(current, message, token);
        return;
      }
      if (current.stage !== "welcome" || message.type !== "welcome" || message.protocol !== PROTOCOL) {
        lose(current, CLOSE_BAD_HELLO, null);
        return;
      }
      current.welcomed = true;
      attempt = 0;
      deps.clearTimeout(current.connectTimer);
      current.pingTimer = deps.setInterval(() => {
        if (!checkSilence(current)) send(current, { type: "ping" });
      }, PING_INTERVAL_MS);
      setStatus("connected");
      return;
    }
    switch (message.type) {
      case "ping":
        send(current, { type: "pong" });
        break;
      case "tool_call":
        onToolCall(current, message);
        break;
      case "cancel":
        running.get(message.id)?.controller.abort("cancelled");
        break;
      case "session_end":
        onSessionEnd(message.sessionId);
        break;
    }
  }

  // ---- tool calls ----------------------------------------------------------

  function onToolCall(current, message) {
    const { id, tool, session } = message;
    if (typeof id !== "string" || !id || running.has(id)) return;
    const args = message.args ?? {};
    const rawSession = session?.id ?? "default";
    if (typeof tool !== "string" || !isPlainObject(args) || typeof rawSession !== "string"
        || !SESSION_ID.test(rawSession)) {
      send(current, errorFrame(id, "Malformed tool call.", "bridge.bad_call"));
      return;
    }
    const sessionId = PREFIX + rawSession;
    if (surfaceStopped) {
      send(current, stoppedFrame(id));
      return;
    }
    if (running.size >= MAX_RUNNING_CALLS) {
      send(current, errorFrame(id, "The browser is busy with too many calls.", "bridge.busy"));
      return;
    }
    const controller = new AbortController();
    running.set(id, { sessionId, controller, connection: current });

    const label = typeof session?.name === "string" && session.name ? session.name.slice(0, 64) : rawSession;
    const sessionName = label === "default" ? "Remote control" : `Remote: ${label}`;
    const call = { id, tool, args, sessionId, sessionName, signal: controller.signal };

    enqueue(sessionId, () => runCall(current, call).finally(() => running.delete(id)));
  }

  /** One task at a time per session, in arrival order: calls of a session share its tabs. */
  function enqueue(sessionId, task) {
    const previous = queues.get(sessionId) ?? Promise.resolve();
    const next = previous
      .then(task)
      .catch((error) => console.warn("bridge: session task failed", error))
      .finally(() => {
        if (queues.get(sessionId) === next) queues.delete(sessionId);
      });
    queues.set(sessionId, next);
  }

  function stoppedFrame(id) {
    return errorFrame(id, "The user stopped remote control of this browser. All sessions stay blocked until "
      + "the user reconnects the bridge in Firefox. Do not retry.", "session.stopped");
  }

  async function perform({ id, tool, args, sessionId, sessionName, signal }) {
    const enabled = await deps.listToolSchemas("bridge");
    if (!enabled.some((entry) => entry.name === tool)) {
      return errorFrame(id, "That tool is unknown or disabled in the extension settings.", "tool.unavailable");
    }
    // No permissionMode, plan or promptUser: the bridge surface cannot influence permissions.
    const context = await deps.createContext({ surface: "bridge", sessionId, sessionName, toolUseId: id, signal });
    if (signal.aborted) return null;
    const result = await deps.executeTool(tool, args, context);
    const frame = { type: "tool_result", id, content: result.content, isError: Boolean(result.isError) };
    if (result.errorCode) frame.errorCode = result.errorCode;
    return frame;
  }

  async function runCall(current, call) {
    const { id, signal } = call;
    let frame = null;
    if (!signal.aborted) {
      let onAbort;
      // Settle on abort even if a tool ignores the signal, so the queue and the caller move on.
      const aborted = new Promise((resolve) => {
        onAbort = () => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        frame = await Promise.race([perform(call), aborted]);
      } catch (error) {
        frame = errorFrame(id, `The extension could not run the tool: ${String(error?.message ?? error)}`,
          "bridge.extension_failed");
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }
    if (signal.aborted) {
      // "cancelled" and "closed": the bridge no longer waits for an answer.
      if (signal.reason === "stopped") send(current, stoppedFrame(id));
      else if (signal.reason === "ended") {
        send(current, errorFrame(id, "The bridge session ended.", "session.ended"));
      }
      return;
    }
    if (frame === null) return;
    const text = JSON.stringify(frame);
    // UTF-8 needs at most three bytes per UTF-16 unit; only measure when it could matter.
    if (text.length * 3 > MAX_FRAME_BYTES && new TextEncoder().encode(text).length > MAX_FRAME_BYTES) {
      frame = errorFrame(id, "The tool result is too large to send through the bridge.", "bridge.result_too_large");
    }
    send(current, frame);
  }

  function abortSession(sessionId, reason) {
    for (const call of running.values()) {
      if (call.sessionId === sessionId) call.controller.abort(reason);
    }
  }

  function onSessionEnd(rawSession) {
    if (typeof rawSession !== "string" || !SESSION_ID.test(rawSession)) return;
    const sessionId = PREFIX + rawSession;
    abortSession(sessionId, "ended");
    // Queued so that a later call for the same id starts only after the old session is gone.
    enqueue(sessionId, async () => {
      // Dispose first: it marks the tab group as done, which needs the group to still exist.
      await deps.disposeSession(sessionId);
      await deps.releaseSession(sessionId);
    });
  }

  async function persistStop() {
    try {
      await browser.storage.local.set({ [STOPPED_KEY]: surfaceStopped });
    } catch (error) {
      console.warn("bridge: could not store the stop state", error);
    }
  }

  function abortEverything(reason) {
    for (const call of running.values()) call.controller.abort(reason);
    revoke();
    Promise.resolve()
      .then(() => deps.stopRemoteRuns())
      .catch((error) => console.warn("bridge: could not stop remote runs", error));
  }

  /**
   * A user Stop on any bridge session halts the whole bridge surface: the session id is
   * chosen by the client, so stopping only one id would stop nothing.
   */
  function stopSession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId.startsWith(PREFIX)) return undefined;
    surfaceStopped = true;
    abortEverything("stopped");
    setStatus("stopped");
    return persistStop();
  }

  // ---- user control and settings -------------------------------------------

  function restart() {
    teardown(connection);
    clearRetry();
    attempt = 0;
    if (!config?.enabled) setStatus("disabled");
    else if (halted === "stopped") setStatus("stopped");
    else connect();
  }

  async function applySettings() {
    const settings = await deps.getSettings();
    const next = {
      enabled: Boolean(settings.bridgeEnabled),
      url: String(settings.bridgeUrl || "").trim(),
      token: String(settings.bridgeToken || "").trim(),
      browserName: String(settings.browserName || ""),
    };
    const previous = config;
    const changed = (key) => !previous || previous[key] !== next[key];
    const policyChanged = changed("enabled") || changed("url") || changed("token");
    if (!policyChanged && !changed("browserName")) return;
    config = next;
    if (policyChanged && previous) {
      // Editing the bridge settings is an explicit user action. It does not lift a Stop.
      halted = null;
    }
    if (!halted || halted === "stopped" || !next.enabled) restart();
  }

  function refresh() {
    applying = applying.then(applySettings).catch((error) => console.warn("bridge: settings error", error));
    return applying;
  }

  async function reconnect() {
    await refresh();
    halted = null;
    surfaceStopped = false;
    await persistStop();
    await deps.userReconnected();
    restart();
    return { ...status };
  }

  async function disconnect() {
    halted = "stopped";
    abortEverything("closed");
    await refresh();
    restart();
    return { ...status };
  }

  function onMessage(message, sender) {
    if (message?.ns !== "bridge") return undefined;
    // Only this extension's own pages. Content scripts report the web page's URL.
    if (sender?.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL(""))) {
      return undefined;
    }
    if (message.type === "status") return Promise.resolve({ ...status });
    if (message.type === "reconnect") return reconnect();
    if (message.type === "disconnect") return disconnect();
    return undefined;
  }

  function watchdog() {
    if (!wanted()) return;
    if (connection) {
      if (connection.welcomed) checkSilence(connection);
    } else if (retryTimer === null) {
      connect();
    }
  }

  function networkBack() {
    if (wanted() && !connection) {
      attempt = 0;
      connect();
    }
  }

  async function init() {
    browser.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === WATCHDOG_ALARM) watchdog();
    });
    browser.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
    deps.onSettingsChanged(() => refresh());
    // A Stop survives a restart of the browser.
    if ((await browser.storage.local.get(STOPPED_KEY))[STOPPED_KEY] === true) surfaceStopped = true;
    await refresh();
  }

  return { init, stopSession, reconnect, disconnect, onMessage, networkBack, getStatus: () => ({ ...status }) };
}

async function defaultDependencies() {
  // Imported here so that this module can be loaded in Node without the rest of the extension.
  const [registry, settings, urls, groups, service, gate] = await Promise.all([
    import("../tools/registry.js"),
    import("../lib/settings.js"),
    import("../lib/urls.js"),
    import("../lib/tab-groups.js"),
    import("../agent/service.js"),
    import("../safety/gate.js"),
  ]);
  return {
    browser: globalThis.browser,
    WebSocket: globalThis.WebSocket,
    getSettings: settings.getSettings,
    onSettingsChanged: settings.onSettingsChanged,
    isSecureEndpoint: urls.isSecureEndpoint,
    createContext: registry.createContext,
    executeTool: registry.executeTool,
    listToolSchemas: registry.listToolSchemas,
    disposeSession: registry.disposeSession,
    releaseSession: (sessionId) => groups.tabGroups.release(sessionId),
    revokeSessions: registry.revokeSessions,
    stopRemoteRuns: service.stopRemoteRuns,
    userReconnected: gate.resetDenialBackoff,
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
    clearInterval: (id) => globalThis.clearInterval(id),
    now: () => Date.now(),
    random: Math.random,
  };
}

let ready = null; // promise of the client once initBridge() has run
const stopsBeforeReady = [];

export function initBridge() {
  if (ready) return ready;
  let client = null;
  // Registered synchronously so that early messages from extension pages are not lost.
  globalThis.browser.runtime.onMessage.addListener((message, sender) => {
    if (message?.ns !== "bridge" || message.type === "statusChanged") return undefined;
    if (client) return client.onMessage(message, sender);
    return ready.then((loaded) => loaded.onMessage(message, sender));
  });
  ready = defaultDependencies().then(async (deps) => {
    client = createBridgeClient(deps);
    globalThis.addEventListener?.("online", () => client.networkBack());
    await client.init();
    stopsBeforeReady.splice(0).forEach(client.stopSession);
    activeClient = client;
    return client;
  });
  return ready;
}

let activeClient = null;

export function stopSession(sessionId) {
  if (activeClient) return activeClient.stopSession(sessionId);
  if (ready) return ready.then((client) => client.stopSession(sessionId));
  stopsBeforeReady.push(sessionId);
  return undefined;
}
