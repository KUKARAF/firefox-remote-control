// SPDX-License-Identifier: AGPL-3.0-or-later
// Background entry point of the automations area.

import { initScheduler, testRun } from "./scheduler.js";
import { handleNotificationClick } from "./notify.js";
import { initRecorder } from "./recorder.js";

/** True when a runtime message comes from one of this extension's own pages. */
export function isExtensionPage(sender) {
  const api = globalThis.browser;
  return sender?.id === api.runtime.id && typeof sender.url === "string" &&
    sender.url.startsWith(api.runtime.getURL(""));
}

let initialised = false;

/**
 * Messages handled here (extension pages only):
 *   {ns:"automations", type:"testRun", id} -> {ok} | {ok:false, error}
 */
export function initAutomations({ runAgentTask }) {
  if (initialised) return;
  initialised = true;
  const api = globalThis.browser;
  api.runtime.onMessage.addListener((message, sender) => {
    if (message?.ns !== "automations" || !isExtensionPage(sender)) return undefined;
    if (message.type !== "testRun") return undefined;
    return testRun(String(message.id)).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error: error.message }),
    );
  });
  api.notifications?.onClicked.addListener((id) => { handleNotificationClick(id); });
  initRecorder({ isExtensionPage });
  initScheduler({ runAgentTask }).catch((error) => console.warn("Scheduler start failed:", error?.message));
}
