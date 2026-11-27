// SPDX-License-Identifier: AGPL-3.0-or-later
import { neutralize } from "../safety/sanitize.js";

const ARM_DELAY_MS = 700;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const HEADINGS = {
  "site.visit": "Open a page on this site?",
  "page.view": "Read what is on this page?",
  "page.pointer": "Click on this page?",
  "page.keys": "Enter text on this page?",
  "page.attach": "Upload a file to this site?",
  "page.script": "Run JavaScript on this page?",
  "debug.console": "Read this page's console messages?",
  "debug.network": "Read this page's network requests?",
  "agent.shortcut": "Run one of your saved shortcuts?",
  "site.cross": "Continue on a different site?",
  "disk.save": "Save a file to your downloads folder?",
  "agent.plan": "Approve this plan?",
};
const ALWAYS_LABELS = {
  "site.visit": "Always allow opening pages on this site",
  "page.view": "Always allow reading this site",
  "page.pointer": "Always allow clicking on this site",
  "page.keys": "Always allow entering text on this site",
  "page.attach": "Always allow uploading to this site",
  "debug.console": "Always allow reading this site's console",
  "debug.network": "Always allow reading this site's requests",
  "site.cross": "Always allow moving between these sites",
};

const $ = (id) => document.getElementById(id);
const requestId = new URLSearchParams(location.search).get("requestId");
let armed = false;
let armTimer = null;
let request = null;
let answered = false;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

/** Ignore input for a moment, so a click or key already under way cannot approve. */
function arm() {
  armed = false;
  clearTimeout(armTimer);
  $("once").disabled = $("always").disabled = true;
  armTimer = setTimeout(() => {
    armed = true;
    $("once").disabled = $("always").disabled = false;
  }, ARM_DELAY_MS);
}

async function answer(allowed, duration = "once") {
  if (answered || !request) return;
  if (allowed && !armed) return;
  if (duration === "always" && !request.allowAlways) return;
  answered = true;
  try {
    await browser.runtime.sendMessage({ ns: "permission", type: "answer", requestId, allowed, duration });
  } finally {
    window.close();
  }
}

function labelledText(label, value) {
  $("preview").append(el("h2", label), el("pre", neutralize(value, { multiline: true, max: 100000 }), "untrusted"));
}

/** The agent's own value, hidden until asked for because the page calls the field secret. */
function maskedText(label, value) {
  const shown = neutralize(value, { multiline: true, max: 100000 });
  const pre = el("pre", `\u2022\u2022\u2022\u2022 (${[...value].length} characters)`, "untrusted");
  const reveal = el("button", "Show the text");
  reveal.type = "button";
  reveal.addEventListener("click", () => {
    pre.textContent = shown;
    reveal.remove();
  });
  $("preview").append(el("h2", label), pre, reveal);
}

function fileList(files) {
  const list = el("ul");
  for (const file of files) {
    const size = Number.isFinite(file.size) ? `, ${(file.size / 1024).toFixed(1)} KB` : "";
    const item = el("li", neutralize(`${file.name} (${file.mimeType}${size})`, { max: 600 }), "untrusted");
    if (IMAGE_TYPES.has(file.mimeType) && typeof file.thumbnail === "string") {
      const img = el("img", undefined, "thumb");
      img.alt = "Preview of the file";
      img.src = `data:${file.mimeType};base64,${file.thumbnail}`;
      item.append(img);
    }
    list.append(item);
  }
  $("preview").append(el("h2", "Files"), list);
}

function screenshot(data) {
  const shot = data.screenshot;
  if (!shot || !IMAGE_TYPES.has(shot.mimeType) || typeof shot.data !== "string") return;
  const box = el("div", undefined, "shot");
  const img = el("img");
  img.alt = "Screenshot of the page";
  img.src = `data:${shot.mimeType};base64,${shot.data}`;
  box.append(img);
  for (const [point, className] of [[data.start, "marker start"], [data.coordinate, "marker"]]) {
    if (!Array.isArray(point) || !(shot.width > 0) || !(shot.height > 0)) continue;
    const [x, y] = point.map(Number);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const mark = el("span", undefined, className);
    mark.style.left = `${Math.min(100, Math.max(0, (x / shot.width) * 100))}%`;
    mark.style.top = `${Math.min(100, Math.max(0, (y / shot.height) * 100))}%`;
    box.append(mark);
  }
  $("preview").append(box);
}

