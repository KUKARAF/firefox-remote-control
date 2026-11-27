// SPDX-License-Identifier: AGPL-3.0-or-later
// Workflow recorder (classic content script, injected on demand while recording).
// It never reads the value of a sensitive field, and never records keystrokes: typed
// text is the final value of a field, read only after the field passed the checks below.

(() => {
  "use strict";
  if (globalThis.__rcRecorder) return;

  const { isSensitiveDescriptor, looksSensitiveValue } = globalThis.__rcRecorderRules;

  const api = globalThis.browser;
  // The background imports this file only for the rules above.
  if (!api?.runtime?.sendMessage || typeof document === "undefined" ||
      globalThis.location?.protocol === "moz-extension:") return;
  globalThis.__rcRecorder = true;

  let active = false;
  let badge = null;
  // Sticky: a field once seen as sensitive stays so, e.g. after "show password".
  const sensitiveElements = new WeakSet();
  const touched = new Set(); // sensitive elements seen, used to veto screenshots
  const dirty = new Set(); // fields with uncommitted input
  const committed = new WeakMap();
  const fieldKeys = new WeakMap();
  let fieldCounter = 0;
  const frameKey = Math.random().toString(36).slice(2, 8);
  let lastLabelClick = null;

  const clip = (text, max = 100) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

  function labelText(el) {
    const parts = [];
    for (const label of el.labels ?? []) {
      for (const node of label.childNodes) {
        if (node.nodeType === 3) parts.push(node.textContent);
        else if (node !== el && !node.matches?.("input,select,textarea")) parts.push(node.textContent);
      }
    }
    const root = el.getRootNode?.();
    for (const id of (el.getAttribute?.("aria-labelledby") ?? "").split(/\s+/).filter(Boolean)) {
      const ref = root?.getElementById?.(id);
      // A reference to the field itself (or around it) could expose what was typed.
      if (ref && !ref.contains(el) && !ref.isContentEditable && !ref.matches("input,select,textarea")) {
        parts.push(ref.textContent);
      }
    }
    return clip(parts.join(" "), 200);
  }

  function metadata(el) {
    const attr = (name) => clip(el.getAttribute?.(name));
    return {
      tag: el.localName,
      type: el.localName === "input" ? el.type : attr("type"),
      role: attr("role"),
      name: attr("name"),
      id: attr("id"),
      ariaLabel: attr("aria-label"),
      title: attr("title"),
      placeholder: attr("placeholder"),
      autocomplete: attr("autocomplete"),
      inputMode: attr("inputmode"),
      maxLength: el.maxLength > 0 ? el.maxLength : undefined,
      label: labelText(el),
    };
  }

  const isEditable = (el) =>
    el.localName === "textarea" || el.localName === "select" || el.isContentEditable ||
    (el.localName === "input" &&
      !["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color"].includes(el.type));

  function isSensitive(el) {
    if (!isEditable(el)) return false;
    if (sensitiveElements.has(el)) return true;
    if (!isSensitiveDescriptor(metadata(el))) return false;
    sensitiveElements.add(el);
    touched.add(el);
    return true;
  }

  function scanSensitive() {
    for (const el of document.querySelectorAll("input, select, textarea")) isSensitive(el);
  }

  function selectorFor(el) {
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && parts.length < 6; node = node.parentElement) {
      if (node.id && node.id.length < 60 && !/\d{4,}/.test(node.id)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      let part = node.localName;
      const siblings = node.parentElement
        ? [...node.parentElement.children].filter((c) => c.localName === node.localName)
        : [];
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      parts.unshift(part);
    }
    return parts.join(" > ");
  }

  /** Describes an element without ever including a field's value. */
  function describe(el) {
    const info = metadata(el);
    info.sensitive = isSensitive(el);
    info.selector = selectorFor(el);
    if (el.localName === "input" && ["button", "submit", "reset"].includes(el.type)) {
      info.text = clip(el.value);
    } else if (!isEditable(el) && el.localName !== "input" && !el.querySelector("input,textarea,select,[contenteditable]")) {
      const text = clip(el.innerText ?? el.textContent, 120);
      info.text = looksSensitiveValue(text) ? "" : text;
    }
    return info;
  }

  function send(step) {
    api.runtime.sendMessage({ ns: "recorder", type: "step", step: { ...step, url: location.href } })
      .catch(() => {});
  }

  function fieldKey(el) {
    if (!fieldKeys.has(el)) fieldKeys.set(el, `${frameKey}-${++fieldCounter}`);
    return fieldKeys.get(el);
  }

  function readValue(el) {
    if (el.localName === "select") return [...el.selectedOptions].map((o) => clip(o.text)).join(", ");
    if (el.isContentEditable) return String(el.innerText ?? "").trim();
    return String(el.value ?? "");
  }

  function commit(el) {
    if (!dirty.delete(el)) return;
    let sensitive = isSensitive(el);
    let value = null;
    if (!sensitive) {
      value = readValue(el);
      if (looksSensitiveValue(value)) {
        sensitive = true;
        value = null;
        sensitiveElements.add(el);
        touched.add(el);
      }
    }
    if (!sensitive) {
      if (committed.get(el) === value) return;
      committed.set(el, value);
    }
    send({
      action: "type",
      fieldKey: fieldKey(el),
      pending: false,
      redacted: sensitive,
      value: sensitive ? null : value.slice(0, 2000),
      element: { ...describe(el), sensitive },
    });
  }

  const commitAll = () => [...dirty].forEach(commit);

  function editableTarget(event) {
    let el = event.composedPath()[0];
    if (el?.nodeType !== 1) el = el?.parentElement;
    if (el?.isContentEditable) {
      while (el.parentElement?.isContentEditable) el = el.parentElement;
    }
    return el && isEditable(el) ? el : null;
  }

  function onInput(event) {
    if (!active || !event.isTrusted) return;
    const el = editableTarget(event);
    if (!el) return;
    const first = !dirty.has(el);
    dirty.add(el);
    // Only a marker is sent while typing; the text follows when the field is left.
    if (first) {
      send({ action: "type", fieldKey: fieldKey(el), pending: true, value: null, element: describe(el) });
    }
    if (el.localName === "select") commit(el);
  }

  function onCommitEvent(event) {
    if (!active || !event.isTrusted) return;
    const el = editableTarget(event);
    if (el) commit(el);
  }

  function onKeydown(event) {
    if (!active || !event.isTrusted) return;
    scanSensitive();
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    const el = editableTarget(event);
    if (el && el.localName !== "textarea" && !el.isContentEditable) commit(el);
  }

  function onClick(event) {
    if (!active || !event.isTrusted) return;
    let el = event.composedPath()[0];
    if (el?.nodeType !== 1) el = el?.parentElement;
    if (!el) return;
    el = el.closest("a,button,input,select,textarea,summary,label,[role],[onclick]") ?? el;
    // A click on a label also fires a click on its control.
    if (lastLabelClick && lastLabelClick.control === el && event.timeStamp - lastLabelClick.at < 100) return;
    lastLabelClick = el.localName === "label" ? { control: el.control, at: event.timeStamp } : null;
    if (el.localName === "select") return; // the change is recorded instead
    for (const other of [...dirty]) if (other !== el) commit(other);
    send({
      action: "click",
      element: describe(el),
      position: { x: event.clientX, y: event.clientY },
      viewport: { width: innerWidth, height: innerHeight },
      topFrame: window === window.top,
    });
  }

  // True when a screenshot of this frame could show a secret.
  globalThis.__rcRecorderHasSecret = () => {
    scanSensitive();
    for (const el of touched) {
      if (el.isConnected && el.type !== "hidden" && readValue(el) !== "") return true;
    }
    return false;
  };

  function setActive(value) {
    if (active && !value) commitAll();
    active = value;
    if (active) scanSensitive();
    if (window !== window.top) return;
    if (active && !badge && document.documentElement) {
      badge = document.createElement("div");
      const shadow = badge.attachShadow({ mode: "closed" });
      const pill = document.createElement("div");
      pill.textContent = "● Recording workflow";
      pill.style.cssText = "position:fixed;left:12px;bottom:12px;z-index:2147483647;" +
        "pointer-events:none;background:#8f1d1d;color:#fff;font:12px sans-serif;" +
        "padding:6px 10px;border-radius:14px";
      shadow.append(pill);
      document.documentElement.append(badge);
    } else if (!active && badge) {
      badge.remove();
      badge = null;
    }
  }

  const options = { capture: true, passive: true };
  addEventListener("pointerdown", (event) => { if (active && event.isTrusted) scanSensitive(); }, options);
  addEventListener("focusin", (event) => {
    const el = active && editableTarget(event);
    if (el) isSensitive(el);
  }, options);
  addEventListener("click", onClick, options);
  addEventListener("input", onInput, options);
  addEventListener("change", onCommitEvent, options);
  addEventListener("focusout", onCommitEvent, options);
  addEventListener("keydown", onKeydown, options);
  addEventListener("pagehide", () => { if (active) commitAll(); }, options);

  api.runtime.onMessage.addListener((message, sender) => {
    if (message?.ns !== "recorder" || message.type !== "setActive" || sender.id !== api.runtime.id) return undefined;
    setActive(message.active === true);
    return Promise.resolve({ ok: true });
  });
  api.runtime.sendMessage({ ns: "recorder", type: "hello" })
    .then((reply) => setActive(reply?.active === true))
    .catch(() => {});
})();
