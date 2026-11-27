// SPDX-License-Identifier: AGPL-3.0-or-later
// Permission and plan cards shown inside the sidebar.

import { neutralize } from "../safety/sanitize.js";

const ARM_DELAY_MS = 700;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const HEADINGS = {
  "site.visit": "Open a page on this site?",
  "page.view": "Read what is on this page?",
  "page.pointer": "Click on this page?",
  "page.keys": "Type on this page?",
  "page.attach": "Upload a file to this site?",
  "page.script": "Run JavaScript on this page?",
  "debug.console": "Read this page's console?",
  "debug.network": "Read this page's network requests?",
  "agent.shortcut": "Run one of your saved shortcuts?",
  "site.cross": "Continue on a different site?",
  "agent.plan": "Approve this plan?",
  "disk.save": "Save a file to your downloads folder?",
  "agent.external_tool": "Use an external tool?",
};
const ALWAYS_LABELS = {
  "site.visit": "Always open pages on this site",
  "page.view": "Always allow reading this site",
  "page.pointer": "Always allow clicking on this site",
  "page.keys": "Always allow typing on this site",
  "page.attach": "Always allow uploads to this site",
  "debug.console": "Always allow reading this console",
  "debug.network": "Always allow reading these requests",
  "site.cross": "Always between these sites",
  "agent.external_tool": "Allow for this chat",
};

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const clean = (text, max, multiline = false) => neutralize(String(text ?? ""), { multiline, max });
const looksInternational = (host) => String(host).split(/[.:]/).some((l) => l.startsWith("xn--"));

function addPreview(root, data) {
  const shot = data.screenshot;
  if (shot && IMAGE_TYPES.has(shot.mimeType) && typeof shot.data === "string") {
    const box = el("div", undefined, "shot");
    const img = el("img");
    img.alt = "Page preview";
    img.src = `data:${shot.mimeType};base64,${shot.data}`;
    box.append(img);
    for (const [point, className] of [[data.start, "marker start"], [data.coordinate, "marker"]]) {
      if (!Array.isArray(point) || !(shot.width > 0) || !(shot.height > 0)) continue;
      const percent = (value, size) => `${Math.min(100, Math.max(0, (Number(value) / size) * 100)) || 0}%`;
      const mark = el("span", undefined, className);
      mark.style.left = percent(point[0], shot.width);
      mark.style.top = percent(point[1], shot.height);
      box.append(mark);
    }
    root.append(box);
  }
  if (data.frameOf) {
    root.append(el("div", "This is a frame embedded in", "hint"), el("pre", clean(data.frameOf, 2000)));
  }
  for (const [key, label] of [["text", "Text"], ["code", "Code"]]) {
    if (typeof data[key] !== "string") continue;
    const shown = clean(data[key], 25000, true);
    const masked = key === "text" && data.masked === true;
    const pre = el("pre", masked ? `\u2022\u2022\u2022\u2022 (${[...data[key]].length} characters)` : shown);
    root.append(el("div", label, "hint"), pre);
    if (masked) {
      const reveal = el("button", "Show the text", "link");
      reveal.type = "button";
      reveal.addEventListener("click", () => {
        pre.textContent = shown;
        reveal.remove();
      });
      root.append(reveal);
    }
  }
  if (Array.isArray(data.files)) {
    const list = el("ul");
    for (const file of data.files) {
      const size = Number.isFinite(file.size) ? `, ${(file.size / 1024).toFixed(1)} KB` : "";
      const item = el("li", clean(`${file.name} (${file.mimeType}${size})`, 600));
      if (IMAGE_TYPES.has(file.mimeType) && typeof file.thumbnail === "string") {
        const img = el("img", undefined, "thumb");
        img.alt = "Preview of the file";
        img.src = `data:${file.mimeType};base64,${file.thumbnail}`;
        item.append(img);
      }
      list.append(item);
    }
    root.append(el("div", "Files", "hint"), list);
  }
}

