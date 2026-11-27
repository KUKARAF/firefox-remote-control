// SPDX-License-Identifier: AGPL-3.0-or-later

const KEY = "settings";

export const DEFAULTS = Object.freeze({
  litellmUrl: "",
  litellmKey: "",
  model: "",
  smallModel: "",
  modelSupportsVision: true,
  contextWindow: 200000,
  maxAgentSteps: 100,
  systemPromptExtra: "",
  mcpGatewayEnabled: false,
  mcpGatewayServers: Object.freeze([]),
  mcpGatewayExcludeServers: Object.freeze(["firefox_bridge"]),
  bridgeEnabled: false,
  bridgeUrl: "ws://127.0.0.1:8765/ws",
  bridgeToken: "",
  browserName: "",
  bridgeSkipPermissions: false,
  javascriptToolEnabled: true,
  notificationsEnabled: false,
  permissionMode: "confirm_each",
  blocklist: null, // owned by the safety area, which supplies its own default
});

const withDefaults = (stored) => ({ ...structuredClone({ ...DEFAULTS }), ...(stored ?? {}) });

export async function getSettings() {
  const data = await browser.storage.local.get(KEY);
  return withDefaults(data?.[KEY]);
}

let writes = Promise.resolve();

/** Merge `patch` into the stored settings. Writes are serialised. Returns the new settings. */
export function setSettings(patch) {
  const run = writes.then(async () => {
    const data = await browser.storage.local.get(KEY);
    const stored = { ...(data?.[KEY] ?? {}), ...patch };
    await browser.storage.local.set({ [KEY]: stored });
    return withDefaults(stored);
  });
  writes = run.catch(() => {});
  return run;
}

/** listener(newSettings, oldSettings). Returns an unsubscribe function. */
export function onSettingsChanged(listener) {
  const handler = (changes, area) => {
    if (area !== "local" || !changes[KEY]) return;
    listener(withDefaults(changes[KEY].newValue), withDefaults(changes[KEY].oldValue));
  };
  browser.storage.onChanged.addListener(handler);
  return () => browser.storage.onChanged.removeListener(handler);
}
