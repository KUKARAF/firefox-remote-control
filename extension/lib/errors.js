// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Every errorCode a tool result can carry. The scheme is "area.problem": the area is the
 * thing that failed, the problem says how, and both use lower_snake_case. A new code is
 * added here first (a unit test rejects codes that are not listed). Classic content
 * scripts cannot import this module, so they write the same strings out. The "bridge."
 * codes marked (server) are produced by bridge/firefox_bridge.py.
 */
export const ERROR_CODES = Object.freeze({
  "args.invalid": "an argument is missing or malformed",
  "url.invalid": "not a usable web address",

  "call.cancelled": "the call was cancelled",
  "run.stopped": "the agent run was stopped",
  "session.stopped": "the user pressed Stop; remote calls are refused",
  "session.ended": "the bridge session ended",

  "tool.failed": "an expected failure without a more precise code",
  "tool.crashed": "an unexpected exception",
  "tool.unknown": "there is no such tool here",
  "tool.disabled": "the user turned the tool off",
  "tool.unavailable": "the tool is unknown or disabled for remote calls",
  "gateway.failed": "an external MCP gateway tool failed",

  "permission.refused": "permission was not granted",
  "plan.declined": "the user did not approve the plan",

  "site.blocked": "the site is blocked",
  "site.check_failed": "the safety check could not be completed",
  "site.blocked_after_action": "the tab reached a blocked site during the call",

  "tab.gone": "the tab no longer exists",
  "tab.unavailable": "the tab cannot be inspected",
  "tab.outside_session": "the tab is not in the session's group",

  "page.restricted": "the agent may not act on this kind of page",
  "page.unscriptable": "the browser does not let page tools run there",
  "page.replaced": "the document changed after it was looked at",
  "page.site_changed": "the tab or frame moved to another site",
  "page.unloaded": "the page went away while a command ran",
  "page.unreachable": "the page tools could not be reached",
  "page.timeout": "the page did not answer in time",
  "page.failed": "a page command threw",
  "page.unknown_command": "the page tools do not know the command",
  "page.no_text": "no readable text was found",
  "navigation.failed": "the browser could not navigate",
  "navigation.held_by_page": "the page asks to be kept open (beforeunload)",

  "frame.hidden": "a hidden foreign frame",
  "frame.too_deep": "frames are nested too deeply",
  "frame.blocks_capture": "a visible frame forbids capturing the page",

  "element.unknown_ref": "the reference is unknown or the element is gone",
  "element.none_at_point": "there is no element at the coordinate",
  "element.disabled": "the element is disabled",
  "element.read_only": "the element is read-only",
  "element.bad_value": "the value does not suit the element",
  "element.no_such_option": "the list has no such option",
  "element.value_rejected": "the page did not take the value",
  "element.unsupported": "the element cannot be set this way",

  "input.origin_mismatch": "the focused page is not on the expected origin",
  "input.zoom_shortcut": "browser zoom shortcuts cannot be sent",

  "capture.failed": "the tab could not be captured",

  "upload.not_file_input": "the target is not a file input",
  "upload.too_many_files": "the input takes a single file",
  "upload.too_large": "the files are too large to transfer",
  "upload.image_missing": "no stored image has that ID",
  "upload.failed": "the page did not receive the file",

  "script.failed": "the JavaScript threw or could not be run",
  "script.csp_blocked": "the page's policy forbids eval",
  "script.disabled": "the user turned JavaScript off",
  "script.timeout": "the JavaScript did not finish in time",

  "find.not_permitted": "reading the page was not permitted",
  "find.failed": "the page could not be searched",
  "find.nothing_matched": "no element fits the description",

  "gif.empty": "there are no recorded frames",
  "gif.save_failed": "the GIF could not be saved",

  "shortcut.unknown": "there is no such shortcut",
  "shortcut.too_long": "the prompt is too long to confirm",
  "shortcut.changed": "the shortcut changed during confirmation",
  "shortcut.start_failed": "the shortcut could not be started",

  "batch.invalid": "the list of actions is malformed",
  "batch.unavailable": "batches cannot be run here",
  "batch.unknown_tool": "an action names an unavailable tool",
  "batch.cancelled": "the batch was cancelled",
  "batch.step_failed": "an action failed",
  "batch.crashed": "an action threw",
  "batch.site_blocked": "an action met a blocked site",
  "batch.blocked_after_action": "an earlier action led to a blocked site",

  "bridge.bad_call": "a malformed tool call frame",
  "bridge.busy": "too many calls are running",
  "bridge.extension_failed": "the extension failed to run the call",
  "bridge.result_too_large": "the result exceeds the frame limit",
  "bridge.call_too_large": "(server) the arguments exceed the frame limit",
  "bridge.disconnected": "(server) the extension connection was lost",
  "bridge.not_connected": "(server) no extension is connected",
  "bridge.timeout": "(server) the browser did not answer in time",
  "bridge.bad_result": "(server) the extension sent a malformed result",
  "bridge.bad_session": "(server) the session header is invalid",
});

/** An expected tool failure. `code`, one of ERROR_CODES, becomes the result's errorCode. */
export class ToolError extends Error {
  constructor(message, code = "tool.failed") {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}