/**
 * Fills `root` with the card. onAnswer(allowed, duration) is called at most once.
 * Returns {handleKey(event) -> boolean}.
 */
export function renderPromptCard(root, request, onAnswer, openOptions) {
  root.textContent = "";
  const plan = request.type === "agent.plan";
  const transition = request.type === "site.cross";
  const armedAt = Date.now() + ARM_DELAY_MS; // ignore input already under way
  let answered = false;
  const answer = (allowed, duration = "once") => {
    if (answered || (allowed && Date.now() < armedAt)) return;
    if (duration === "always" && !request.allowAlways) return;
    answered = true;
    onAnswer(allowed, duration);
  };

  root.append(el("h2", HEADINGS[request.type] || "Allow this action?"));

  if (plan) {
    const sites = el("ul");
    for (const domain of request.plan?.domains || []) {
      const li = el("li", clean(domain.host, 300));
      if (domain.category === "always_ask") li.append(el("strong", " (still asks before every action)"));
      else if (domain.category && !["allowed"].includes(domain.category)) {
        li.append(el("strong", " (blocked, will not be used)", "problem"));
      }
      if (looksInternational(domain.host)) li.append(el("strong", " (international address, may imitate another site)", "problem"));
      sites.append(li);
    }
    const steps = el("ol");
    for (const step of request.plan?.approach || []) steps.append(el("li", clean(step, 2000)));
    root.append(el("div", "Sites", "hint"), sites, el("div", "Steps, as written by the agent", "hint"), steps);
    root.append(el("p", "Approving lets the agent act on these sites without further prompts, unless marked otherwise.", "hint"));
  } else {
    const data = request.actionData || {};
    if (transition && data.fromHost) root.append(el("div", `From ${clean(data.fromHost, 300)} to:`));
    if (request.type === "agent.external_tool") root.append(el("div", "Server", "hint"));
    if (request.host) root.append(el("strong", clean(request.host, 300)));
    if (request.url) root.append(el("div", clean(request.url, 20000), "hint"));
    if (looksInternational(request.host)) {
      root.append(el("p", "This is an international address. It may be imitating another site.", "problem"));
    }
    addPreview(root, data);
    root.append(el("p", "Pages can try to trick the agent. Allow only what matches your request.", "hint"));
    if (!request.allowAlways) root.append(el("p", "This has to be approved each time.", "hint"));
  }

  const actions = el("div", undefined, "actions");
  const button = (label, allowed, duration, className) => {
    const b = el("button", label, className);
    b.type = "button";
    b.addEventListener("click", (event) => {
      // A standing grant takes a pointer; the keyboard (detail 0) can only allow once.
      if (event.isTrusted && (duration !== "always" || event.detail > 0)) answer(allowed, duration);
    });
    actions.append(b);
  };
  button(plan ? "Reject (Esc)" : transition ? "Stop (Esc)" : "Deny (Esc)", false, "once");
  if (request.allowAlways) {
    button(ALWAYS_LABELS[request.type] ?? "Always allow this on this site", true, "always");
  }
  button(plan ? "Approve (Enter)" : transition ? "Continue (Enter)" : "Allow once (Enter)", true, "once", "primary");
  root.append(actions);

  if (openOptions && !plan) {
    const settings = el("button", "Permission settings", "link");
    settings.type = "button";
    settings.addEventListener("click", openOptions);
    root.append(settings);
  }

  return {
    handleKey(event) {
      if (!event.isTrusted || event.repeat || event.isComposing) return false;
      if (event.key === "Escape") {
        answer(false);
        return true;
      }
      if (event.key !== "Enter" || event.shiftKey) return false;
      // Typing a message, or a focused control, must never approve anything.
      if (event.target.closest?.("textarea, input, select, button, a, summary")) return false;
      if (event.ctrlKey || event.metaKey) return false;
      answer(true, "once");
      return true;
    },
  };
}
