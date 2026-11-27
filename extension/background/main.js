// SPDX-License-Identifier: AGPL-3.0-or-later
// Background entry point: starts every area once.
import { tabGroups } from "../lib/tab-groups.js";
import { endActivity } from "../tools/registry.js";
import { initDevtools } from "../tools/console.js";
import { initNetwork } from "../tools/network.js";
import { initSafety } from "../safety/prompt-window.js";
import { startRequestGuard } from "../safety/request-guard.js";
import { initIndicator } from "../safety/indicator-controller.js";
import {
  initAgentService, isRemoteRun, runAgentTask, stopAgentSession, stopAllAgentSessions,
} from "../agent/service.js";
import { initAutomations } from "../automations/index.js";
import { initBridge, stopSession as stopBridgeSession } from "../bridge/client.js";

/** One area failing to start must not take the others down. */
function start(label, fn) {
  const report = (e) => console.error(`failed to start ${label}`, e);
  try {
    Promise.resolve(fn()).catch(report);
  } catch (e) {
    report(e);
  }
}

async function onStop(sessionId) {
  endActivity(sessionId);
  try {
    // A run that a remote client started is part of the remote surface.
    const remote = sessionId.startsWith("bridge-") || isRemoteRun(sessionId);
    if (!sessionId.startsWith("bridge-")) await stopAgentSession(sessionId);
    // One Stop on any remote session halts all remote control until the user reconnects.
    if (remote) await stopBridgeSession(sessionId.startsWith("bridge-") ? sessionId : "bridge-remote-run");
  } catch (e) {
    console.error("stop failed", e);
  }
}

/** The toolbar popup's Stop. It works where no page overlay can: covered pages, idle sessions. */
async function stopEverything() {
  await stopBridgeSession("bridge-toolbar");
  for (const sessionId of stopAllAgentSessions()) endActivity(sessionId);
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (message?.ns !== "control") return undefined;
  const page = browser.runtime.getURL("pages/control.html");
  if (sender.id !== browser.runtime.id || sender.url?.split(/[?#]/)[0] !== page) return undefined;
  if (message.type !== "stop_all") return undefined;
  return stopEverything().then(() => ({ ok: true }));
});

start("tab groups", () => tabGroups.init());
start("safety", () => initSafety());
start("request guard", () => startRequestGuard(tabGroups));
start("indicator", () => initIndicator({ onStop }));
start("devtools", () => initDevtools());
start("network log", () => initNetwork());
start("agent service", () => initAgentService());
start("automations", () => initAutomations({ runAgentTask }));
start("bridge", () => initBridge());
