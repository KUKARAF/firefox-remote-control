// SPDX-License-Identifier: AGPL-3.0-or-later
// Overlays that show the agent is at work: page frame, pointer ring and a corner dock
// with the Stop button.
// Everything lives in a closed shadow root, and buttons obey real user clicks only.
(() => {
  "use strict";
  if (window.top !== window || window.__rcffIndicator) return;
  window.__rcffIndicator = true;

  const NS = "indicator";
  // An overlay orphaned by a restarted background disappears within a few seconds.
  const HEARTBEAT_MS = 4000;
  // Longer than the slowest hidden step (a 25 s capture), so it only fires after a fault.
  const SUSPEND_LIMIT_MS = 40000;
  // A working Stop removes the overlay well within this, even on a busy machine.
  const STOP_FALLBACK_MS = 2500;
  const NOTICE_MS = 8000; // time to read two short sentences

  // The frame stays still: nothing moves in the corner of the eye while the user watches.
  // Only the small status light in the dock blinks, and only on the tab being driven.
  const CSS = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    .frame { position: fixed; inset: 0; pointer-events: none; border: 3px solid #6d4aff; }
    .ring { position: fixed; left: -14px; top: -14px; width: 28px; height: 28px; pointer-events: none;
      transition: transform .22s ease-out; }
    .dock { position: fixed; right: 16px; bottom: 16px; max-width: calc(100vw - 32px); display: flex;
      flex-wrap: wrap; justify-content: flex-end; gap: 8px; align-items: center; padding: 8px 8px 8px 12px;
      border-radius: 10px; border: 1px solid #6d4aff; background: #1e1834; color: #f4f1ff;
      font: 13px/1.3 system-ui, sans-serif; pointer-events: none; }
    .light { width: 8px; height: 8px; border-radius: 50%; background: #6d4aff; box-shadow: 0 0 0 2px #cfc3ff; }
    .live .light { animation: blink 1.6s steps(2, jump-none) infinite; }
    @keyframes blink { 50% { opacity: .25; } }
    button { pointer-events: auto; cursor: pointer; border: 1px solid #8f7ad9; border-radius: 6px;
      padding: 6px 12px; font: 600 13px system-ui, sans-serif; background: transparent; color: #f4f1ff; }
    button.stop { min-width: 72px; border-color: #b00058; background: #b00058; color: #fff; }
    button:focus-visible { outline: 2px solid #ffd166; outline-offset: 2px; }
    .notice { position: fixed; right: 16px; bottom: 76px; max-width: min(360px, calc(100vw - 32px));
      padding: 8px 12px; border-radius: 8px; background: #4a0a2a; color: #fff;
      font: 13px/1.4 system-ui, sans-serif; pointer-events: none; }
    @media (prefers-reduced-motion: reduce) { .live .light { animation: none; } .ring { transition: none; } }
  `;
  const HOST_STYLE = [
    "all: initial", "position: fixed", "left: 0", "top: 0", "width: 0", "height: 0",
    "z-index: 2147483647", "display: block", "visibility: visible", "opacity: 1",
    "transform: none", "filter: none", "pointer-events: none",
  ].map((d) => `${d} !important`).join(";");

  let view = { mode: "none", suspended: false };
  let ui = null;
  let heartbeat = null;
  let suspendTimer = null;
  let cursorPos = null;

  function send(type) {
    return browser.runtime.sendMessage({ ns: NS, type });
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function button(label, className, title, action) {
    const node = el("button", className, label);
    node.type = "button";
    node.title = title;
    node.addEventListener("click", (event) => {
      if (event.isTrusted) action();
    });
    return node;
  }

  /** A ring centred on the point of action, which leaves the target itself visible. */
  function pointerRing() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "ring");
    svg.setAttribute("viewBox", "0 0 28 28");
    for (const [r, stroke, width, fill] of [
      [11, "#ffffff", 5, "none"], [11, "#6d4aff", 3, "none"], [2.5, "#ffffff", 1, "#6d4aff"],
    ]) {
      const circle = document.createElementNS(ns, "circle");
      for (const [key, value] of Object.entries({ cx: 14, cy: 14, r, stroke, "stroke-width": width, fill })) {
        circle.setAttribute(key, String(value));
      }
      svg.append(circle);
    }
    return svg;
  }

  function placeCursor() {
    if (!ui?.cursor) return;
    const { x, y } = cursorPos ?? { x: innerWidth / 2, y: innerHeight / 2 };
    ui.cursor.style.transform = `translate(${x}px, ${y}px)`;
  }

  function notice(text) {
    if (!ui) return;
    const node = el("div", "notice", text);
    node.setAttribute("role", "alert");
    ui.root.append(node);
    setTimeout(() => node.remove(), NOTICE_MS);
  }

  /** The button stays usable while waiting, so that Stop can always be pressed again. */
  function labelStop(text) {
    const node = ui?.root.querySelector("button.stop");
    if (node) node.textContent = text;
  }

  function stop() {
    labelStop("Stopping\u2026");
    send("stop").catch(() => {});
    setTimeout(() => {
      if (view.mode !== "none") {
        labelStop("Stop");
        notice("The agent has not confirmed the stop. Press Stop in the sidebar or toolbar, or turn the extension off.");
      }
    }, STOP_FALLBACK_MS);
  }

  /**
   * Registered at document_start, so these run before any listener the page adds. A page
   * cannot then swallow a click on Stop with stopImmediatePropagation.
   */
  function guardStop() {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      window.addEventListener(type, (event) => {
        if (!event.isTrusted || !ui || event.target !== ui.host) return;
        const hit = ui.root.elementFromPoint(event.clientX, event.clientY);
        if (!hit?.closest?.("button.stop")) return;
        event.stopImmediatePropagation();
        event.preventDefault();
        if (type === "click" && event.button === 0) stop();
      }, true);
    }
  }

  function destroy() {
    if (!ui) return;
    ui.observer.disconnect();
    ui.host.remove();
    ui = null;
  }

  function build(mode) {
    destroy();
    const host = document.createElement("div");
    host.setAttribute("data-rcff-indicator", "");
    host.setAttribute("style", HOST_STYLE);
    const root = host.attachShadow({ mode: "closed" });
    const style = el("style");
    style.textContent = CSS;
    root.append(style);
    let cursor = null;
    const dock = el("div", mode === "active" ? "dock live" : "dock");
    const stopButton = () => button("Stop", "stop", "Stop the agent; it can do nothing further", stop);
    if (mode === "active") {
      cursor = pointerRing();
      dock.append(el("span", "light"), el("span", "", "Agent is driving this tab"), stopButton());
      root.append(el("div", "frame"), cursor, dock);
    } else {
      dock.append(
        el("span", "light"),
        el("span", "", "Agent is busy in this group"),
        button("Watch", "", "Switch to the tab the agent is driving", () => send("switch").catch(() => {})),
        button("Hide", "", "Remove this notice from the group", () => send("dismiss").catch(() => {})),
        stopButton(),
      );
      root.append(dock);
    }
    document.documentElement.append(host);
    // Put the overlay back if the page removes it or alters its style.
    const observer = new MutationObserver(() => {
      if (!host.isConnected) document.documentElement.append(host);
      if (host.getAttribute("style") !== HOST_STYLE) host.setAttribute("style", HOST_STYLE);
    });
    observer.observe(document.documentElement, { childList: true });
    observer.observe(host, { attributes: true, attributeFilter: ["style"] });
    ui = { host, root, cursor, observer, mode };
    placeCursor();
  }

  function setHeartbeat(on) {
    if (on && !heartbeat) {
      heartbeat = setInterval(refresh, HEARTBEAT_MS);
    } else if (!on && heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  }

  function render(next) {
    const mode = next?.mode === "active" || next?.mode === "static" ? next.mode : "none";
    view = { mode, suspended: !!next?.suspended };
    clearTimeout(suspendTimer);
    if (view.suspended) {
      suspendTimer = setTimeout(() => render({ ...view, suspended: false }), SUSPEND_LIMIT_MS);
    }
    setHeartbeat(mode !== "none");
    // While suspended the overlay leaves the document, so captures, page reads
    // (which can see into closed shadow roots) and simulated clicks never meet it.
    if (mode === "none" || view.suspended) destroy();
    else if (ui?.mode !== mode) build(mode);
  }

  function refresh() {
    send("state").then((state) => render(state), () => render(null));
  }

  browser.runtime.onMessage.addListener((message, sender) => {
    if (message?.ns !== NS || sender.id !== browser.runtime.id) return undefined;
    if (message.type === "render") render(message);
    if (message.type === "cursor") {
      cursorPos = { x: message.x, y: message.y };
      placeCursor();
    }
    return Promise.resolve({ ok: true });
  });

  guardStop();
  window.addEventListener("pagehide", () => render(null));
  window.addEventListener("pageshow", refresh);
  refresh();
})();
