// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-world hook: observes console output and uncaught errors and hands each entry,
// as a JSON string, to console-relay.js through DOM events. Everything sent from
// here is page-controlled and is treated as untrusted by the receiver.
(() => {
  "use strict";
  const FLAG = Symbol.for("rcff.consoleHook");
  if (window[FLAG]) return;
  Object.defineProperty(window, FLAG, { value: true });

  const EV_ENTRY = "__rcff_console_entry";
  const EV_HELLO = "__rcff_console_hello";
  const EV_READY = "__rcff_console_ready";
  const MAX_QUEUE = 300; // matches the relay's buffer
  const MAX_TEXT = 4000; // matches the background's per-message limit
  const MAX_STACK = 2000; // matches the background's stack limit
  const MAX_NESTED_TEXT = 300; // a string inside an object only needs to be recognisable
  const MAX_PARTS = 40; // elements or keys shown per object

  // Captured early so that later page changes do not affect delivery.
  const doc = document;
  const dispatch = EventTarget.prototype.dispatchEvent;
  const Custom = CustomEvent;
  const stringify = JSON.stringify;

  let queue = [];
  let ready = false;
  let busy = false;

  const send = (json) => dispatch.call(doc, new Custom(EV_ENTRY, { detail: json }));

  function preview(v, depth, seen) {
    if (v === null) return "null";
    const t = typeof v;
    if (t === "string") return depth ? stringify(v.slice(0, MAX_NESTED_TEXT)) : v.slice(0, MAX_TEXT);
    if (t === "function") return `[Function ${v.name || "anonymous"}]`;
    if (t !== "object") return String(v);
    if (v instanceof Error) return `${v.name}: ${v.message}`;
    if (typeof v.nodeType === "number") return `<${String(v.nodeName).toLowerCase()}>`;
    if (v === window) return "[Window]";
    if (seen.has(v)) return "[Circular]";
    if (depth >= 3) return Array.isArray(v) ? "[Array]" : "[Object]";
    seen.add(v);
    let out;
    if (Array.isArray(v)) {
      const items = v.slice(0, MAX_PARTS).map((x) => preview(x, depth + 1, seen));
      if (v.length > MAX_PARTS) items.push("...");
      out = `[${items.join(", ")}]`;
    } else {
      const keys = Object.keys(v);
      const parts = keys.slice(0, MAX_PARTS).map((k) => `${k}: ${preview(v[k], depth + 1, seen)}`);
      if (keys.length > MAX_PARTS) parts.push("...");
      out = `{${parts.join(", ")}}`;
    }
    seen.delete(v);
    return out;
  }

  function safePreview(v) {
    try {
      return preview(v, 0, new Set());
    } catch {
      return "[unprintable]";
    }
  }

  function formatArgs(args) {
    let rest = Array.from(args);
    let head = "";
    if (typeof rest[0] === "string" && rest[0].includes("%")) {
      const format = rest.shift();
      head = format.replace(/%([sdifoOc%])/g, (m, c) => {
        if (c === "%") return "%";
        if (!rest.length) return m;
        const a = rest.shift();
        return c === "c" ? "" : safePreview(a);
      });
    }
    const parts = rest.map(safePreview);
    if (head) parts.unshift(head);
    return parts.join(" ").slice(0, MAX_TEXT);
  }

  // Firefox stack lines look like "fn@url:line:column". The first line is this hook.
  function parseStack(stack) {
    const lines = String(stack || "").split("\n").filter(Boolean);
    const own = /@(.*):\d+:\d+$/.exec(lines[0] || "")?.[1];
    for (const line of lines) {
      const m = /@(.*):(\d+):(\d+)$/.exec(line);
      if (m && m[1] !== own) return { url: m[1].slice(0, 500), line: +m[2], column: +m[3] };
    }
    return {};
  }

  function emit(entry) {
    try {
      const json = stringify(entry);
      if (ready) send(json);
      else {
        queue.push(json);
        if (queue.length > MAX_QUEUE) queue.shift();
      }
    } catch {
      // Never let capture break the page.
    }
  }

  for (const method of ["log", "info", "warn", "error", "debug", "trace", "assert", "table", "dir"]) {
    const original = console[method];
    if (typeof original !== "function") continue;
    const wrapper = function (...args) {
      const result = Reflect.apply(original, this, args);
      if (busy || (method === "assert" && args[0])) return result;
      busy = true; // getters run during formatting may log again
      try {
        const stack = new Error().stack;
        const entry = {
          type: method === "warn" ? "warning" : method,
          text: method === "assert" ? `Assertion failed: ${formatArgs(args.slice(1))}` : formatArgs(args),
          time: Date.now(),
          ...parseStack(stack),
        };
        if (method === "trace") entry.stack = stack.split("\n").slice(1, 15).join("\n").slice(0, MAX_STACK);
        emit(entry);
      } catch {
        // ignore capture failures
      } finally {
        busy = false;
      }
      return result;
    };
    try {
      console[method] = wrapper;
    } catch {
      // console is frozen on this page
    }
  }

  window.addEventListener(
    "error",
    (e) => {
      if (!(e instanceof ErrorEvent)) return;
      emit({
        type: "exception",
        text: String(e.message || safePreview(e.error)).slice(0, MAX_TEXT),
        time: Date.now(),
        url: String(e.filename || "").slice(0, 500),
        line: e.lineno,
        column: e.colno,
        stack: String(e.error?.stack || "").slice(0, MAX_STACK),
      });
    },
    true,
  );

  window.addEventListener("unhandledrejection", (e) => {
    let stack = "";
    try {
      stack = String(e.reason?.stack || "").slice(0, MAX_STACK);
    } catch {
      // unreadable reason
    }
    emit({
      type: "exception",
      text: `Unhandled promise rejection: ${safePreview(e.reason)}`.slice(0, MAX_TEXT),
      time: Date.now(),
      stack,
    });
  });

  // Handshake works whichever of the two scripts runs first.
  doc.addEventListener(EV_READY, () => {
    ready = true;
    const pending = queue;
    queue = [];
    pending.forEach(send);
  });
  dispatch.call(doc, new Custom(EV_HELLO));
})();
