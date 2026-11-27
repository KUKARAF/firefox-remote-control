// SPDX-License-Identifier: AGPL-3.0-or-later
// Synthetic input and page commands. Runs in every frame after a11y-tree.js.
// All events created here have isTrusted === false, so the browser's default actions for
// keyboard input and several mouse gestures are emulated by hand.
(() => {
  "use strict";
  if (globalThis.__rcfPageActions) return;
  globalThis.__rcfPageActions = true;

  const ax = globalThis.__rcfA11y;
  const LINE_PX = 40;

  class PageError extends Error {
    constructor(message, code) {
      super(message);
      this.code = code;
    }
  }

  const tagOf = (el) => String((el && el.localName) || "").toLowerCase();
  const typeOf = (el) => (el.getAttribute("type") || "text").toLowerCase();
  // setTimeout is heavily throttled in background tabs, so delays are skipped there.
  const pause = (ms) => (document.visibilityState === "visible"
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve());

  // ---------------------------------------------------------------- DOM helpers

  /** Topmost page element at a point; the agent's own overlay is looked through. */
  function topElementAt(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el || !ax.isOwnOverlay(el)) return el;
    return document.elementsFromPoint(x, y).find((n) => !ax.isOwnOverlay(n)) || null;
  }

  function deepElementFromPoint(x, y) {
    let el = topElementAt(x, y);
    while (el) {
      const root = ax.shadowRootOf(el);
      const inner = root && root.elementFromPoint ? root.elementFromPoint(x, y) : null;
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function deepActive() {
    let el = document.activeElement;
    if (ax.isOwnOverlay(el)) return document.body;
    for (;;) {
      const root = el && ax.shadowRootOf(el);
      if (!root || !root.activeElement) return el;
      el = root.activeElement;
    }
  }

  function composedContains(ancestor, node) {
    for (let el = node; el; el = ax.composedParent(el)) if (el === ancestor) return true;
    return false;
  }

  function closestComposed(node, predicate) {
    for (let el = node; el; el = ax.composedParent(el)) if (predicate(el)) return el;
    return null;
  }

  function isDisabled(el) {
    try {
      return el.matches(":disabled");
    } catch {
      return false;
    }
  }

  const NON_TEXT_INPUTS = new Set([
    "button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset",
    "submit", "date", "datetime-local", "month", "week", "time",
  ]);

  function isTextControl(el) {
    const tag = tagOf(el);
    return tag === "textarea" || (tag === "input" && !NON_TEXT_INPUTS.has(typeOf(el)));
  }

  function isRich(el) {
    return !!el && !isTextControl(el) && !!el.isContentEditable;
  }

  function isEditable(el) {
    return !!el && (isTextControl(el) || isRich(el));
  }

  function editingHost(el) {
    let host = el;
    while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
    return host;
  }

  const FOCUSABLE = "a[href], area[href], input:not([type=hidden]), select, textarea, button, " +
    "iframe, frame, summary, audio[controls], video[controls], [tabindex], " +
    "[contenteditable]:not([contenteditable=false])";

  function isFocusable(el) {
    return !!el.matches && el.matches(FOCUSABLE) && !isDisabled(el);
  }

  function rectCentre(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  }

  /** If `el` is a frame element, describe how to continue inside it. */
  function frameRedirect(el, x, y) {
    const tag = tagOf(el);
    if (tag !== "iframe" && tag !== "frame") return null;
    const frameId = ax.frameIdOf(el);
    if (frameId === null) return null;
    const origin = contentOrigin(el);
    return { frameId, x: x - origin.x, y: y - origin.y };
  }

  function contentOrigin(el) {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      x: r.left + el.clientLeft + (parseFloat(style.paddingLeft) || 0),
      y: r.top + el.clientTop + (parseFloat(style.paddingTop) || 0),
    };
  }

  function requireRef(ref) {
    const el = ax.lookup(ref);
    if (!el) {
      throw new PageError(
        "That element reference is unknown or the element is gone. Run read_page or find again.",
        "element.unknown_ref");
    }
    return el;
  }

  function scrollToCentre(el, behavior = "instant") {
    el.scrollIntoView({ behavior, block: "center", inline: "center" });
  }

  /**
   * Resolve {ref} or {x, y} to a target element and point.
   * With a ref, events go to the topmost node inside the element; if something else covers
   * it, they are sent to the element itself and the cover is reported.
   */
  function resolveTarget(msg, { scroll = true } = {}) {
    if (msg.ref) {
      const el = requireRef(msg.ref);
      if (scroll) scrollToCentre(el);
      const c = rectCentre(el);
      let target = el;
      let covered = null;
      if (c.width > 0 && c.height > 0) {
        const hit = deepElementFromPoint(c.x, c.y);
        if (hit && composedContains(el, hit)) target = hit;
        else if (hit && !(hit.control === el || composedContains(hit, el))) covered = describeElement(hit);
      }
      return { el: target, x: c.x, y: c.y, covered };
    }
    const { x, y } = msg;
    const el = deepElementFromPoint(x, y);
    if (!el) {
      throw new PageError(
        `There is no element at (${Math.round(x)}, ${Math.round(y)}); the point is outside the visible page.`,
        "element.none_at_point");
    }
    return { el, x, y, covered: null, redirect: frameRedirect(el, x, y) };
  }

  function describeElement(el) {
    const name = ax.isSensitive(el) ? "" : ax.nameOf(el);
    return `${tagOf(el)}${name ? ` "${name.slice(0, 60)}"` : ""}`;
  }

  // ---------------------------------------------------------------- target identity

  const ACTIONABLE = "a, button, summary, label, input, select, textarea, [role]";
  const TEXT_IDENTITY = "a, button, summary, label, [role=button], [role=link], [role=menuitem], " +
    "[role=tab], [role=option]";
  const IDENTITY_ATTRIBUTES = [
    "type", "role", "href", "name", "id", "aria-label", "title", "formaction", "target", "download",
  ];

  /**
   * Fingerprint of what an action would hit: the node itself, and what the control around
   * it says it does. Typed values and live text of ordinary containers are left out.
   */
  function keyOf(el) {
    if (!el) return "none";
    const control = closestComposed(el, (n) => !!n.matches && n.matches(ACTIONABLE)) || el;
    const parts = [ax.refFor(el), tagOf(control), ax.refFor(control)];
    for (const name of IDENTITY_ATTRIBUTES) parts.push(control.getAttribute(name) || "");
    if (control.form) parts.push(control.form.getAttribute("action") || "");
    if (tagOf(control) === "input" && ["button", "submit", "reset"].includes(typeOf(control))) {
      parts.push(control.value);
    }
    if (control.matches(TEXT_IDENTITY)) parts.push(ax.clean(control.textContent, 200));
    return JSON.stringify(parts);
  }

  const redirectKey = (redirect) => `frame:${redirect.frameId}`;

  /** Refuse to act when the target is no longer what it was when the user approved. */
  function assertSameTarget(msg, found) {
    if (!msg.expectKey) return;
    const el = msg.ref ? requireRef(msg.ref) : found.el;
    const actual = found.redirect ? redirectKey(found.redirect) : keyOf(el);
    if (actual !== msg.expectKey) {
      throw new PageError(
        "The page changed after permission was given, so nothing was done. Look at it again and retry.",
        "page.replaced");
    }
  }

  /** What a click, drop or form change would hit, without touching or scrolling anything. */
  function probe(msg) {
    if (msg.ref) return { key: keyOf(requireRef(msg.ref)) };
    const el = deepElementFromPoint(msg.x, msg.y);
    const redirect = el && frameRedirect(el, msg.x, msg.y);
    return redirect ? { redirect, key: redirectKey(redirect) } : { key: keyOf(el) };
  }

  // ---------------------------------------------------------------- events

  function makeEvent(Type, name, init) {
    try {
      return new Type(name, { ...init, view: window });
    } catch {
      return new Type(name, init);
    }
  }

  function mouseInit(point, mods, extra) {
    return {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: point.x,
      clientY: point.y,
      screenX: point.x + (window.mozInnerScreenX || 0),
      screenY: point.y + (window.mozInnerScreenY || 0),
      ctrlKey: !!mods.ctrl,
      shiftKey: !!mods.shift,
      altKey: !!mods.alt,
      metaKey: !!mods.meta,
      button: 0,
      buttons: 0,
      ...extra,
    };
  }

  function fireMouse(el, name, point, mods = {}, extra = {}) {
    return el.dispatchEvent(makeEvent(MouseEvent, name, mouseInit(point, mods, extra)));
  }

  function firePointer(el, name, point, mods = {}, extra = {}) {
    const init = mouseInit(point, mods, {
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      width: 1,
      height: 1,
      pressure: extra.buttons ? 0.5 : 0,
      ...extra,
    });
    return el.dispatchEvent(makeEvent(PointerEvent, name, init));
  }

  let hovered = null;

  function ancestorsOf(el) {
    const chain = [];
    for (let node = el; node; node = ax.composedParent(node)) chain.push(node);
    return chain;
  }

  function moveTo(el, point, mods = {}, buttons = 0) {
    const previous = hovered && hovered.isConnected ? hovered : null;
    const extra = { buttons, button: -1 };
    const mouseExtra = { buttons };
    if (previous !== el) {
      const oldChain = previous ? ancestorsOf(previous) : [];
      const newChain = ancestorsOf(el);
      if (previous) {
        firePointer(previous, "pointerout", point, mods, { ...extra, relatedTarget: el });
        for (const node of oldChain.filter((n) => !newChain.includes(n))) {
          firePointer(node, "pointerleave", point, mods, { ...extra, bubbles: false, cancelable: false });
        }
        fireMouse(previous, "mouseout", point, mods, { ...mouseExtra, relatedTarget: el });
        for (const node of oldChain.filter((n) => !newChain.includes(n))) {
          fireMouse(node, "mouseleave", point, mods, { ...mouseExtra, bubbles: false, cancelable: false });
        }
      }
      const entered = newChain.filter((n) => !oldChain.includes(n)).reverse();
      firePointer(el, "pointerover", point, mods, { ...extra, relatedTarget: previous });
      for (const node of entered) {
        firePointer(node, "pointerenter", point, mods, { ...extra, bubbles: false, cancelable: false });
      }
      fireMouse(el, "mouseover", point, mods, { ...mouseExtra, relatedTarget: previous });
      for (const node of entered) {
        fireMouse(node, "mouseenter", point, mods, { ...mouseExtra, bubbles: false, cancelable: false });
      }
      hovered = el;
    }
    firePointer(el, "pointermove", point, mods, extra);
    fireMouse(el, "mousemove", point, mods, mouseExtra);
  }

  function focusFromPointer(el) {
    const target = closestComposed(el, isFocusable) ||
      (() => {
        const label = closestComposed(el, (n) => tagOf(n) === "label");
        return label && label.control && !isDisabled(label.control) ? label.control : null;
      })();
    const active = deepActive();
    if (target) {
      if (active !== target && !composedContains(target, active)) target.focus({ preventScroll: true });
    } else if (active && active !== document.body && active.blur) {
      commitChange(active);
      active.blur();
    }
  }

  // ---------------------------------------------------------------- caret and selection

  function caretAt(point) {
    if (!document.caretPositionFromPoint) return null;
    try {
      return document.caretPositionFromPoint(point.x, point.y);
    } catch {
      return null;
    }
  }

  function setRange(el, start, end, direction) {
    try {
      el.setSelectionRange(start, end, direction);
    } catch {
      // email, number and similar inputs do not support selection ranges.
    }
  }

  const WORD = /[\p{L}\p{N}_]/u;

  function wordBounds(text, index) {
    let at = Math.max(0, Math.min(index, text.length));
    if (!WORD.test(text[at] || "") && WORD.test(text[at - 1] || "")) at--;
    let start = at;
    let end = at;
    if (WORD.test(text[at] || "")) {
      while (start > 0 && WORD.test(text[start - 1])) start--;
      while (end < text.length && WORD.test(text[end])) end++;
    } else {
      end = Math.min(text.length, at + 1);
    }
    return [start, end];
  }

  function wordJump(text, index, forward) {
    let i = index;
    if (forward) {
      while (i < text.length && !WORD.test(text[i])) i++;
      while (i < text.length && WORD.test(text[i])) i++;
    } else {
      while (i > 0 && !WORD.test(text[i - 1])) i--;
      while (i > 0 && WORD.test(text[i - 1])) i--;
    }
    return i;
  }

  /** Emulate caret placement and word/line selection, which synthetic clicks do not do. */
  function selectAtPoint(el, point, count, extend) {
    const field = closestComposed(el, isTextControl);
    if (field) {
      const position = caretAt(point);
      const length = field.value.length;
      // When the caret position cannot be tied to the field, the caret goes to the end.
      const offset = position && position.offsetNode === field ? Math.min(position.offset, length) : length;
      if (count >= 3) {
        const start = field.value.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
        const next = field.value.indexOf("\n", offset);
        setRange(field, start, next === -1 ? length : next);
        if (field.selectionStart === null && field.select) field.select();
      } else if (count === 2) {
        setRange(field, ...wordBounds(field.value, offset));
        if (field.selectionStart === null && field.select) field.select();
      } else if (extend && field.selectionStart !== null) {
        const anchor = field.selectionStart;
        setRange(field, Math.min(anchor, offset), Math.max(anchor, offset));
      } else {
        setRange(field, offset, offset);
      }
      return;
    }
    const selection = getSelection();
    if (!selection) return;
    const position = caretAt(point);
    const node = position && position.offsetNode;
    try {
      if (count >= 3) {
        const block = closestComposed(el, (n) => !/^(inline|contents)/.test(getComputedStyle(n).display));
        if (block) selection.selectAllChildren(block);
      } else if (count === 2 && node && node.nodeType === 3) {
        const [start, end] = wordBounds(node.nodeValue, position.offset);
        selection.setBaseAndExtent(node, start, node, end);
      } else if (node && composedContains(el, node.nodeType === 1 ? node : node.parentElement)) {
        if (extend && selection.rangeCount) selection.extend(node, position.offset);
        else selection.collapse(node, position.offset);
      } else if (isRich(el)) {
        const host = editingHost(el);
        if (!host.contains(selection.anchorNode)) {
          selection.selectAllChildren(host);
          selection.collapseToEnd();
        }
      }
    } catch {
      // Selection across shadow boundaries may be refused.
    }
  }

  // ---------------------------------------------------------------- change tracking

  const dirty = new Set();

  function commitChange(el) {
    if (!dirty.delete(el)) return;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function commitAll() {
    for (const el of Array.from(dirty)) commitChange(el);
  }

  // ---------------------------------------------------------------- text editing

  function nativeSetValue(el, value) {
    const tag = tagOf(el);
    const proto = tag === "textarea" ? HTMLTextAreaElement.prototype
      : tag === "select" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    // Seen from a content script this is the untouched native setter, so frameworks that
    // wrap `value` on the element still notice the change on the next input event.
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  }

  function inputEvent(el, inputType, data) {
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType, data }));
  }

  /** Returns false when the page cancelled the edit (rich editors then apply it themselves). */
  function beforeInput(el, inputType, data) {
    return el.dispatchEvent(new InputEvent("beforeinput", {
      bubbles: true, cancelable: true, composed: true, inputType, data,
    }));
  }

  /** Run an editing command and report whether the browser actually applied it. */
  function execEdit(el, command, argument) {
    if (deepActive() !== el && !composedContains(el, deepActive())) return false;
    const before = isTextControl(el) ? el.value : el.innerHTML;
    let sawInput = false;
    const listener = () => { sawInput = true; };
    el.addEventListener("input", listener, true);
    let ok = false;
    try {
      ok = document.execCommand(command, false, argument);
    } catch {
      ok = false;
    }
    el.removeEventListener("input", listener, true);
    const after = isTextControl(el) ? el.value : el.innerHTML;
    return sawInput || (ok && before !== after);
  }

  function insertText(el, text) {
    if (el.readOnly || isDisabled(el)) return false;
    const rich = isRich(el);
    let inputType = "insertText";
    if (text === "\n") inputType = rich ? "insertParagraph" : "insertLineBreak";
    const data = text === "\n" ? null : text;
    if (!beforeInput(el, inputType, data)) return true;

    if (rich) {
      const command = text === "\n" ? "insertParagraph" : "insertText";
      if (execEdit(el, command, data)) return true;
      const selection = getSelection();
      if (!selection || !selection.rangeCount || !composedContains(el, selection.anchorNode)) {
        selection.selectAllChildren(el);
        selection.collapseToEnd();
      }
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const node = text === "\n" ? document.createElement("br") : document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      inputEvent(el, inputType, data);
      return true;
    }

    if (execEdit(el, "insertText", text)) {
      dirty.add(el);
      return true;
    }
    const value = el.value;
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    let chunk = text;
    if (el.maxLength > -1) chunk = chunk.slice(0, Math.max(0, el.maxLength - (value.length - (end - start))));
    if (!chunk) return false;
    nativeSetValue(el, value.slice(0, start) + chunk + value.slice(end));
    setRange(el, start + chunk.length, start + chunk.length);
    dirty.add(el);
    inputEvent(el, inputType, data);
    return true;
  }

  function deleteText(el, forward, byWord, toLineEdge) {
    if (el.readOnly || isDisabled(el)) return;
    const unit = toLineEdge ? (forward ? "SoftLineForward" : "SoftLineBackward")
      : byWord ? (forward ? "WordForward" : "WordBackward")
        : forward ? "ContentForward" : "ContentBackward";
    const inputType = `delete${unit}`;
    if (!beforeInput(el, inputType, null)) return;
    const command = forward ? "forwardDelete" : "delete";

    if (isRich(el)) {
      const selection = getSelection();
      if (selection && selection.isCollapsed && (byWord || toLineEdge) && selection.modify) {
        selection.modify("extend", forward ? "forward" : "backward", toLineEdge ? "lineboundary" : "word");
      }
      if (execEdit(el, command)) return;
      if (!selection || !selection.rangeCount) return;
      if (selection.isCollapsed && selection.modify) {
        selection.modify("extend", forward ? "forward" : "backward", "character");
      }
      selection.getRangeAt(0).deleteContents();
      inputEvent(el, inputType, null);
      return;
    }

    const value = el.value;
    if (el.selectionStart === null) {
      if (execEdit(el, command)) {
        dirty.add(el);
      } else if (value && !forward) {
        nativeSetValue(el, byWord || toLineEdge ? "" : value.slice(0, -1));
        dirty.add(el);
        inputEvent(el, inputType, null);
      }
      return;
    }
    let start = el.selectionStart;
    let end = el.selectionEnd;
    if (start === end) {
      if (toLineEdge) {
        if (forward) {
          const next = value.indexOf("\n", end);
          end = next === -1 ? value.length : next;
        } else {
          start = value.lastIndexOf("\n", start - 1) + 1;
        }
      } else if (byWord) {
        if (forward) end = wordJump(value, end, true);
        else start = wordJump(value, start, false);
      } else if (forward) {
        end += value.codePointAt(end) > 0xffff ? 2 : 1;
      } else {
        start -= start > 1 && value.codePointAt(start - 2) > 0xffff ? 2 : 1;
      }
    }
    start = Math.max(0, start);
    end = Math.min(value.length, end);
    if (start === end) return;
    setRange(el, start, end);
    if (!execEdit(el, command)) {
      nativeSetValue(el, value.slice(0, start) + value.slice(end));
      setRange(el, start, start);
      inputEvent(el, inputType, null);
    }
    dirty.add(el);
  }

  function selectAll(el) {
    if (el && isTextControl(el)) {
      el.select();
      return;
    }
    const selection = getSelection();
    if (!selection) return;
    selection.selectAllChildren(el && isRich(el) ? editingHost(el) : document.body);
  }

  function moveCaretInField(el, key, mods) {
    const value = el.value;
    if (el.selectionStart === null) return false;
    const backward = el.selectionDirection === "backward";
    const anchor = backward ? el.selectionEnd : el.selectionStart;
    let focus = backward ? el.selectionStart : el.selectionEnd;
    const collapsed = el.selectionStart === el.selectionEnd;
    const multiline = tagOf(el) === "textarea";
    const lineStart = (i) => value.lastIndexOf("\n", i - 1) + 1;
    const lineEnd = (i) => {
      const n = value.indexOf("\n", i);
      return n === -1 ? value.length : n;
    };
    const byWord = mods.ctrl || mods.alt;
    switch (key) {
      case "ArrowLeft":
      case "ArrowRight": {
        const forward = key === "ArrowRight";
        if (mods.meta) focus = forward ? lineEnd(focus) : lineStart(focus);
        else if (byWord) focus = wordJump(value, focus, forward);
        else if (!collapsed && !mods.shift) focus = forward ? el.selectionEnd : el.selectionStart;
        else focus += forward ? 1 : -1;
        break;
      }
      case "ArrowUp":
      case "ArrowDown": {
        const down = key === "ArrowDown";
        if (!multiline || mods.meta) {
          focus = down ? value.length : 0;
          break;
        }
        const start = lineStart(focus);
        const column = focus - start;
        if (down) {
          const end = lineEnd(focus);
          focus = end === value.length ? end : Math.min(lineEnd(end + 1), end + 1 + column);
        } else {
          focus = start === 0 ? 0 : Math.min(start - 1, lineStart(start - 1) + column);
        }
        break;
      }
      case "Home":
        focus = mods.ctrl ? 0 : lineStart(focus);
        break;
      case "End":
        focus = mods.ctrl ? value.length : lineEnd(focus);
        break;
      case "PageUp":
        focus = 0;
        break;
      case "PageDown":
        focus = value.length;
        break;
      default:
        return false;
    }
    focus = Math.max(0, Math.min(value.length, focus));
    const from = mods.shift ? anchor : focus;
    setRange(el, Math.min(from, focus), Math.max(from, focus), focus < from ? "backward" : "forward");
    return true;
  }

  function moveCaretRich(key, mods) {
    const selection = getSelection();
    if (!selection || !selection.modify) return false;
    const steps = {
      ArrowLeft: ["backward", mods.meta ? "lineboundary" : mods.ctrl || mods.alt ? "word" : "character"],
      ArrowRight: ["forward", mods.meta ? "lineboundary" : mods.ctrl || mods.alt ? "word" : "character"],
      ArrowUp: ["backward", mods.meta ? "documentboundary" : "line"],
      ArrowDown: ["forward", mods.meta ? "documentboundary" : "line"],
      Home: ["backward", mods.ctrl ? "documentboundary" : "lineboundary"],
      End: ["forward", mods.ctrl ? "documentboundary" : "lineboundary"],
    };
    const step = steps[key];
    if (!step) return false;
    selection.modify(mods.shift ? "extend" : "move", step[0], step[1]);
    return true;
  }

  // ---------------------------------------------------------------- scrolling

  function canScroll(el, dx, dy) {
    const root = el === document.scrollingElement;
    const style = getComputedStyle(el);
    const allows = (v) => (root ? v !== "hidden" && v !== "clip" : v === "auto" || v === "scroll" || v === "overlay");
    if (dy && allows(style.overflowY) && el.scrollHeight > el.clientHeight + 1) {
      if (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
    }
    if (dx && allows(style.overflowX) && el.scrollWidth > el.clientWidth + 1) {
      // scrollLeft is negative in right-to-left containers.
      const max = el.scrollWidth - el.clientWidth;
      const left = style.direction === "rtl" ? el.scrollLeft + max : el.scrollLeft;
      if (dx < 0 ? left > 0 : left < max - 1) return true;
    }
    return false;
  }

  /** Scroll the nearest ancestor that can move, else the document. */
  function scrollChain(start, dx, dy) {
    const scrolling = document.scrollingElement || document.documentElement;
    let target = closestComposed(start, (el) => el !== scrolling && el !== document.body && canScroll(el, dx, dy));
    if (!target && canScroll(scrolling, dx, dy)) target = scrolling;
    if (!target && document.body && canScroll(document.body, dx, dy)) target = document.body;
    if (!target) return false;
    const before = [target.scrollLeft, target.scrollTop];
    target.scrollBy({ left: dx, top: dy, behavior: "instant" });
    return target.scrollLeft !== before[0] || target.scrollTop !== before[1];
  }

  // ---------------------------------------------------------------- forms and focus order

  const SUBMIT_BUTTON = "button:not([type]), button[type=submit], input[type=submit], input[type=image]";
  const BLOCKS_SUBMIT = new Set([
    "text", "search", "url", "tel", "email", "password", "date", "month", "week", "time",
    "datetime-local", "number",
  ]);

  /** HTML implicit submission: press the default button, or submit a one-field form. */
  function implicitSubmit(input) {
    const form = input.form;
    if (!form) return;
    const root = form.getRootNode();
    const candidates = Array.from(root.querySelectorAll("button, input")).filter((el) => el.form === form);
    const button = candidates.find((el) => el.matches(SUBMIT_BUTTON));
    if (button) {
      if (!isDisabled(button)) {
        const c = rectCentre(button);
        fireMouse(button, "click", c);
      }
      return;
    }
    const blocking = candidates.filter((el) => tagOf(el) === "input" && BLOCKS_SUBMIT.has(typeOf(el)));
    if (blocking.length <= 1) form.requestSubmit();
  }

  function tabOrder() {
    const found = [];
    const walk = (el, level) => {
      if (level > 400) return;
      if (ax.isOwnOverlay(el)) return;
      // An editing host reports tabIndex -1 without being excluded from the Tab order.
      const reachable = el.tabIndex >= 0 || (!el.hasAttribute("tabindex") && isRich(el) && editingHost(el) === el);
      if (isFocusable(el) && reachable && ax.isVisible(el) && !el.closest("[inert]")) found.push(el);
      for (const child of ax.composedChildren(el)) walk(child, level + 1);
    };
    walk(document.documentElement, 0);
    const radios = found.filter((el) => {
      if (tagOf(el) !== "input" || typeOf(el) !== "radio" || !el.name || el.checked) return true;
      return !found.some((o) => o !== el && o.name === el.name && o.form === el.form && o.checked);
    });
    const positive = radios.filter((el) => el.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex);
    return positive.concat(radios.filter((el) => el.tabIndex <= 0));
  }

  function moveFocus(backwards) {
    const order = tabOrder();
    if (!order.length) return;
    const current = deepActive();
    let index = order.indexOf(current);
    if (index === -1) index = backwards ? 0 : -1;
    const next = order[(index + (backwards ? -1 : 1) + order.length) % order.length];
    if (current) commitChange(current);
    next.focus();
    scrollIfHidden(next);
    if (tagOf(next) === "input" && isTextControl(next)) next.select();
  }

  function scrollIfHidden(el) {
    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) {
      el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    }
  }

  function fireValueEvents(el) {
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function stepControl(el, key) {
    const tag = tagOf(el);
    const forward = key === "ArrowDown" || key === "ArrowRight";
    const arrow = key.startsWith("Arrow");
    if (tag === "select") {
      let index = el.selectedIndex;
      if (arrow) index += forward ? 1 : -1;
      else if (key === "Home") index = 0;
      else if (key === "End") index = el.options.length - 1;
      else return false;
      index = Math.max(0, Math.min(el.options.length - 1, index));
      if (index !== el.selectedIndex) {
        el.selectedIndex = index;
        fireValueEvents(el);
      }
      return true;
    }
    if (tag === "input" && typeOf(el) === "range" && !isDisabled(el)) {
      const before = el.value;
      if (arrow) {
        if (key === "ArrowUp" || key === "ArrowRight") el.stepUp();
        else el.stepDown();
      } else if (key === "Home") nativeSetValue(el, el.min || "0");
      else if (key === "End") nativeSetValue(el, el.max || "100");
      else return false;
      if (el.value !== before) fireValueEvents(el);
      return true;
    }
    if (tag === "input" && typeOf(el) === "radio" && arrow) {
      const root = el.form || el.getRootNode();
      const group = Array.from(root.querySelectorAll("input[type=radio]"))
        .filter((o) => o.name === el.name && o.form === el.form && !isDisabled(o));
      const next = group[(group.indexOf(el) + (forward ? 1 : -1) + group.length) % group.length];
      if (next && next !== el) {
        next.focus();
        fireMouse(next, "click", rectCentre(next));
      }
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- keyboard

  function keyEvent(el, name, stroke, mods) {
    const printable = stroke.key.length === 1;
    const charCode = name === "keypress" ? (stroke.key === "Enter" ? 13 : stroke.key.codePointAt(0)) : 0;
    const keyCode = name === "keypress" ? charCode : stroke.keyCode || 0;
    return el.dispatchEvent(makeEvent(KeyboardEvent, name, {
      key: stroke.key,
      code: stroke.code || "",
      location: stroke.location || 0,
      keyCode,
      which: keyCode,
      charCode: printable || name === "keypress" ? charCode : 0,
      ctrlKey: !!mods.ctrl,
      shiftKey: !!mods.shift,
      altKey: !!mods.alt,
      metaKey: !!mods.meta,
      bubbles: true,
      cancelable: true,
      composed: true,
    }));
  }

  const MODIFIER_KEYS = [
    ["ctrl", "Control", "ControlLeft", 17],
    ["alt", "Alt", "AltLeft", 18],
    ["meta", "Meta", "MetaLeft", 224],
    ["shift", "Shift", "ShiftLeft", 16],
  ];

  const keyTarget = () => deepActive() || document.body || document.documentElement;

  function activate(el) {
    fireMouse(el, "click", rectCentre(el), {}, { detail: 0 });
  }

  /** Emulate what the browser would do for a trusted key press. */
  function defaultKeyAction(el, stroke, mods, notes) {
    const key = stroke.key;
    const accel = mods.ctrl || mods.meta;
    const editable = isEditable(el);
    const tag = tagOf(el);

    if (accel && !mods.alt) {
      switch (key.toLowerCase()) {
        case "a":
          selectAll(el);
          return;
        case "z":
        case "y":
          if (editable) {
            execEdit(el, key.toLowerCase() === "y" || mods.shift ? "redo" : "undo");
            return;
          }
          break;
        case "c":
        case "x":
        case "v":
          notes.add("Clipboard shortcuts cannot be performed by synthetic input; use 'type' or form_input instead.");
          return;
        default:
          break;
      }
    }

    if (key === "Tab" && !accel && !mods.alt) {
      moveFocus(mods.shift);
      return;
    }
    if (key === "Enter") {
      if (tag === "textarea" && !accel) insertText(el, "\n");
      else if (isRich(el) && !accel) {
        if (mods.shift) {
          if (beforeInput(el, "insertLineBreak", null)) execEdit(el, "insertLineBreak");
        } else {
          insertText(el, "\n");
        }
      } else if (tag === "input" && !["button", "submit", "reset", "image", "checkbox", "radio", "file"].includes(typeOf(el))) {
        commitChange(el);
        implicitSubmit(el);
      } else if (tag === "button" || tag === "summary" || (tag === "a" && el.hasAttribute("href")) ||
        (tag === "input" && ["button", "submit", "reset", "image"].includes(typeOf(el)))) {
        activate(el);
      }
      return;
    }
    if (key === "Escape") {
      const dialog = closestComposed(el, (n) => tagOf(n) === "dialog" && n.open) ||
        document.querySelector("dialog:modal");
      if (dialog && dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
      return;
    }
    if (key === "Backspace" || key === "Delete") {
      if (editable) deleteText(el, key === "Delete", mods.ctrl || mods.alt, mods.meta);
      return;
    }
    if (/^(Arrow|Home$|End$|Page)/.test(key)) {
      if (isTextControl(el) && moveCaretInField(el, key, mods)) return;
      if (isRich(el) && moveCaretRich(key, mods)) return;
      if (stepControl(el, key)) return;
      const page = innerHeight * 0.9;
      const deltas = {
        ArrowUp: [0, -LINE_PX], ArrowDown: [0, LINE_PX], ArrowLeft: [-LINE_PX, 0], ArrowRight: [LINE_PX, 0],
        PageUp: [0, -page], PageDown: [0, page], Home: [0, -1e7], End: [0, 1e7],
      };
      if (deltas[key]) scrollChain(el, ...deltas[key]);
      return;
    }
    if (key.length === 1 && !accel) {
      if (editable) insertText(el, key);
      else if (key === " " && !isClickableBySpace(el)) {
        scrollChain(el, 0, (mods.shift ? -1 : 1) * innerHeight * 0.9);
      }
    }
  }

  function isClickableBySpace(el) {
    const tag = tagOf(el);
    return tag === "button" || tag === "summary" ||
      (tag === "input" && ["button", "submit", "reset", "checkbox", "radio", "image"].includes(typeOf(el)));
  }

  function pressStroke(stroke, notes) {
    const mods = { ctrl: !!stroke.ctrl, shift: !!stroke.shift, alt: !!stroke.alt, meta: !!stroke.meta };
    const held = {};
    for (const [flag, key, code, keyCode] of MODIFIER_KEYS) {
      if (!mods[flag]) continue;
      held[flag] = true;
      keyEvent(keyTarget(), "keydown", { key, code, keyCode, location: 1 }, held);
    }
    const target = keyTarget();
    const proceed = keyEvent(target, "keydown", stroke, mods);
    if (proceed) {
      let pressed = true;
      if (!mods.ctrl && !mods.meta && (stroke.key.length === 1 || stroke.key === "Enter")) {
        pressed = keyEvent(target, "keypress", stroke, mods);
      }
      // A keydown handler may have moved focus (segmented inputs, autocompletes).
      if (pressed) defaultKeyAction(keyTarget(), stroke, mods, notes);
    }
    const upTarget = keyTarget();
    const upProceed = keyEvent(upTarget, "keyup", stroke, mods);
    if (proceed && upProceed && stroke.key === " " && isClickableBySpace(upTarget)) activate(upTarget);
    for (const [flag, key, code, keyCode] of [...MODIFIER_KEYS].reverse()) {
      if (!held[flag]) continue;
      delete held[flag];
      keyEvent(keyTarget(), "keyup", { key, code, keyCode, location: 1 }, held);
    }
  }

  /** If focus sits in a child frame, tell the background to continue there. */
  function focusRedirect() {
    const active = deepActive();
    const tag = tagOf(active);
    if (tag !== "iframe" && tag !== "frame") return null;
    const frameId = ax.frameIdOf(active);
    return frameId === null ? null : { frameId };
  }

  const abortedOps = new Set();

  /** A real turn of the event loop, so an abort message can arrive, also in hidden tabs. */
  const yieldToMessages = () => new Promise((resolve) => {
    if (document.visibilityState === "visible") {
      setTimeout(resolve, 0);
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    channel.port2.postMessage(0);
  });

  async function runStrokes(strokes, opId, expectKey) {
    const notes = new Set();
    let wasEditable = false;
    let sensitive = false;
    let done = 0;
    if (expectKey && keyOf(deepActive()) !== expectKey) {
      throw new PageError(
        "Keyboard focus moved after permission was given, so nothing was typed. Click the field again.",
        "page.replaced");
    }
    for (const stroke of strokes) {
      if (opId && abortedOps.has(opId)) break;
      const redirect = focusRedirect();
      if (redirect) return { redirect, done, notes: [...notes], wasEditable, sensitive };
      const target = keyTarget();
      if (isEditable(target)) wasEditable = true;
      if (ax.isSensitive(target)) sensitive = true;
      if (stroke.insert !== undefined) {
        if (isEditable(target)) insertText(target, stroke.insert);
      } else {
        pressStroke(stroke, notes);
      }
      done++;
      if (done % 8 === 0) await yieldToMessages();
    }
    commitAll();
    return { done, notes: [...notes], wasEditable, sensitive };
  }

  // ---------------------------------------------------------------- mouse commands

  function clickNotes(el) {
    const notes = [];
    const select = closestComposed(el, (n) => tagOf(n) === "select");
    if (select) notes.push(`This is a dropdown; its native menu cannot be opened. Use form_input with ${ax.refFor(select)}.`);
    const file = closestComposed(el, (n) => tagOf(n) === "input" && typeOf(n) === "file") ||
      closestComposed(el, (n) => tagOf(n) === "label" && n.control && n.control.type === "file")?.control;
    if (file) notes.push(`This opens a file picker, which synthetic clicks cannot do. Use file_upload with ${ax.refFor(file)}.`);
    const link = closestComposed(el, (n) => tagOf(n) === "a" && n.hasAttribute("href"));
    if (link && link.target === "_blank" && /^https?:/.test(link.href)) {
      notes.push(`This link opens a new tab, which Firefox may block for synthetic clicks. If nothing opened, navigate to ${link.href.slice(0, 300)}`);
    }
    return notes;
  }

  function setRangeFromPoint(el, point) {
    if (tagOf(el) !== "input" || typeOf(el) !== "range" || isDisabled(el)) return false;
    const r = el.getBoundingClientRect();
    const vertical = r.height > r.width;
    let ratio = vertical ? (r.bottom - point.y) / r.height : (point.x - r.left) / r.width;
    if (!vertical && getComputedStyle(el).direction === "rtl") ratio = 1 - ratio;
    const min = Number(el.min || 0);
    const max = Number(el.max || 100);
    const before = el.value;
    nativeSetValue(el, String(min + Math.max(0, Math.min(1, ratio)) * (max - min)));
    if (el.value === before) return false;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }

  async function click(msg) {
    const found = resolveTarget(msg);
    assertSameTarget(msg, found);
    if (found.redirect) return { redirect: found.redirect };
    const mods = msg.modifiers || {};
    const right = msg.button === "right";
    const count = msg.count || 1;
    const point = { x: found.x, y: found.y };
    let el = found.el;
    const notes = clickNotes(el);
    if (found.covered) {
      notes.push(`The element is covered by ${found.covered}; the click was sent to the referenced element anyway.`);
    }
    const description = describeElement(el);
    moveTo(el, point, mods);

    for (let n = 1; n <= count; n++) {
      if (n > 1) await pause(100);
      if (!el.isConnected) el = deepElementFromPoint(point.x, point.y) || document.body;
      const button = right ? 2 : 0;
      const down = { button, buttons: right ? 2 : 1 };
      const disabled = !!closestComposed(el, isDisabled);
      // Cancelling pointerdown suppresses the compatibility mouse events.
      const compat = firePointer(el, "pointerdown", point, mods, down);
      let allowDefault = compat;
      if (compat) allowDefault = fireMouse(el, "mousedown", point, mods, { ...down, detail: n });
      if (allowDefault) {
        focusFromPointer(el);
        if (!right) selectAtPoint(el, point, n, mods.shift && n === 1);
      }
      if (right) fireMouse(el, "contextmenu", point, mods, down);
      await pause(12);
      let upTarget = el;
      if (!el.isConnected) upTarget = deepElementFromPoint(point.x, point.y) || document.body;
      firePointer(upTarget, "pointerup", point, mods, { button, buttons: 0 });
      if (compat) fireMouse(upTarget, "mouseup", point, mods, { button, detail: n });
      if (disabled) {
        notes.push("The element is disabled.");
        break;
      }
      if (right) {
        fireMouse(upTarget, "auxclick", point, mods, { button, detail: n });
      } else {
        if (setRangeFromPoint(upTarget, point)) upTarget.dispatchEvent(new Event("change", { bubbles: true }));
        // A dispatched MouseEvent "click" runs activation behaviour (links, buttons, checkboxes).
        fireMouse(upTarget, "click", point, mods, { detail: n });
        if (n === 2) fireMouse(upTarget, "dblclick", point, mods, { detail: n });
      }
    }
    return { x: point.x, y: point.y, target: description, notes };
  }

  function hover(msg) {
    const found = resolveTarget(msg);
    if (found.redirect) return { redirect: found.redirect };
    moveTo(found.el, found, msg.modifiers || {});
    return { x: found.x, y: found.y, target: describeElement(found.el) };
  }

  async function drag(msg) {
    const start = { x: msg.startX, y: msg.startY };
    const end = { x: msg.x, y: msg.y };
    const found = resolveTarget(start);
    assertSameTarget({ expectKey: msg.expectKey }, found);
    if (found.redirect) {
      return {
        redirect: found.redirect,
        offset: { x: start.x - found.redirect.x, y: start.y - found.redirect.y },
      };
    }
    const mods = msg.modifiers || {};
    const source = found.el;
    const draggable = closestComposed(source, (n) => n.draggable === true);
    const isSlider = tagOf(source) === "input" && typeOf(source) === "range";
    const down = { button: 0, buttons: 1 };
    moveTo(source, start, mods);
    const compat = firePointer(source, "pointerdown", start, mods, down);
    const allowDefault = compat && fireMouse(source, "mousedown", start, mods, { ...down, detail: 1 });
    if (allowDefault) {
      focusFromPointer(source);
      selectAtPoint(source, start, 1, false);
    }

    let transfer = null;
    const dragEvent = (target, name, point) => target.dispatchEvent(makeEvent(DragEvent, name, {
      ...mouseInit(point, mods, down), dataTransfer: transfer,
    }));
    if (draggable && allowDefault) {
      transfer = new DataTransfer();
      if (!dragEvent(draggable, "dragstart", start)) transfer = null;
      else firePointer(draggable, "pointercancel", start, mods, { buttons: 0 });
    }

    let over = null;
    let accepted = false;
    for (let i = 1; i <= 5; i++) {
      const point = {
        x: start.x + ((end.x - start.x) * i) / 5,
        y: start.y + ((end.y - start.y) * i) / 5,
      };
      const under = deepElementFromPoint(point.x, point.y) || source;
      if (transfer) {
        dragEvent(draggable, "drag", point);
        if (under !== over) {
          dragEvent(under, "dragenter", point);
          if (over) dragEvent(over, "dragleave", point);
          over = under;
        }
        accepted = !dragEvent(under, "dragover", point);
      } else {
        // Touch-like capture: handlers on the source keep receiving moves outside it.
        const moveTarget = isSlider ? source : under;
        moveTo(moveTarget, point, mods, 1);
        if (isSlider) setRangeFromPoint(source, point);
      }
      await pause(16);
    }

    const endTarget = deepElementFromPoint(end.x, end.y) || source;
    if (transfer) {
      if (accepted) dragEvent(endTarget, "drop", end);
      else dragEvent(endTarget, "dragleave", end);
      dragEvent(draggable, "dragend", end);
    } else {
      firePointer(endTarget, "pointerup", end, mods, { button: 0 });
      fireMouse(endTarget, "mouseup", end, mods, { button: 0, detail: 1 });
      if (isSlider) source.dispatchEvent(new Event("change", { bubbles: true }));
      else {
        if (allowDefault && !isTextControl(source)) selectDragged(start, end);
        if (endTarget === source) fireMouse(source, "click", end, mods, { detail: 1 });
      }
    }
    return { x: end.x, y: end.y, html5: !!transfer, accepted };
  }

  function selectDragged(start, end) {
    const a = caretAt(start);
    const b = caretAt(end);
    const selection = getSelection();
    if (!a || !b || !selection || !a.offsetNode || !b.offsetNode) return;
    if (a.offsetNode.nodeType !== 3 || b.offsetNode.nodeType !== 3) return;
    try {
      selection.setBaseAndExtent(a.offsetNode, a.offset, b.offsetNode, b.offset);
    } catch {
      // Cross-tree selection is not allowed.
    }
  }

  async function scroll(msg) {
    // fromFrame: a child frame could not scroll further, so continue around its element.
    let el = null;
    let point = { x: msg.x, y: msg.y };
    if (msg.fromFrame !== undefined) {
      el = findFrameElement(msg.fromFrame);
      if (el) point = rectCentre(el);
      el = el && ax.composedParent(el);
    }
    if (!el) {
      el = deepElementFromPoint(point.x, point.y) || document.scrollingElement || document.documentElement;
      const redirect = msg.fromFrame === undefined ? frameRedirect(el, point.x, point.y) : null;
      if (redirect) return { redirect };
    }
    const dx = msg.dx || 0;
    const dy = msg.dy || 0;
    if (msg.fromFrame === undefined) {
      const wheel = makeEvent(WheelEvent, "wheel", {
        ...mouseInit(point, {}, {}), deltaX: dx, deltaY: dy, deltaMode: 0,
      });
      // A cancelled wheel means the page scrolls or zooms by itself.
      if (!el.dispatchEvent(wheel)) return { moved: true, handledByPage: true };
    }
    const moved = scrollChain(el, dx, dy);
    await pause(200);
    return { moved };
  }

  // ---------------------------------------------------------------- frames

  function findFrameElement(frameId, root = document, level = 0) {
    if (level > 20) return null;
    for (const el of root.querySelectorAll("*")) {
      const tag = tagOf(el);
      if ((tag === "iframe" || tag === "frame") && ax.frameIdOf(el) === frameId) return el;
      const shadow = ax.shadowRootOf(el);
      if (shadow) {
        const inner = findFrameElement(frameId, shadow, level + 1);
        if (inner) return inner;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- form values

  const REDACTION = "[redacted]";
  const FREE_VALUE_TYPES = new Set(["date", "time", "datetime-local", "month", "week", "color"]);

  function setValue(msg) {
    const el = requireRef(msg.ref);
    assertSameTarget(msg, { el });
    const value = msg.value;
    const sensitive = ax.isSensitive(el);
    const show = (v) => (sensitive ? REDACTION : v);
    const tag = tagOf(el);
    const type = tag === "input" ? typeOf(el) : "";
    const role = el.getAttribute("role") || "";
    const result = (elementType, previous, next, message) => ({
      success: true, action: "form_input", ref: msg.ref, element_type: elementType,
      previous_value: show(previous), new_value: show(next), message,
    });
    const asBoolean = () => {
      if (typeof value === "boolean") return value;
      if (value === "true" || value === "false") return value === "true";
      throw new PageError("A checkbox or switch needs a boolean value.", "element.bad_value");
    };
    if (isDisabled(el)) throw new PageError("The element is disabled.", "element.disabled");
    if (el.readOnly && (tag === "input" || tag === "textarea")) {
      throw new PageError("The element is read-only.", "element.read_only");
    }
    scrollToCentre(el, "instant");

    if (tag === "select") {
      const options = Array.from(el.options);
      const wanted = String(value);
      const norm = (s) => String(s).replace(/\s+/g, " ").trim().toLowerCase();
      const option = options.find((o) => o.value === wanted) ||
        options.find((o) => o.textContent.trim() === wanted.trim()) ||
        options.find((o) => norm(o.textContent) === norm(wanted));
      if (!option) {
        const list = sensitive ? REDACTION
          : options.slice(0, 100).map((o) => `"${ax.clean(o.textContent)}" (value "${ax.clean(o.value)}")`).join(", ");
        throw new PageError(`No option matches ${show(JSON.stringify(wanted))}. Available options: ${list}`, "element.no_such_option");
      }
      if (isDisabled(option)) throw new PageError("That option is disabled.", "element.disabled");
      const previous = el.value;
      el.focus({ preventScroll: true });
      if (el.multiple) option.selected = true;
      else el.selectedIndex = option.index;
      fireValueEvents(el);
      return result("select", previous, el.value, `Selected "${show(ax.clean(option.textContent))}".`);
    }

    if (type === "checkbox" || ((role === "checkbox" || role === "switch") && tag !== "input")) {
      const wanted = asBoolean();
      const read = () => (tag === "input" ? el.checked : el.getAttribute("aria-checked") === "true");
      const previous = read();
      el.focus({ preventScroll: true });
      if (previous !== wanted) {
        fireMouse(el, "click", rectCentre(el));
        if (tag === "input" && el.checked !== wanted) {
          el.checked = wanted;
          fireValueEvents(el);
        }
      }
      if (read() !== wanted) throw new PageError("The page did not accept the new checkbox state.", "element.value_rejected");
      return result(tag === "input" ? "checkbox" : role, previous, wanted, `Checkbox is now ${wanted ? "checked" : "unchecked"}.`);
    }

    if (type === "radio" || (role === "radio" && tag !== "input")) {
      const read = () => (tag === "input" ? el.checked : el.getAttribute("aria-checked") === "true");
      const previous = read();
      el.focus({ preventScroll: true });
      if (!previous) fireMouse(el, "click", rectCentre(el));
      if (!read()) throw new PageError("The page did not select the radio button.", "element.value_rejected");
      return result("radio", previous, true, "Radio button selected.");
    }

    if (type === "file") {
      throw new PageError("File inputs cannot be set with form_input; use file_upload or upload_image.", "element.unsupported");
    }
    if (["button", "submit", "reset", "image"].includes(type)) {
      throw new PageError("Buttons have no settable value; click them instead.", "element.unsupported");
    }

    const text = String(value);
    if (tag === "input" || tag === "textarea") {
      if (type === "range" || type === "number") {
        if (!(type === "number" && text === "") && (text.trim() === "" || !Number.isFinite(Number(text)))) {
          throw new PageError(`A ${type} field needs a numeric value.`, "element.bad_value");
        }
      }
      const previous = el.value;
      el.focus({ preventScroll: true });
      nativeSetValue(el, text);
      if (FREE_VALUE_TYPES.has(type) && text !== "" && el.value === "") {
        nativeSetValue(el, previous);
        throw new PageError(`The ${type} field rejected that format.`, "element.bad_value");
      }
      if (isTextControl(el)) setRange(el, el.value.length, el.value.length);
      fireValueEvents(el);
      dirty.delete(el);
      const extra = type === "range" ? ` (min ${el.min || 0}, max ${el.max || 100})` : "";
      const adjusted = el.value !== text ? " The field adjusted the value." : "";
      return result(type || tag, previous, el.value, `Value set${extra}.${adjusted}`);
    }

    if (isRich(el)) {
      const previous = el.innerText;
      el.focus({ preventScroll: true });
      selectAll(el);
      if (text === "") {
        deleteText(el, false, false, false);
      } else {
        const parts = text.split("\n");
        parts.forEach((part, i) => {
          if (i > 0) insertText(el, "\n");
          if (part) insertText(el, part);
        });
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return result("contenteditable", previous.slice(0, 500), el.innerText.slice(0, 500), "Text replaced.");
    }

    throw new PageError(`Elements of type "${tag}" cannot be set with form_input.`, "element.unsupported");
  }

  // ---------------------------------------------------------------- files

  function decodeBytes(data) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function decodeFile(file) {
    return new File([decodeBytes(file.data)], file.name, { type: file.mimeType || "application/octet-stream" });
  }

  /**
   * Fire dragenter, dragover and drop carrying files. Gecko hides DataTransfer items added
   * by a content script from the page, so the files, the transfer and the events are all
   * created in the page's own realm. Returns whether the page handled the drag.
   */
  function dropFiles(target, point, files) {
    const page = window.wrappedJSObject;
    const transfer = new page.DataTransfer();
    for (const file of files) {
      const parts = new page.Array();
      parts.push(cloneInto(decodeBytes(file.data), window));
      const options = cloneInto({ type: file.mimeType || "application/octet-stream" }, window);
      transfer.items.add(new page.File(parts, file.name, options));
    }
    const fire = (name) => {
      const init = cloneInto(mouseInit(point, {}, {}), window);
      init.dataTransfer = transfer;
      return target.wrappedJSObject.dispatchEvent(new page.DragEvent(name, init));
    };
    fire("dragenter");
    const overCancelled = !fire("dragover");
    const dropCancelled = !fire("drop");
    return overCancelled || dropCancelled;
  }

  function fileInputFor(el) {
    const isFile = (n) => n && tagOf(n) === "input" && typeOf(n) === "file";
    if (isFile(el)) return el;
    const label = closestComposed(el, (n) => tagOf(n) === "label");
    if (label && isFile(label.control)) return label.control;
    return null;
  }

  function setFiles(msg) {
    let found;
    if (msg.ref) {
      const el = requireRef(msg.ref);
      found = { el };
      assertSameTarget(msg, found);
    } else {
      found = resolveTarget(msg);
      assertSameTarget(msg, found);
      if (found.redirect) return { redirect: found.redirect };
    }
    const input = fileInputFor(found.el);
    if (!input && msg.inputOnly) {
      throw new PageError("The target is not a file input. Use find or read_page to locate the file input.", "upload.not_file_input");
    }
    if (input) {
      if (isDisabled(input)) throw new PageError("The file input is disabled.", "element.disabled");
      if (!input.multiple && msg.files.length > 1) {
        throw new PageError("This file input accepts only one file.", "upload.too_many_files");
      }
      const transfer = new DataTransfer();
      for (const file of msg.files) transfer.items.add(decodeFile(file));
      input.files = transfer.files;
      fireValueEvents(input);
      input.dispatchEvent(new CustomEvent("filechange", { bubbles: true }));
      return { mode: "input" };
    }

    const el = found.el;
    if (msg.ref) scrollToCentre(el);
    const point = msg.ref ? rectCentre(el) : { x: found.x, y: found.y };
    const target = (point.width === 0 ? null : deepElementFromPoint(point.x, point.y)) || el;
    const dropTarget = composedContains(el, target) ? target : el;
    const accepted = dropFiles(dropTarget, point, msg.files);
    return { mode: "drop", accepted, x: point.x, y: point.y, target: describeElement(dropTarget) };
  }

  // ---------------------------------------------------------------- dispatch

  const COMMANDS = {
    ping: () => ({}),
    doc: () => ({
      docId: ax.docId, href: location.href, timeOrigin: performance.timeOrigin,
      origin: String(window.origin),
    }),
    /** Whether a blank document is really empty, and whose origin it carries. */
    blankInfo: () => {
      const body = document.body;
      return {
        docId: ax.docId,
        origin: String(window.origin),
        empty: !body || (!body.childElementCount && !body.textContent.trim() &&
          !ax.shadowRootOf(body)),
      };
    },
    probe,
    focusKey: () => ({ key: keyOf(deepActive()), redirect: focusRedirect() }),
    /** False only when the frame element certainly shows no pixels in this viewport. */
    frameVisible: (msg) => {
      const el = findFrameElement(msg.childFrameId);
      if (!el) return { visible: true };
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const outside = r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight;
      return {
        visible: !(r.width < 1 || r.height < 1 || outside ||
          style.display === "none" || style.visibility === "hidden"),
      };
    },
    abort: (msg) => {
      abortedOps.add(String(msg.opId));
      return {};
    },
    viewport: () => ({
      width: innerWidth, height: innerHeight, scrollX, scrollY, devicePixelRatio,
    }),
    tree: (msg) => ax.generate(msg.options),
    text: () => ax.pageText(),
    /** Where an element is, without scrolling or touching it. */
    peek: (msg) => {
      const el = requireRef(msg.ref);
      const c = rectCentre(el);
      return {
        x: c.x, y: c.y,
        inViewport: c.width > 0 && c.x >= 0 && c.y >= 0 && c.x < innerWidth && c.y < innerHeight,
        sensitive: ax.isSensitive(el),
      };
    },
    focusInfo: () => {
      const redirect = focusRedirect();
      if (redirect) return { redirect };
      const el = deepActive();
      return { editable: isEditable(el), sensitive: !!el && ax.isSensitive(el), origin: location.origin };
    },
    frameOffset: (msg) => {
      const el = findFrameElement(msg.childFrameId);
      return el ? contentOrigin(el) : { x: 0, y: 0, missing: true };
    },
    scrollTo: (msg) => {
      const el = requireRef(msg.ref);
      scrollToCentre(el);
      return { target: describeElement(el) };
    },
    click,
    hover,
    drag,
    scroll,
    keys: (msg) => runStrokes(msg.strokes, msg.opId, msg.expectKey),
    setValue,
    files: setFiles,
  };

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || msg.ns !== "page") return undefined;
    // Only the extension's background (which has no sender.tab) may drive the page.
    if (!sender || sender.id !== browser.runtime.id || sender.tab) return undefined;
    const command = Object.prototype.hasOwnProperty.call(COMMANDS, msg.cmd) ? COMMANDS[msg.cmd] : null;
    return (async () => {
      try {
        if (!command) throw new PageError(`Unknown page command ${msg.cmd}.`, "page.unknown_command");
        if (msg.expectDoc && msg.expectDoc !== ax.docId) {
          throw new PageError(
            "The page was replaced after permission was checked, so nothing was done.", "page.replaced");
        }
        return { ok: true, result: await command(msg) };
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error), code: (error && error.code) || "page.failed" };
      }
    })();
  });
})();