function planView(plan) {
  $("site").hidden = true;
  const sites = el("ul");
  for (const d of plan.domains) {
    const item = el("li");
    item.append(el("span", neutralize(d.host, { max: 300 }), "untrusted"));
    if (d.category === "always_ask") item.append(el("strong", " (will still ask before every action)"));
    else if (d.category !== "allowed") item.append(el("strong", " (blocked, will not be used)", "error"));
    if (d.host.split(".").some((l) => l.startsWith("xn--"))) {
      item.append(el("strong", " (international address, may imitate another site)", "error"));
    }
    sites.append(item);
  }
  const steps = el("ol");
  for (const step of plan.approach) steps.append(el("li", neutralize(step, { max: 2000 }), "untrusted"));
  const note = el("div",
    request.surface === "bridge"
      ? "Approving lets the remote client read, click, type and upload on the listed sites without asking again, unless a site is marked otherwise. Running scripts still asks. The approval ends on Stop, on disconnect or after 10 idle minutes."
      : "Approving lets the agent read, click, type, upload and run scripts on the listed sites without asking again, unless a site is marked otherwise.",
    "warning");
  $("preview").append(el("h2", "Sites"), sites, el("h2", "Steps (written by the agent)"), steps, note);
}

function render() {
  $("origin").textContent = "A browser agent is asking for your permission.";
  $("heading").textContent = HEADINGS[request.type] ?? "Allow an unrecognised action?";
  if (request.type === "agent.plan") {
    planView(request.plan);
  } else {
    $("site").hidden = !request.url;
    $("host").textContent = neutralize(request.host, { max: 300 });
    // The full address matters: its path and query can carry data away.
    $("url").textContent = neutralize(request.url, { max: 20000 });
    $("idn").hidden = !String(request.host).split(/[.:]/).some((l) => l.startsWith("xn--"));
    if (!request.allowAlways) {
      $("sensitive").textContent = "This request has to be approved each time.";
      $("sensitive").hidden = false;
    }
    const data = request.actionData ?? {};
    screenshot(data);
    if (data.frameOf) labelledText("This is a frame embedded in", data.frameOf);
    if (typeof data.text === "string") (data.masked ? maskedText : labelledText)("Text", data.text);
    if (Array.isArray(data.files)) fileList(data.files);
    if (typeof data.code === "string") labelledText("Code", data.code);
    if (data.fromUrl || data.fromHost) labelledText("Coming from", data.fromUrl || data.fromHost);
  }
  $("always").hidden = !request.allowAlways;
  $("always").textContent = ALWAYS_LABELS[request.type] ?? "Always allow this on this site";
  $("status").hidden = true;
  $("card").hidden = $("actions").hidden = false;
}

// Approval takes a pointer. This window can appear and take focus at a moment the remote
// side chooses, so no key press may approve: not Enter or Space on a focused button either
// (a click made by the keyboard has detail 0). Escape still refuses.
for (const [id, allowed, duration] of [["once", true, "once"], ["always", true, "always"], ["deny", false, "once"]]) {
  $(id).addEventListener("click", (event) => {
    if (event.isTrusted && (!allowed || event.detail > 0)) answer(allowed, duration);
  });
}

document.addEventListener("keydown", (event) => {
  if (event.isTrusted && !event.repeat && event.key === "Escape") {
    event.preventDefault();
    answer(false);
  }
});
window.addEventListener("focus", () => arm());

(async () => {
  const reply = await browser.runtime.sendMessage({ ns: "permission", type: "get", requestId });
  if (!reply?.ok) {
    $("status").textContent = "This request is no longer waiting. You can close this window.";
    return;
  }
  request = reply.request;
  render();
  arm();
  const tick = () => {
    const left = Math.max(0, Math.ceil((reply.deadline - Date.now()) / 1000));
    $("countdown").textContent = `Denied automatically in ${left} s`;
  };
  tick();
  setInterval(tick, 500);
})().catch(() => {
  $("status").textContent = "The request could not be loaded, so nothing will be allowed.";
});
