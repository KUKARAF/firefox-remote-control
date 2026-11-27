// SPDX-License-Identifier: AGPL-3.0-or-later
// Isolated-world relay between console-hook.js and the background. Entries stay in a
// small local buffer and leave the page only once the background says this tab is
// being observed (it is in an agent tab group, or was explicitly read).
(() => {
  "use strict";
  if (window.__rcffConsoleRelay) return;
  window.__rcffConsoleRelay = true;

  const EV_ENTRY = "__rcff_console_entry";
  const EV_HELLO = "__rcff_console_hello";
  const EV_READY = "__rcff_console_ready";
  const MAX_BUFFER = 300; // what is kept for a tab nobody observes yet: recent output only
  const BATCH = 100; // keeps each message to the background small
  const MAX_ENTRY_JSON = 40000; // the hook's text and stack limits, even fully escaped

  let buffer = [];
  let active = false;
  let timer = null;

  function flush() {
    timer = null;
    if (!active) return;
    window.removeEventListener("pagehide", flush);
    while (buffer.length) {
      const entries = buffer.splice(0, BATCH);
      browser.runtime
        .sendMessage({ ns: "console", type: "entries", host: location.hostname, entries })
        .catch(() => {});
    }
  }

  // Nothing of ours runs while an idle document is torn down: Firefox kills, and logs,
  // scripts in a dying window. The pagehide flush exists only while entries are pending.
  function schedule() {
    if (!active) return;
    window.addEventListener("pagehide", flush); // repeat registrations are ignored
    if (timer === null) timer = setTimeout(flush, 100);
  }

  function activate() {
    active = true;
    if (buffer.length) flush();
  }

  document.addEventListener(EV_ENTRY, (e) => {
    const json = e.detail;
    if (typeof json !== "string" || json.length > MAX_ENTRY_JSON) return;
    buffer.push(json);
    if (buffer.length > MAX_BUFFER) buffer.shift();
    schedule();
  });
  const ready = () => document.dispatchEvent(new CustomEvent(EV_READY));
  document.addEventListener(EV_HELLO, ready);
  ready();

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (sender.id !== browser.runtime.id || msg?.ns !== "console") return undefined;
    if (msg.type === "activate") activate();
    return undefined;
  });

  browser.runtime
    .sendMessage({ ns: "console", type: "hello" })
    .then((reply) => {
      if (reply?.active) activate();
    })
    .catch(() => {});
})();
