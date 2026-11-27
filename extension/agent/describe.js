// SPDX-License-Identifier: AGPL-3.0-or-later
// Short human-readable labels for the tool timeline.

function clip(value, n = 80) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

const COMPUTER = {
  left_click: "Click", right_click: "Right-click", double_click: "Double-click", triple_click: "Triple-click",
  type: "Type text", screenshot: "Take screenshot", wait: "Wait", scroll: "Scroll", key: "Press keys",
  left_click_drag: "Drag", zoom: "Zoom in", scroll_to: "Scroll to element", hover: "Hover",
};

export function describeTool(name, args = {}) {
  switch (name) {
    case "computer": {
      const verb = COMPUTER[args.action] || "Use the page";
      let detail = "";
      if (args.action === "type" || args.action === "key") detail = clip(args.text, 60);
      else if (args.action === "scroll") detail = args.scroll_direction || "down";
      else if (args.action === "wait") detail = args.duration ? `${args.duration} s` : "";
      else if (args.ref) detail = String(args.ref);
      else if (Array.isArray(args.coordinate)) detail = `(${args.coordinate.join(", ")})`;
      return detail ? `${verb}: ${detail}` : verb;
    }
    case "navigate": return `Go to ${clip(args.url)}`;
    case "read_page": return "Read page structure";
    case "find": return `Find: ${clip(args.query, 60)}`;
    case "form_input": return "Fill a form field";
    case "get_page_text": return "Read page text";
    case "javascript_tool": return "Run JavaScript on the page";
    case "read_console_messages": return "Read console messages";
    case "read_network_requests": return "Read network requests";
    case "resize_window": return `Resize window to ${args.width}×${args.height}`;
    case "gif_creator": return `GIF recorder: ${clip(args.action, 30)}`;
    case "upload_image": return "Upload an image";
    case "file_upload": return "Upload files";
    case "browser_batch": return `Run ${Array.isArray(args.actions) ? args.actions.length : 0} actions`;
    case "update_plan": return "Propose a plan";
    case "tabs_context": return "List tabs";
    case "tabs_create": return "Open a new tab";
    case "tabs_close": return "Close a tab";
    case "shortcuts_list": return "List shortcuts";
    case "shortcuts_execute": return `Run shortcut ${clip(args.command || args.shortcutId, 40)}`;
    default: return `External tool: ${clip(name, 64)}`;
  }
}

/** Per-item status of a batch, inferred from the "[name] ..." result blocks. */
export function batchItems(args, result) {
  const actions = Array.isArray(args?.actions) ? args.actions : [];
  const done = result
    ? (result.content || []).filter((b) => b.type === "text" && /^\[[a-z_]+(:[a-z_]+)?\]/.test(b.text)).length
    : 0;
  return actions.map((a, i) => {
    let status = "running";
    if (result) {
      if (!result.isError || i < done) status = "ok";
      else status = i === done ? "error" : "skipped";
    }
    return { label: describeTool(a?.name, a?.input || {}), status };
  });
}
