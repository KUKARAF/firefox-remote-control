// SPDX-License-Identifier: AGPL-3.0-or-later
// The page-reading layer: element references, roles (after W3C HTML-AAM and WAI-ARIA),
// names (after the Accessible Name and Description Computation), the page tree used by
// read_page and find, and the readable text used by get_page_text. Classic content script,
// loaded after sensitive-rules.js; page-actions.js reaches it as globalThis.__rcfA11y.
//
// Tree line format, one element or run of text per line, one space of indent per level:
//     <ref> <role> ["name"] [key="page value"] [key=number] [flag] ...
// Every string that comes from the page is cleaned and written as a JSON string, so a page
// can neither start a line nor pose as a reference, a role or a flag.
(() => {
  "use strict";
  if (globalThis.__rcfA11y) return;

  const rules = globalThis.__rcRecorderRules;

  const LIMITS = {
    name: 160,
    value: 200,
    url: 200,
    text: 600, // one text line of the tree
    focusedText: 6000, // text lines when one element was asked for
    options: 40, // listed options of one <select>
    lines: 10000,
    treeChars: 3e6,
    visits: 120000, // elements looked at in one walk
    nesting: 400, // DOM levels, which also bounds recursion
    nameNodes: 1500, // nodes read to compute one name
    nameChars: 1000,
    pageText: 1e6,
  };

  // ================================================================ strings

  // Line breaks and other controls become spaces. Invisible format characters (direction
  // overrides, tag characters) and private-use icon glyphs are dropped; the two joiners
  // that ordinary writing needs are kept.
  const CONTROLS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
  const INVISIBLE = /(?![\u200C\u200D])[\p{Cf}\p{Co}]/gu;

  function truncate(text, max) {
    if (text.length <= max) return text;
    // Never leave half of a surrogate pair behind.
    return `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}...`;
  }

  /** One tidy line of at most `max` characters (plus an ellipsis). */
  function clean(text, max = LIMITS.name) {
    let raw = String(text ?? "");
    // Bound the work on huge strings before any pattern runs over them.
    if (raw.length > max * 4 + 1000) raw = raw.slice(0, max * 4 + 1000);
    return truncate(raw.replace(CONTROLS, " ").replace(INVISIBLE, "").replace(/\s+/g, " ").trim(), max);
  }

  const quote = (text, max) => JSON.stringify(clean(text, max));

  // ================================================================ composed DOM

  const OVERLAY_ATTRIBUTE = "data-rcff-indicator";
  const isElement = (node) => !!node && node.nodeType === 1;
  const tagOf = (el) => String((el && el.localName) || "").toLowerCase();
  const attr = (el, name) => (el.getAttribute ? el.getAttribute(name) : null);
  const hasAttr = (el, name) => !!el.hasAttribute && el.hasAttribute(name);
  const isOverlayHost = (el) => isElement(el) && hasAttr(el, OVERLAY_ATTRIBUTE);

  // The elements that may host a shadow tree (DOM standard, attachShadow). Asking only
  // these keeps the browser's own internal trees (video controls and so on) out of reach.
  const SHADOW_HOSTS = new Set([
    "article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6",
    "header", "main", "nav", "p", "section", "span",
  ]);

  const watched = new WeakSet();

  function shadowRootOf(el) {
    if (!isElement(el) || isOverlayHost(el)) return null;
    const tag = tagOf(el);
    if (!SHADOW_HOSTS.has(tag) && !tag.includes("-")) return null;
    // openOrClosedShadowRoot is Firefox's way for extensions to see closed roots.
    const root = el.openOrClosedShadowRoot || el.shadowRoot || null;
    if (root) watch(root);
    return root;
  }

  function composedParent(node) {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    const parent = node.parentNode;
    if (!parent) return null;
    if (parent.nodeType === 11) return parent.host || null;
    return isElement(parent) ? parent : null;
  }

  /** Child nodes as rendered: shadow trees replace children, slots show what they hold. */
  function composedChildNodes(el) {
    if (isOverlayHost(el)) return [];
    const shadow = shadowRootOf(el);
    if (shadow) return shadow.childNodes;
    if (tagOf(el) === "slot" && el.assignedNodes) {
      const assigned = el.assignedNodes();
      if (assigned.length) return assigned;
    }
    return el.childNodes;
  }

  function composedChildren(el) {
    return Array.from(composedChildNodes(el)).filter((n) => isElement(n) && !isOverlayHost(n));
  }

  function isOwnOverlay(el) {
    for (let node = el; node; node = composedParent(node)) {
      if (isOverlayHost(node)) return true;
    }
    return false;
  }

  function closestAncestor(el, predicate) {
    let node = composedParent(el);
    for (let i = 0; node && i < LIMITS.nesting; i++, node = composedParent(node)) {
      if (predicate(node)) return node;
    }
    return null;
  }

  /** The element with this id in the same tree as `el` (id references stay in one tree). */
  function byId(el, id) {
    const root = el.getRootNode ? el.getRootNode() : null;
    const found = root && root.getElementById ? root.getElementById(id) : null;
    return found && !isOwnOverlay(found) ? found : null;
  }

  function idRefs(el, attribute) {
    const ids = (attr(el, attribute) || "").split(/\s+/).filter(Boolean).slice(0, 20);
    return ids.map((id) => byId(el, id)).filter(Boolean);
  }

  // ================================================================ references

  // Numbering starts at a random multiple of 1000 in each document, so a reference kept
  // from an earlier document is unknown here instead of naming some other element.
  const randomWords = crypto.getRandomValues(new Uint32Array(5));
  let nextRef = (1 + (randomWords[0] % 900000)) * 1000;
  const docId = Array.from(randomWords.slice(1), (n) => n.toString(16).padStart(8, "0")).join("");
  const refOfElement = new WeakMap();
  const elementOfRef = new Map();

  function refFor(el) {
    let ref = refOfElement.get(el);
    if (!ref) {
      ref = `ref_${++nextRef}`;
      refOfElement.set(el, ref);
    }
    elementOfRef.set(ref, el);
    return ref;
  }

  function lookup(ref) {
    const el = elementOfRef.get(String(ref));
    return el && el.isConnected && !isOwnOverlay(el) ? el : null;
  }

  /** Let go of elements that left the document. */
  function sweepRefs() {
    for (const [ref, el] of elementOfRef) if (!el.isConnected) elementOfRef.delete(ref);
  }

  // ================================================================ roles

  // HTML elements whose role does not depend on context (HTML-AAM), by role.
  const FIXED_ROLES = {
    article: "article", blockquote: "blockquote", button: "button", caption: "caption",
    code: "code", definition: "dd", dialog: "dialog", emphasis: "em",
    figure: "figure", group: "address details fieldset hgroup optgroup",
    heading: "h1 h2 h3 h4 h5 h6", list: "menu ol ul", main: "main", math: "math",
    meter: "meter", navigation: "nav", option: "option", paragraph: "p",
    progressbar: "progress", row: "tr", rowgroup: "tbody tfoot thead", search: "search",
    separator: "hr", status: "output", strong: "strong", table: "table", term: "dfn dt",
    textbox: "textarea", time: "time",
  };
  const ROLE_OF_TAG = new Map();
  for (const [role, tags] of Object.entries(FIXED_ROLES)) {
    for (const tag of tags.split(" ")) ROLE_OF_TAG.set(tag, role);
  }

  // Elements without an ARIA role that an agent still needs to be told apart.
  const OWN_LABELS = {
    audio: "audio", canvas: "canvas", embed: "embedded", frame: "iframe", iframe: "iframe",
    object: "embedded", video: "video",
  };

  const INPUT_ROLES = {
    button: "button", checkbox: "checkbox", color: "button", email: "textbox", file: "button",
    image: "button", number: "spinbutton", radio: "radio", range: "slider", reset: "button",
    search: "searchbox", submit: "button", tel: "textbox", text: "textbox", url: "textbox",
  };
  const LIST_CAPABLE = new Set(["email", "search", "tel", "text", "url"]);

  const WIDGET_ROLES = new Set((
    "button checkbox combobox gridcell link listbox menuitem menuitemcheckbox menuitemradio " +
    "option radio scrollbar searchbox slider spinbutton switch tab textbox treeitem"
  ).split(" "));

  // Every concrete role of WAI-ARIA 1.2, plus the few of 1.3 in use. A role attribute is
  // only believed when it names one of these, so page text never lands in the role column.
  const ARIA_ROLES = new Set([...WIDGET_ROLES, ...(
    "alert alertdialog application article banner blockquote caption cell code columnheader " +
    "comment complementary contentinfo definition deletion dialog directory document " +
    "emphasis feed figure form generic grid group heading image img insertion list " +
    "listitem log main mark marquee math menu menubar meter navigation none note paragraph " +
    "presentation progressbar radiogroup region row rowgroup rowheader search separator " +
    "status strong subscript suggestion superscript table tablist tabpanel term time timer " +
    "toolbar tooltip tree treegrid"
  ).split(" ")]);

  const GLOBAL_ARIA = [
    "aria-label", "aria-labelledby", "aria-describedby", "aria-live", "aria-controls",
    "aria-details", "aria-owns", "aria-keyshortcuts",
  ];

  const inputType = (el) => String(el.type || attr(el, "type") || "text").toLowerCase();

  function isEditingHost(el) {
    if (!el.isContentEditable) return false;
    const parent = composedParent(el);
    return !parent || !parent.isContentEditable;
  }

  const SECTIONING = new Set(["article", "aside", "main", "nav", "section"]);
  const insideSectioning = (el) => !!closestAncestor(el, (n) => SECTIONING.has(tagOf(n)));
  const hasAuthorName = (el) =>
    !!(clean(attr(el, "aria-label")) || idRefs(el, "aria-labelledby").length || clean(attr(el, "title")));

  function headerCellRole(el) {
    const scope = (attr(el, "scope") || "").toLowerCase();
    if (scope.startsWith("row")) return "rowheader";
    if (scope.startsWith("col")) return "columnheader";
    const row = el.parentElement;
    if (!row || tagOf(row.parentElement) === "thead") return "columnheader";
    // A row made only of header cells heads its columns; otherwise the cell heads its row.
    return Array.from(row.children).every((c) => tagOf(c) === "th") ? "columnheader" : "rowheader";
  }

  /** The role HTML itself gives an element. */
  function implicitRole(el) {
    const tag = tagOf(el);
    switch (tag) {
      case "a":
      case "area":
        return hasAttr(el, "href") ? "link" : "generic";
      case "aside":
        return !insideSectioning(el) || hasAuthorName(el) ? "complementary" : "generic";
      case "header":
        return insideSectioning(el) ? "generic" : "banner";
      case "footer":
        return insideSectioning(el) ? "generic" : "contentinfo";
      case "section":
        return hasAuthorName(el) ? "region" : "generic";
      case "form":
        return "form";
      case "li": {
        const parent = tagOf(el.parentElement);
        return parent === "ul" || parent === "ol" || parent === "menu" ? "listitem" : "generic";
      }
      case "img":
      case "svg": {
        if (tag === "img" && attr(el, "alt") === "" && !hasAuthorName(el)) return "presentation";
        return "image";
      }
      case "input": {
        const type = inputType(el);
        if (type === "hidden") return "none";
        if (el.list && LIST_CAPABLE.has(type)) return "combobox";
        // Password, date, time and friends have no ARIA role; they take text-like input.
        return INPUT_ROLES[type] || "textbox";
      }
      case "select":
        return el.multiple || Number(attr(el, "size")) > 1 ? "listbox" : "combobox";
      case "summary":
        return tagOf(el.parentElement) === "details" ? "button" : "generic";
      case "td":
      case "th": {
        const table = closestAncestor(el, (n) => tagOf(n) === "table");
        const tableRole = table ? explicitRole(table) : "";
        if (tableRole === "presentation" || tableRole === "none") return "generic";
        if (tag === "th") return headerCellRole(el);
        return tableRole === "grid" || tableRole === "treegrid" ? "gridcell" : "cell";
      }
      default:
        if (OWN_LABELS[tag]) return OWN_LABELS[tag];
        return ROLE_OF_TAG.get(tag) || "generic";
    }
  }

  /** The first role in the attribute that WAI-ARIA knows, or "". */
  function explicitRole(el) {
    const value = attr(el, "role");
    if (!value) return "";
    const found = value.slice(0, 200).toLowerCase().split(/\s+/).find((r) => ARIA_ROLES.has(r));
    return found === "img" ? "image" : found || "";
  }

  function isNativeControl(el) {
    const tag = tagOf(el);
    if (tag === "a" || tag === "area") return hasAttr(el, "href");
    if (tag === "input") return inputType(el) !== "hidden";
    if (tag === "audio" || tag === "video") return hasAttr(el, "controls");
    if (tag === "summary") return tagOf(el.parentElement) === "details";
    return tag === "button" || tag === "select" || tag === "textarea";
  }

  function roleOf(el) {
    const wanted = explicitRole(el);
    if (wanted) {
      // WAI-ARIA conflict resolution: a focusable or globally labelled element keeps its
      // own role even if it asks to be presentational.
      const presentational = wanted === "presentation" || wanted === "none";
      const kept = presentational &&
        (isNativeControl(el) || hasAttr(el, "tabindex") || GLOBAL_ARIA.some((a) => hasAttr(el, a)));
      if (!kept) return wanted;
    }
    const role = implicitRole(el);
    if (role === "generic" && isEditingHost(el)) return "textbox";
    return role;
  }

  // ================================================================ visibility

  const styleOf = (el) => getComputedStyle(el);

  function hasBox(el) {
    // A collapsed parent of floated or positioned children still shows them, so a few
    // descendants are looked at too (a fixed number, whatever the page looks like).
    const queue = [el];
    for (let i = 0; i < queue.length; i++) {
      const r = queue[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
      if (queue.length < 30) queue.push(...composedChildren(queue[i]).slice(0, 30 - queue.length));
    }
    return false;
  }

  /**
   * Positioned past the left or top edge of the document, the usual way of hiding things.
   * Only positioned elements count: content scrolled out of a scrolling box is reachable.
   */
  function isParkedOffscreen(el) {
    const position = styleOf(el).position;
    if (position !== "absolute" && position !== "fixed") return false;
    const r = el.getBoundingClientRect();
    const rtl = styleOf(document.documentElement).direction === "rtl";
    return (r.width > 0 && !rtl && r.right + window.scrollX <= 0) ||
      (r.height > 0 && r.bottom + window.scrollY <= 0);
  }

  /** Whether the element shows something a person could see or reach by scrolling. */
  function isVisible(el) {
    if (!isElement(el) || !el.isConnected || isOwnOverlay(el)) return false;
    const style = styleOf(el);
    if (style.visibility !== "visible" || style.display === "none") return false;
    if (style.display !== "contents" && el.checkVisibility && !el.checkVisibility()) return false;
    return hasBox(el) && !isParkedOffscreen(el);
  }

  /** A frame the user can actually see: it decides whether to ask about a foreign one. */
  function isFrameShown(el) {
    if (!isVisible(el)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) return false;
    return !el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }

  const UNRENDERED = new Set([
    "base", "datalist", "head", "link", "meta", "noscript", "param", "script", "source", "style",
    "template", "title", "track",
  ]);

  const isAriaHidden = (el) => attr(el, "aria-hidden") === "true";

  // ================================================================ secrets

  const NOT_TEXT_ENTRY = new Set([
    "button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit",
  ]);
  const ENTRY_ROLES = new Set(["combobox", "searchbox", "spinbutton", "textbox"]);

  /** Elements whose content is something a person typed or chose. */
  function isField(el) {
    const tag = tagOf(el);
    if (tag === "textarea" || tag === "select") return true;
    if (tag === "input") return !NOT_TEXT_ENTRY.has(inputType(el));
    return isEditingHost(el) || ENTRY_ROLES.has(explicitRole(el));
  }

  // Sticky: a field once seen as secret stays secret, also after "show password".
  const secretFields = new WeakSet();

  /** Text of an element without the content of any field inside it. */
  function textOutsideFields(el, limit = 300) {
    let out = "";
    let budget = 200;
    const walk = (node) => {
      if (out.length >= limit || budget-- <= 0) return;
      if (node.nodeType === 3) {
        out += `${node.nodeValue} `;
      } else if (isElement(node) && !isOverlayHost(node) && !UNRENDERED.has(tagOf(node))) {
        const tag = tagOf(node);
        if (tag === "input" || tag === "textarea" || tag === "select" || node.isContentEditable) return;
        for (const child of node.childNodes) walk(child);
      }
    };
    walk(el);
    return clean(out, limit);
  }

  function labelsOf(el) {
    if (el.labels && el.labels.length) return Array.from(el.labels);
    return [];
  }

  function describeField(el) {
    const tag = tagOf(el);
    const captions = [...labelsOf(el), ...idRefs(el, "aria-labelledby").filter((n) => n !== el)];
    return {
      tag,
      type: tag === "input" ? inputType(el) : "",
      autocomplete: attr(el, "autocomplete") || "",
      inputMode: attr(el, "inputmode") || "",
      maxLength: el.maxLength > 0 ? el.maxLength : undefined,
      name: attr(el, "name") || "",
      id: attr(el, "id") || "",
      placeholder: attr(el, "placeholder") || attr(el, "aria-placeholder") || "",
      ariaLabel: attr(el, "aria-label") || "",
      title: attr(el, "title") || "",
      label: captions.map((n) => textOutsideFields(n)).join(" "),
    };
  }

  function typedValue(el) {
    const tag = tagOf(el);
    if (tag === "input" || tag === "textarea") return String(el.value || "");
    if (tag === "select") return ""; // option values are the page's own identifiers
    return String(el.textContent || "").slice(0, 5000);
  }

  function isSecretField(el) {
    if (secretFields.has(el)) return true;
    // Without the rules nothing can be shown safely.
    const secret = !rules || rules.isSensitiveDescriptor(describeField(el)) ||
      rules.looksSensitiveValue(typedValue(el));
    if (secret) secretFields.add(el);
    return secret;
  }

  function isSensitive(el) {
    if (!isElement(el)) return false;
    flushWatch();
    if (isField(el)) return isSecretField(el);
    if (el.isContentEditable) {
      const host = closestAncestor(el, isEditingHost);
      return !!host && isSecretField(host);
    }
    return false;
  }

  // A password field that turns into a text field must be remembered before the first read.
  function noteChanges(records) {
    for (const record of records) {
      const old = String(record.oldValue || "").toLowerCase();
      const wasSecret = record.attributeName === "type"
        ? old === "password"
        : !!rules && rules.isSensitiveDescriptor({ autocomplete: old });
      if (wasSecret) secretFields.add(record.target);
    }
  }

  const observer = typeof MutationObserver === "function" ? new MutationObserver(noteChanges) : null;

  function watch(root) {
    if (!observer || watched.has(root)) return;
    watched.add(root);
    observer.observe(root, {
      subtree: true, attributes: true, attributeOldValue: true,
      attributeFilter: ["type", "autocomplete"],
    });
  }

  function flushWatch() {
    if (observer) noteChanges(observer.takeRecords());
  }

  if (typeof document !== "undefined" && document.addEventListener) {
    watch(document);
    const notice = (event) => {
      const el = event.composedPath ? event.composedPath()[0] : event.target;
      if (isElement(el) && tagOf(el) === "input" && inputType(el) === "password") secretFields.add(el);
    };
    document.addEventListener("focusin", notice, true);
    document.addEventListener("input", notice, true);
  }

  // ================================================================ names (accname)

  const NAME_FROM_CONTENT = new Set((
    "button cell checkbox columnheader gridcell heading link menuitem menuitemcheckbox " +
    "menuitemradio option radio row rowheader switch tab tooltip treeitem"
  ).split(" "));
  const RANGE_ROLES = new Set(["meter", "progressbar", "scrollbar", "slider", "spinbutton"]);

  /** The string parts of a ::before or ::after, including its alternative text. */
  function generatedText(el, pseudo) {
    const content = getComputedStyle(el, pseudo).content;
    if (!content || content === "none" || content === "normal") return "";
    const slash = content.lastIndexOf(" / ");
    const source = slash === -1 ? content : content.slice(slash + 3);
    const strings = source.replace(/url\("(?:[^"\\]|\\.)*"\)/g, "").match(/"(?:[^"\\]|\\.)*"/g) || [];
    return strings.map((s) => s.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
  }

  /** Step 2C: what a control embedded in a label or in other content contributes. */
  function embeddedValue(el, role) {
    if (ENTRY_ROLES.has(role) || role === "listbox") {
      if (isSensitive(el)) return "";
      if (tagOf(el) === "select") return Array.from(el.selectedOptions, (o) => o.label).join(" ");
      if (typeof el.value === "string") return el.value;
      const chosen = el.querySelector ? el.querySelector("[aria-selected=true]") : null;
      return chosen ? textOutsideFields(chosen) : textOutsideFields(el);
    }
    if (RANGE_ROLES.has(role)) {
      if (isField(el) && isSensitive(el)) return "";
      return attr(el, "aria-valuetext") || attr(el, "aria-valuenow") || String(el.value ?? "");
    }
    return null;
  }

  const firstChild = (el, tag) => Array.from(el.children || []).find((c) => tagOf(c) === tag) || null;
  const CAPTION_CHILD = { fieldset: "legend", figure: "figcaption", table: "caption", svg: "title" };

  /** Step 2E: names given by HTML itself (HTML-AAM). */
  function hostLanguageName(el, state) {
    const tag = tagOf(el);
    if (tag === "input") {
      const type = inputType(el);
      if (type === "button" || type === "submit" || type === "reset") {
        if (el.value) return el.value;
        return { submit: "Submit", reset: "Reset" }[type] || "";
      }
      if (type === "image") return attr(el, "alt") || attr(el, "value") || "";
    }
    if (tag === "img" || tag === "area") return attr(el, "alt") || "";
    if (tag === "option" || tag === "optgroup") return attr(el, "label") || "";
    const labels = state.inLabel ? [] : labelsOf(el);
    if (labels.length) {
      return labels
        .map((label) => nameFrom(label, { ...state, inLabel: true, referenced: true, self: el }))
        .filter(Boolean).join(" ");
    }
    const captionTag = CAPTION_CHILD[tag];
    const caption = captionTag ? firstChild(el, captionTag) : null;
    return caption ? nameFrom(caption, { ...state, referenced: true }) : "";
  }

  /** Step 2F: the name gathered from what the element contains. */
  function contentName(el, state) {
    const inner = { ...state, nested: true, referenced: false };
    let out = generatedText(el, "::before");
    const tag = tagOf(el);
    const nodes = tag === "textarea" || tag === "iframe" ? [] : composedChildNodes(el);
    for (const node of nodes) {
      if (state.budget.nodes-- <= 0 || out.length > LIMITS.nameChars) break;
      if (node.nodeType === 3) {
        if (!state.skipText) out += node.nodeValue.slice(0, LIMITS.nameChars);
      } else if (isElement(node) && node !== state.self && !isOverlayHost(node) && !UNRENDERED.has(tagOf(node))) {
        const part = nameFrom(node, inner);
        // Block-level content and replaced elements are separate words.
        const inline = tagOf(node) !== "br" && styleOf(node).display === "inline" && tagOf(node) !== "img";
        out += inline ? part : ` ${part} `;
      }
    }
    return out + generatedText(el, "::after");
  }

  /**
   * The computation of "Accessible Name and Description Computation", in its order.
   * state: nested (part of another element's name), inLabelledby, inLabel, referenced
   * (reached directly through a relation), includeHidden, self, seen, budget.
   */
  function nameFrom(el, state) {
    if (state.seen.has(el) || state.seen.size > LIMITS.nameNodes || isOwnOverlay(el)) return "";
    const style = state.nested || state.referenced ? styleOf(el) : null;
    let includeHidden = state.includeHidden;
    // 2A. Hidden content counts only when something points straight at it.
    if (style && !includeHidden) {
      const hidden = style.display === "none" || style.visibility !== "visible" || isAriaHidden(el);
      if (hidden && !state.referenced) return "";
      if (hidden) includeHidden = true;
    }
    state.seen.add(el);
    const role = roleOf(el);
    const next = { ...state, includeHidden };

    // 2B. aria-labelledby, followed once.
    if (!state.inLabelledby) {
      const text = idRefs(el, "aria-labelledby")
        .map((target) => {
          const seen = new Set(state.seen);
          seen.delete(target);
          return nameFrom(target, { ...next, seen, inLabelledby: true, referenced: true, nested: true });
        })
        .filter((part) => part.trim()).join(" ");
      if (text.trim()) return text;
    }
    // 2C. Controls inside a label or inside other content speak through their value.
    if (state.nested && el !== state.self) {
      const value = embeddedValue(el, role);
      if (value !== null) return value;
    }
    // 2D. aria-label.
    const label = attr(el, "aria-label");
    if (label && label.trim()) return label;
    // 2E. Host language.
    if (role !== "presentation" && role !== "none") {
      const native = hostLanguageName(el, next);
      if (native.trim()) return native;
    }
    // 2F and 2H. Content, where the role allows it or we are inside another name.
    const fromContent = NAME_FROM_CONTENT.has(role) || state.nested || state.referenced ||
      tagOf(el) === "summary" || state.forceContent;
    if (fromContent && tagOf(el) !== "select") {
      const text = contentName(el, { ...next, forceContent: false });
      if (text.trim()) return text;
    }
    // 2I. Tooltip, then the placeholder as the last resort HTML-AAM allows.
    const title = attr(el, "title");
    if (title && title.trim()) return title;
    if (state.nested) return "";
    return attr(el, "placeholder") || attr(el, "aria-placeholder") || "";
  }

  /** The accessible name. `fromContent` also names elements whose role would not. */
  function nameOf(el, { fromContent = false, max = LIMITS.name } = {}) {
    if (!isElement(el)) return "";
    const state = {
      nested: false, inLabelledby: false, inLabel: false, referenced: false, includeHidden: false,
      forceContent: fromContent && !isField(el), skipText: false, self: null,
      seen: new Set(), budget: { nodes: LIMITS.nameNodes },
    };
    return clean(nameFrom(el, state), max);
  }

  // ================================================================ interactivity

  const POINTER_HANDLERS = ["onclick", "ondblclick", "onmousedown", "onmouseup", "onpointerdown", "onpointerup"];

  function isInteractive(el, style, parentCursor) {
    if (hasAttr(el, "inert")) return false;
    if (isNativeControl(el) || isEditingHost(el)) return true;
    if (WIDGET_ROLES.has(explicitRole(el))) return true;
    const tag = tagOf(el);
    if (tag === "html" || tag === "body") return false;
    if (hasAttr(el, "tabindex") && Number(attr(el, "tabindex")) >= 0) return true;
    if (attr(el, "draggable") === "true" || POINTER_HANDLERS.some((a) => hasAttr(el, a))) return true;
    // Scripted widgets often give themselves away only by the pointer cursor. The cursor
    // is inherited, so only the element where it begins counts.
    return style.cursor === "pointer" && parentCursor !== "pointer" && tag !== "label";
  }

  // ================================================================ the tree

  // Roles that get a line of their own in the full tree even when unnamed.
  const STRUCTURE_ROLES = new Set((
    "alert alertdialog application article audio banner blockquote canvas columnheader " +
    "complementary contentinfo dialog embedded feed figure form grid heading iframe list " +
    "listitem log main menu menubar meter navigation progressbar radiogroup region row " +
    "rowheader cell search status table tablist tabpanel timer toolbar tooltip tree " +
    "treegrid video"
  ).split(" "));
  const SILENT_ROLES = new Set(["generic", "none", "presentation"]);
  // Cells and rows would repeat all of their text as a name.
  const TEXT_SHOWN_BELOW = new Set(["cell", "gridcell", "row"]);
  const LEAF_TAGS = new Set(["audio", "canvas", "embed", "img", "input", "object", "svg", "video"]);

  function deepActiveElement() {
    let el = document.activeElement;
    for (;;) {
      const root = el && shadowRootOf(el);
      if (!root || !root.activeElement) return el;
      el = root.activeElement;
    }
  }

  function linkTarget(el) {
    const raw = attr(el, "href") || "";
    // Script URLs are code, and inline data is only noise.
    if (/^\s*javascript:/i.test(raw)) return "";
    if (/^\s*data:/i.test(raw)) return "data:...";
    return raw;
  }

  function stateWords(el, role) {
    const words = [];
    const tag = tagOf(el);
    const aria = (name) => attr(el, `aria-${name}`);
    if (tag === "input" && (inputType(el) === "checkbox" || inputType(el) === "radio")) {
      words.push(el.indeterminate ? "mixed" : el.checked ? "checked" : "unchecked");
    } else if (aria("checked") !== null) {
      words.push(aria("checked") === "mixed" ? "mixed" : aria("checked") === "true" ? "checked" : "unchecked");
    }
    if (aria("pressed") === "true" || aria("pressed") === "mixed") words.push("pressed");
    if ((tag === "option" && el.selected) || aria("selected") === "true") words.push("selected");
    const details = tag === "summary" ? el.parentElement : tag === "details" ? el : null;
    if (details && tagOf(details) === "details") words.push(details.open ? "expanded" : "collapsed");
    else if (aria("expanded") !== null) words.push(aria("expanded") === "true" ? "expanded" : "collapsed");
    if (aria("current") !== null && aria("current") !== "false") words.push("current");
    if (el.matches(":disabled") || aria("disabled") === "true") words.push("disabled");
    if ((el.readOnly && (tag === "input" || tag === "textarea")) || aria("readonly") === "true") words.push("readonly");
    if (el.required || aria("required") === "true") words.push("required");
    if (aria("invalid") !== null && aria("invalid") !== "false") words.push("invalid");
    if (role === "listbox" && el.multiple) words.push("multiple");
    return words;
  }

  /** Everything after the name on an element's line. */
  function attributeWords(el, role, name) {
    const words = [];
    const tag = tagOf(el);
    const put = (key, value, max = LIMITS.value) => {
      if (value !== null && value !== undefined && clean(value, max)) words.push(`${key}=${quote(value, max)}`);
    };
    if (role === "heading") {
      const level = Number(attr(el, "aria-level")) || Number(/^h([1-6])$/.exec(tag)?.[1]) || 2;
      words.push(`level=${Math.trunc(level)}`);
    }
    if (tag === "input") put("type", inputType(el));
    if (role === "link") put("href", linkTarget(el), LIMITS.url);
    if (tag === "iframe" || tag === "frame") put("src", attr(el, "src"), LIMITS.url);
    const placeholder = attr(el, "placeholder") || attr(el, "aria-placeholder");
    if (placeholder && clean(placeholder) !== name) put("placeholder", placeholder);

    if (tag === "input" && inputType(el) === "file") {
      put("accept", attr(el, "accept"));
      if (el.files && el.files.length) words.push(`files=${el.files.length}`);
    } else if (isField(el) && isSensitive(el)) {
      words.push("value=[redacted]");
    } else if (tag === "input" || tag === "textarea") {
      // Button values are their names; checkbox and radio values say nothing visible.
      if (!["button", "submit", "reset", "image", "checkbox", "radio"].includes(inputType(el))) {
        put("value", el.value);
      }
    } else if (RANGE_ROLES.has(role)) {
      put("value", attr(el, "aria-valuetext") || attr(el, "aria-valuenow") || (el.value ?? null));
    }
    if (role === "slider" || role === "spinbutton") {
      put("min", attr(el, "aria-valuemin") || attr(el, "min"));
      put("max", attr(el, "aria-valuemax") || attr(el, "max"));
    }
    words.push(...stateWords(el, role));
    return words;
  }

  /** Words about an element that help find match it, without ever including a value. */
  function searchHints(el) {
    const parts = ["id", "name", "class", "title", "alt", "data-testid", "aria-description", "accept"]
      .map((a) => attr(el, a)).filter(Boolean).map((v) => clean(v, 80));
    if (tagOf(el) === "a") parts.push(clean(linkTarget(el), 120));
    return clean(parts.join(" "), 300);
  }

  class Walk {
    constructor(options) {
      this.onlyInteractive = options.filter === "interactive";
      this.maxDepth = Number.isFinite(options.depth) ? options.depth : 15;
      this.maxLines = Math.min(options.maxNodes ?? LIMITS.lines, LIMITS.lines);
      this.prefix = String(options.prefix || "");
      this.textLimit = options.refId ? LIMITS.focusedText : LIMITS.text;
      this.records = options.records ? [] : null;
      this.lines = [];
      this.frames = [];
      this.chars = 0;
      this.visits = 0;
      this.truncated = false;
      this.focused = deepActiveElement();
    }

    full() {
      if (this.lines.length >= this.maxLines || this.chars >= LIMITS.treeChars || this.visits >= LIMITS.visits) {
        this.truncated = true;
        return true;
      }
      return false;
    }

    /** Add one line. `info` feeds the records that find searches. */
    emit(level, el, role, name, words, info) {
      if (level > this.maxDepth || this.full()) return false;
      const ref = this.prefix + refFor(el);
      const parts = [ref, role];
      if (name) parts.push(JSON.stringify(name));
      const line = `${" ".repeat(Math.max(0, level))}${parts.concat(words).join(" ")}`;
      this.lines.push(line);
      this.chars += line.length + 1;
      if (this.records) {
        const tag = tagOf(el);
        this.records.push({
          ref, role, name, tag: clean(tag, 40),
          type: tag === "input" ? clean(inputType(el), 20) : "",
          placeholder: clean(attr(el, "placeholder")),
          extra: searchHints(el),
          interactive: !!info.interactive,
          visible: !!info.visible,
        });
      }
      return true;
    }

    /** Write out the text gathered for a block, unless a name above already says it. */
    flush(run) {
      if (!run.parts.length) return;
      const text = clean(run.parts.join(""), this.textLimit);
      run.parts.length = 0;
      run.length = 0;
      if (!text || run.covered.includes(text) || this.onlyInteractive) return;
      if (run.level > this.maxDepth || this.full()) return;
      const ref = this.prefix + refFor(run.owner);
      const line = `${" ".repeat(run.level)}${ref} text ${JSON.stringify(text)}`;
      this.lines.push(line);
      this.chars += line.length + 1;
      this.records?.push({
        ref, role: "text", name: truncate(text, LIMITS.name), tag: clean(tagOf(run.owner), 40),
        type: "", placeholder: "", extra: searchHints(run.owner), interactive: false, visible: true,
      });
    }

    options(select, level) {
      const options = Array.from(select.options);
      let shown = 0;
      for (const option of options) {
        if (shown >= LIMITS.options) break;
        const name = clean(option.label || option.textContent);
        const words = [];
        if (clean(option.value) !== name) words.push(`value=${quote(option.value, LIMITS.value)}`);
        words.push(...stateWords(option, "option"));
        if (!this.emit(level, option, "option", name, words, { interactive: true, visible: true })) return;
        shown++;
      }
      if (options.length > shown && level <= this.maxDepth && !this.full()) {
        this.lines.push(`${" ".repeat(level)}(${options.length - shown} more options not listed)`);
      }
    }

    /**
     * Visit one element. `at` carries what its surroundings decided: the level of the
     * next line, the text run being gathered, the text already said by a name, the
     * parent's cursor and how deep in the DOM we are.
     */
    element(el, at, forced = false) {
      if (isOverlayHost(el) || UNRENDERED.has(tagOf(el)) || at.nesting > LIMITS.nesting) return;
      if (at.level > this.maxDepth || this.full()) return;
      this.visits++;
      const tag = tagOf(el);
      const style = styleOf(el);
      const isFileInput = tag === "input" && inputType(el) === "file";
      const gone = style.display === "none" ||
        (isAriaHidden(el) && !(this.focused && el.contains(this.focused)));
      if (gone && !forced) {
        // File inputs are routinely hidden behind a styled button, yet uploads need them.
        if (!this.onlyInteractive) this.hiddenFileInputs(el, at);
        return;
      }
      if (tag === "br") {
        at.run.parts.push(" ");
        return;
      }

      const shown = style.visibility === "visible";
      const role = roleOf(el);
      const frame = tag === "iframe" || tag === "frame";
      const interactive = shown && isInteractive(el, style, at.cursor);
      const visible = shown && isVisible(el);

      let wanted;
      if (this.onlyInteractive) wanted = visible && (interactive || (frame && isFrameShown(el)));
      else if (!shown) wanted = false;
      else if (interactive || frame) wanted = true;
      else if (role === "image") wanted = !!nameOf(el);
      else if (SILENT_ROLES.has(role)) wanted = !!(clean(attr(el, "aria-label")) || attr(el, "aria-labelledby"));
      else if (STRUCTURE_ROLES.has(role)) wanted = true;
      else wanted = !!(clean(attr(el, "aria-label")) || attr(el, "aria-labelledby"));
      if (forced) wanted = true;

      let name = "";
      let emitted = false;
      if (wanted) {
        this.flush(at.run);
        const fromContent = interactive && SILENT_ROLES.has(role);
        if (!TEXT_SHOWN_BELOW.has(role) || interactive) name = nameOf(el, { fromContent });
        const words = attributeWords(el, role, name);
        if (interactive && SILENT_ROLES.has(role)) words.push("clickable");
        if (el === this.focused && tag !== "body") words.push("focused");
        if (!visible && (forced || isFileInput)) words.push("hidden");
        const label = SILENT_ROLES.has(role) ? "generic" : role;
        emitted = this.emit(at.level, el, label, name, words, { interactive, visible });
        if (!emitted) return;
      }

      const level = emitted ? at.level + 1 : at.level;
      if (tag === "select") {
        if (!isSensitive(el)) this.options(el, level);
        return;
      }
      if (frame) {
        const frameId = frameIdOf(el);
        const visibleFrame = isFrameShown(el);
        if (frameId !== null && level <= this.maxDepth && (visibleFrame || !this.onlyInteractive)) {
          this.flush(at.run);
          this.frames.push({ index: this.lines.length, frameId, depth: level, visible: visibleFrame });
        }
        return;
      }
      // The content of a field is its value; a secret one is never walked into.
      if (tag === "textarea" || LEAF_TAGS.has(tag) || (isField(el) && isSensitive(el))) return;

      const inline = !emitted && (style.display === "inline" || style.display === "contents");
      let covered = at.covered;
      if (emitted && name) covered = name;
      else if (tag === "label" && el.control && !this.onlyInteractive) covered = nameOf(el.control);
      else if (emitted) covered = "";

      let run = at.run;
      if (!inline) {
        this.flush(at.run);
        run = { parts: [], length: 0, owner: el, level, covered };
      }
      this.children(el, {
        level, run, covered, cursor: style.cursor, nesting: at.nesting + 1,
      }, shown);
      if (!inline) this.flush(run);
    }

    children(el, at, textShown) {
      let nodes = composedChildNodes(el);
      // A closed <details> shows its summary only.
      if (tagOf(el) === "details" && !el.open) {
        const summary = firstChild(el, "summary");
        nodes = summary ? [summary] : [];
      }
      for (const node of nodes) {
        if (node.nodeType === 3) {
          if (textShown && at.run.length <= this.textLimit) {
            const piece = node.nodeValue.slice(0, this.textLimit + 1);
            at.run.parts.push(piece);
            at.run.length += piece.trim().length;
          }
        } else if (isElement(node)) {
          this.element(node, at);
          if (this.truncated) return;
        }
      }
    }

    hiddenFileInputs(el, at) {
      let found = [];
      if (tagOf(el) === "input") found = inputType(el) === "file" ? [el] : [];
      else if (el.querySelectorAll) found = Array.from(el.querySelectorAll("input[type=file]")).slice(0, 5);
      for (const input of found) {
        if (isOwnOverlay(input)) continue;
        const words = attributeWords(input, "button", "");
        this.emit(at.level, input, "button", nameOf(input), [...words, "hidden"],
          { interactive: true, visible: false });
      }
    }
  }

  function frameIdOf(el) {
    try {
      const id = browser.runtime.getFrameId(el);
      return typeof id === "number" && id >= 0 ? id : null;
    } catch {
      return null;
    }
  }

  /**
   * The tree of this frame: {lines, frames, records?, viewport, truncatedNodes}. Each
   * entry of `frames` says before which line a child frame's tree belongs.
   */
  function generate(options = {}) {
    flushWatch();
    sweepRefs();
    const walk = new Walk(options);
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    let root = document.body || document.documentElement;
    let forced = false;
    if (options.refId) {
      root = lookup(options.refId);
      if (!root) return { error: "element.unknown_ref", lines: [], frames: [], viewport };
      forced = true;
    }
    if (root) {
      const run = { parts: [], length: 0, owner: root, level: 0, covered: "" };
      const parent = composedParent(root);
      const at = { level: 0, run, covered: "", cursor: parent ? styleOf(parent).cursor : "auto", nesting: 0 };
      if (forced) {
        walk.element(root, at, true);
      } else {
        walk.children(root, at, styleOf(root).visibility === "visible");
        walk.flush(run);
      }
    }
    return {
      lines: walk.lines,
      frames: walk.frames,
      ...(walk.records && { records: walk.records }),
      viewport,
      truncatedNodes: walk.truncated,
    };
  }

  // ================================================================ readable text
  //
  // The page is first reduced to a small outline of its visible blocks. Each block gets a
  // "mass": the prose it holds, where text inside links counts for nothing and short
  // scraps count for little, and navigation and other page furniture weigh nothing. From
  // the body we then step into whichever container child holds most of the mass, and stop
  // where the mass spreads over several children: that is where the content lives.

  const DOMINANCE = 0.7; // share of its parent's mass a child needs to be stepped into
  const HEADING_SLACK = 1.4; // how much more mass may be taken in to include the title
  const PROSE_RUN = 40; // characters from which a run of text counts in full
  const SCRAP_WEIGHT = 0.25;
  const LINK_DENSE = 0.65;

  const FURNITURE_ROLES = new Set([
    "banner", "complementary", "contentinfo", "menu", "menubar", "navigation", "search", "toolbar",
  ]);
  const NO_DESCENT = new Set([
    "blockquote", "dl", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "li", "ol", "p", "pre", "table",
    "tbody", "tr", "ul",
  ]);
  const NO_TEXT = new Set([
    "audio", "button", "canvas", "embed", "iframe", "img", "input", "object", "select", "svg",
    "textarea", "video",
  ]);

  function outline(root) {
    const budget = { visits: LIMITS.visits, chars: LIMITS.pageText * 2, cut: false };

    const build = (el, inLink, nesting) => {
      const style = styleOf(el);
      if (style.display === "none") return null;
      const tag = tagOf(el);
      const role = roleOf(el);
      const block = {
        tag, el, items: [], mass: 0, chars: 0, linked: 0, ownText: 0, links: 0,
        inline: style.display === "inline" || style.display === "contents",
        pre: /^pre/.test(style.whiteSpace) && tag === "pre",
        furniture: FURNITURE_ROLES.has(role) || tag === "nav" || tag === "aside",
        h1: tag === "h1",
      };
      const link = inLink || role === "link";
      if (role === "link") block.links++;
      const shown = style.visibility === "visible";
      let nodes = composedChildNodes(el);
      if (tag === "details" && !el.open) nodes = [firstChild(el, "summary")].filter(Boolean);
      let run = 0; // prose characters in the current run of text and inline elements
      let runLinked = 0;
      const endRun = () => {
        const prose = run - runLinked;
        block.mass += prose >= PROSE_RUN ? prose : prose * SCRAP_WEIGHT;
        run = 0;
        runLinked = 0;
      };
      for (const node of nodes) {
        if (budget.visits <= 0 || budget.chars <= 0) {
          budget.cut = true;
          break;
        }
        if (node.nodeType === 3) {
          if (!shown) continue;
          const text = node.nodeValue.slice(0, budget.chars);
          budget.chars -= text.length;
          block.items.push(text);
          const size = text.replace(/\s+/g, " ").trim().length;
          block.chars += size;
          block.ownText += size;
          run += size;
          if (link) {
            block.linked += size;
            runLinked += size;
          }
        } else if (isElement(node) && !isOverlayHost(node) && !UNRENDERED.has(tagOf(node))) {
          budget.visits--;
          if (tagOf(node) === "br") {
            block.items.push({ tag: "br" });
            continue;
          }
          if (NO_TEXT.has(tagOf(node)) || nesting >= LIMITS.nesting) continue;
          // The content of a secret field (a rich editor, a custom box) is left out.
          if (isField(node) && isSensitive(node)) continue;
          const child = build(node, link, nesting + 1);
          if (!child) continue;
          block.items.push(child);
          block.chars += child.chars;
          block.linked += child.linked;
          block.links += child.links;
          block.h1 ||= child.h1;
          if (child.inline && !child.furniture) {
            run += child.chars;
            runLinked += child.linked;
            // Prose already counted through this run is not counted again.
          } else {
            endRun();
            block.mass += child.mass;
          }
        }
      }
      endRun();
      // Site headers and footers are furniture; those of an article are part of it.
      if (block.furniture) block.mass = 0;
      return block;
    };

    return { tree: build(root, false, 0), budget };
  }

  /** Walk from the body toward the container that holds the prose. */
  function pickContent(body) {
    const path = [body];
    let node = body;
    for (;;) {
      const next = node.items.find((c) => typeof c === "object" && c.items && !c.furniture &&
        !c.inline && c.mass > 0 && c.mass >= node.mass * DOMINANCE && !NO_DESCENT.has(c.tag) &&
        c.ownText < PROSE_RUN);
      if (!next) break;
      node = next;
      path.push(node);
    }
    // The title often sits just above the text it names.
    if (!node.h1) {
      const titled = [...path].reverse().find((n) => n.h1);
      if (titled && titled.mass <= node.mass * HEADING_SLACK) node = titled;
    }
    return node;
  }

  const isLinkFarm = (block) =>
    block.links >= 4 && block.chars > 60 && block.linked >= block.chars * LINK_DENSE;
  const SPACED = new Set([
    "article", "blockquote", "dl", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "ol", "p",
    "section", "table", "ul",
  ]);

  /**
   * Text being put together from pieces. Only the last two characters are ever looked
   * at, so that the work stays linear in the size of the page.
   */
  class Output {
    constructor() {
      this.pieces = [];
      this.length = 0;
      this.tail = "";
    }

    add(piece) {
      if (!piece) return;
      this.pieces.push(piece);
      this.length += piece.length;
      this.tail = (this.tail + piece.slice(-2)).slice(-2);
    }

    /** End the line, or with `blank` leave an empty line. */
    breakLine(blank) {
      if (!this.length) return;
      if (!this.tail.endsWith("\n")) this.add(blank ? "\n\n" : "\n");
      else if (blank && this.tail !== "\n\n") this.add("\n");
    }

    /** Put `mark` before the first text written since piece number `from`. */
    mark(from, mark) {
      for (let i = from; i < this.pieces.length; i++) {
        const text = this.pieces[i].replace(/^\s+/, "");
        if (!text) continue;
        this.length += mark.length + text.length - this.pieces[i].length;
        this.pieces[i] = mark + text;
        return;
      }
    }
  }

  /** Turn an outline into plain text with light structure. */
  function writeText(top, { skipFurniture, skipLinkFarms }) {
    const out = new Output();
    // `flat` keeps everything on one line, as inside a table row.
    const write = (block, pre, flat) => {
      if (block !== top) {
        if (skipFurniture && block.furniture) return;
        if (skipLinkFarms && !block.inline && isLinkFarm(block)) return;
      }
      const tag = block.tag;
      const heading = /^h([1-6])$/.exec(tag);
      const cell = tag === "td" || tag === "th";
      const ownLines = !flat && !cell && !block.inline;
      if (cell && !flat) {
        if (out.length && !out.tail.endsWith("\n")) out.add(" | ");
      } else if (ownLines) {
        out.breakLine(SPACED.has(tag));
      } else if (flat && !block.inline && !/\s$/.test(out.tail)) {
        out.add(" ");
      }
      const from = out.pieces.length;
      const fenced = block.pre && !flat;
      if (fenced) out.add("```\n");
      for (const item of block.items) {
        if (out.length > LIMITS.pageText) return;
        if (typeof item === "string") {
          if ((pre || fenced) && !flat) {
            out.add(item);
          } else {
            const piece = item.replace(/\s+/g, " ");
            out.add(!out.length || /\s$/.test(out.tail) ? piece.replace(/^ /, "") : piece);
          }
        } else if (item.tag === "br") {
          out.add(flat ? " " : "\n");
        } else {
          write(item, pre || fenced, flat || cell);
        }
      }
      if (fenced) out.add(`${out.tail.endsWith("\n") ? "" : "\n"}\`\`\``);
      if (!flat && heading) out.mark(from, `${"#".repeat(Number(heading[1]))} `);
      else if (!flat && tag === "li") out.mark(from, "- ");
      if (ownLines) out.breakLine(SPACED.has(tag));
    };
    write(top, false, false);
    return out.pieces.join("").trim();
  }

  function sourceName(el) {
    const tag = /^[a-z][a-z0-9-]{0,40}$/.test(tagOf(el)) ? tagOf(el) : "element";
    // Only an id made of harmless characters is repeated.
    const id = attr(el, "id") || "";
    return /^[A-Za-z][\w-]{0,40}$/.test(id) ? `${tag}#${id}` : tag;
  }

  /** The readable text of the page: {title, url, source, text}. */
  function pageText() {
    flushWatch();
    const root = document.body || document.documentElement;
    const page = { title: clean(document.title, 300), url: location.href, source: "none", text: "" };
    if (!root) return page;
    const { tree, budget } = outline(root);
    if (!tree) return page;
    const main = pickContent(tree);
    let source = main;
    let text = writeText(main, { skipFurniture: true, skipLinkFarms: main.mass > 600 });
    if (text.length < 25) {
      // A page that is all menus has nothing but its furniture to offer.
      source = tree;
      text = writeText(tree, { skipFurniture: false, skipLinkFarms: false });
    }
    if (text.length > LIMITS.pageText || budget.cut) {
      text = `${text.slice(0, LIMITS.pageText)}\n[The page is too large to read in full.]`;
    }
    page.source = sourceName(source.el);
    page.text = text;
    return page;
  }

  globalThis.__rcfA11y = {
    docId,
    clean,
    composedChildren,
    composedParent,
    frameIdOf,
    generate,
    isOwnOverlay,
    isSensitive,
    isVisible,
    lookup,
    nameOf,
    pageText,
    refFor,
    shadowRootOf,
  };
})();
