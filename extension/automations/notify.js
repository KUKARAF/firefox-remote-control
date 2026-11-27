// SPDX-License-Identifier: AGPL-3.0-or-later
// Desktop notifications with a short synthesised chime.

const ID_PREFIX = "rc-agent";
const VOLUME = 0.5;

async function enabled() {
  const { getSettings } = await import("../lib/settings.js");
  return (await getSettings()).notificationsEnabled === true;
}

export function notificationId(tabId, now = Date.now()) {
  return `${ID_PREFIX}:${Number.isInteger(tabId) ? tabId : "none"}:${now}`;
}

export function tabIdFromNotification(id) {
  const m = /^rc-agent:(\d+):\d+$/.exec(String(id));
  return m ? Number(m[1]) : null;
}

function sidebarVisible() {
  try {
    const views = globalThis.browser.extension?.getViews?.({ type: "sidebar" }) ?? [];
    return views.some((v) => v.document.visibilityState === "visible");
  } catch {
    return false;
  }
}

/** Two soft rising sine notes, generated with WebAudio. Never throws. */
export async function playChime() {
  try {
    const AudioContextClass = globalThis.AudioContext;
    if (!AudioContextClass) return;
    const audio = new AudioContextClass();
    // resume() can stay pending if autoplay is blocked, so do not await it.
    audio.resume().catch(() => {});
    const start = audio.currentTime + 0.02;
    [[587.33, 0], [880, 0.13]].forEach(([frequency, offset]) => {
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start + offset);
      gain.gain.exponentialRampToValueAtTime(VOLUME, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.28);
      oscillator.connect(gain).connect(audio.destination);
      oscillator.start(start + offset);
      oscillator.stop(start + offset + 0.3);
    });
    setTimeout(() => audio.close().catch(() => {}), 900);
  } catch {
    // Sound is best effort.
  }
}

/** Shows a notification when the user enabled them. Never throws. */
export async function notify({ title, message, tabId, sound = true } = {}) {
  try {
    if (!(await enabled())) return null;
    const api = globalThis.browser;
    const id = await api.notifications.create(notificationId(tabId), {
      type: "basic",
      iconUrl: api.runtime.getManifest().icons?.["48"]
        ? api.runtime.getURL(api.runtime.getManifest().icons["48"])
        : "",
      title: String(title ?? "Browser agent").slice(0, 120),
      message: String(message ?? "").slice(0, 300),
    });
    if (sound && !sidebarVisible()) await playChime();
    return id;
  } catch (error) {
    console.warn("Notification failed:", error?.message);
    return null;
  }
}

export async function handleNotificationClick(id) {
  if (!String(id).startsWith(`${ID_PREFIX}:`)) return;
  const api = globalThis.browser;
  const tabId = tabIdFromNotification(id);
  try {
    if (tabId !== null) {
      const tab = await api.tabs.update(tabId, { active: true });
      await api.windows.update(tab.windowId, { focused: true });
    } else {
      await api.tabs.create({ url: api.runtime.getURL("automations/ui/manage.html#logs") });
    }
  } catch {
    // The tab may be gone.
  }
  api.notifications.clear(id).catch(() => {});
}
