# Architecture and module contracts

Remote Control for Firefox is an AGPL-3.0-or-later browser agent. It has a sidebar chat that
talks to a LiteLLM proxy, and a remote-control path so that any MCP client (normally through
LiteLLM's MCP gateway) can drive the browser.

```
LiteLLM proxy ──/v1/chat/completions, /mcp-rest/*──▶ extension (sidebar agent)
     │
     └─MCP Streamable HTTP──▶ bridge/firefox_bridge.py ◀──WebSocket /ws── extension (background)
```

## Ground rules

- Manifest V2, persistent background, desktop Firefox >= 142. No build step, no bundler,
  no npm runtime dependencies, no remote code, no minified or vendored third-party code.
- Plain ES modules. The background is `background/background.html` loading
  `background/main.js` as a module. Extension pages use modules too. Content scripts are
  classic scripts (wrap in an IIFE, guard against double injection).
- Use the `browser.*` promise API.
- Never evaluate a caller-supplied string (model, MCP client or page) in a content-script or
  extension realm: those can use the extension's storage and messaging. `javascript_tool` runs in
  the page's MAIN world only; if the page's CSP forbids eval it fails with `script.csp_blocked`.
  `tabs.executeScript({code})` is for constant code only.
- Every source file starts with `// SPDX-License-Identifier: AGPL-3.0-or-later` (or the
  comment syntax of that language).
- Never use `innerHTML` with data that is not a literal. Page content, tool output and model
  output are untrusted.
- No telemetry. The only network destinations are the user's LiteLLM URL and bridge URL.
- Remote URLs must be `https:`/`wss:`. Plain `http:`/`ws:` only for loopback.
- Modules that do logic should be importable in Node for unit tests (touch `browser` only
  inside functions, not at import time). Unit tests: `tests/unit/<area>.test.mjs`, run with
  `node --test`. Do not add a package.json dependency.
  End-to-end tests in real headless Firefox: `uv run tests/e2e/run_e2e.py`.

## Source layout

| Area | Files |
|---|---|
| core | `extension/manifest.json`, `background/`, `lib/`, `tools/registry.js`, `tools/tabs.js`, `tools/navigate.js`, `tools/window.js`, `tools/batch.js`, `tools/plan.js`, `icons/` |
| page | `content/a11y-tree.js`, `content/page-actions.js`, `tools/computer.js`, `tools/screenshot.js`, `tools/read.js`, `tools/find.js`, `tools/form.js`, `tools/upload.js` |
| devtools | `content/console-hook.js`, `content/console-relay.js`, `tools/javascript.js`, `tools/console.js`, `tools/network.js`, `tools/gif.js`, `tools/gif-encoder.js` |
| safety | `safety/`, `content/indicator.js`, `pages/`, `options/`, `managed-schema.json` |
| chat | `agent/`, `sidebar/` |
| automations | `automations/`, `tools/shortcuts.js` |
| bridge | `bridge/` (Python and its docs), `extension/bridge/client.js` |

`extension/tools/schemas.json` is the single source of truth for tool definitions. After
changing it, run `scripts/sync_schemas.py`.

## Tool modules

Each `tools/*.js` module exports `handlers`:

```js
export const handlers = {
  navigate: async (args, ctx) => ToolResult,
};
```

`tools/gif.js` additionally exports `recordAction({tool, args, ctx, result, tabId})`, which
the registry calls (awaited, errors swallowed) after each successful `computer` or
`navigate`. `args` are the original arguments.

```js
// ToolResult
{ output?: string,
  images?: [{ data: base64String, mimeType: "image/jpeg"|"image/png"|"image/gif", imageId?: string }],
  content?: Block[],        // only browser_batch: preassembled blocks, used instead of output/images
  isError?: boolean, errorCode?: string,
  tabId?: number }          // tab the call executed on
// Block = {type:"text", text} | {type:"image", data, mimeType}
```

Handlers report expected failures by throwing `ToolError(message, errorCode)` from
`lib/errors.js` (`export class ToolError extends Error { code }`). The registry converts
thrown errors to `{isError:true}` results. All user- or model-visible text is original.

Error codes are named `area.problem` (for example `tab.outside_session`). `ERROR_CODES` in
`lib/errors.js` lists them all, including those of the bridge server; add a code there before
using it (`tests/unit/errors.test.mjs` checks this).

## Registry (core)

`tools/registry.js`:

```js
export async function executeTool(name, args, ctx) // -> {content: Block[], isError: boolean, errorCode?: string}
export async function listToolSchemas(surface)     // "chat"|"bridge" -> entries of schemas.json, minus tools disabled in settings
export function endActivity(sessionId)             // hide the indicator now and mark the group done
export function disposeSession(sessionId)          // drop the session's cached images, recordings and plan, then endActivity
revokeSessions(prefix)             // withdraw plans and recordings of matching sessions
```

`disposeSession` is for a session that is over: the chat calls it for a discarded or finished
conversation, the bridge on `session_end`. Call it before releasing the tab group, because it
sets the group's status.

It coerces numeric strings and "true"/"false" according to the schema, drops `null`
optionals, checks required fields, runs the handler, calls `recordAction`, appends for the
`bridge` surface a "tab context" text block (JSON-encoded titles and URLs with `<`, `>`,
U+2028, U+2029, U+0085 escaped), and enforces the post-call blocked-URL check
(`ctx.gate.checkAfter`), discarding output if it fails.

`createContext(options)` (also exported by the registry) builds `ctx`:

```js
{
  surface: "chat" | "bridge",
  sessionId: string,          // one tab group per session
  sessionName: string,        // tab group title
  toolUseId: string,
  currentTabId?: number,      // default tab for the chat surface
  signal: AbortSignal,
  permissionMode: "confirm_each" | "plan_first" | "no_prompts",
  plan: { approved: boolean, domains: Set<string> },   // mutable, owned by the caller per session
  promptUser?: (request) => Promise<PermissionAnswer>, // chat supplies this; bridge omits it and safety opens a popup window
  llmComplete?: ({system, user, maxTokens}) => Promise<string>,  // small model, optional
  images: Map,                // imageId -> {data, mimeType}; per session, capped by the registry owner
  gate: Gate,                 // see Safety
  tabs: TabGroups,            // see Tab groups
  settings: object            // snapshot from lib/settings.js
}
```

`createContext({surface, sessionId, sessionName, toolUseId, currentTabId, signal,
permissionMode, plan, promptUser, llmComplete})` fills in `images`, `gate`, `tabs`,
`settings`. It is `async`. `images` and `plan` persist per sessionId. The `bridge` surface
always gets `permissionMode: "confirm_each"` no matter what the caller passes.

## Tab groups (core), `lib/tab-groups.js`

The agent may only touch tabs in its session's group. A registry in `storage.local` is the
source of truth; `browser.tabs.group`/`tabGroups` mirror it. A user dragging a tab into the
group adds it; dragging it out removes it. `export const tabGroups`:

```js
ensureGroup(sessionId, {name, createIfEmpty, adoptTabId?}) // -> {groupId, tabIds} | null
adoptTab(sessionId, tabId, name)   // only called for user gestures (chat sidebar)
listTabs(sessionId)                // -> [{tabId, title, url}]
createTab(sessionId, url?)         // -> tabId
closeTab(sessionId, tabId)
assertMember(sessionId, tabId)     // throws ToolError("...valid ids...", "tab.outside_session")
sessionForTab(tabId)               // -> sessionId | null
tabIds(sessionId)                  // -> number[]
setStatus(sessionId, "working"|"waiting"|"done"|"idle")  // group title prefix
release(sessionId)                 // forget session, ungroup its tabs, do not close them
onChange(listener)
```

## Safety (safety area), `safety/gate.js`

```js
export function createGate(ctx)   // -> Gate
// Gate:
await gate.checkUrl(url)          // category check only; throws ToolError("...", "site.blocked")
const grant = await gate.require(type, {tabId?, url?, actionData?})
await grant.verify()              // re-reads the tab URL; throws ToolError(code "page.site_changed") if the host changed
await gate.checkAfter(tabId)      // throws ToolError(code "site.blocked_after_action") if tab URL/pendingUrl is blocked
await gate.requestPlan({domains, approach}) // -> {approved: boolean}; on approval mutates ctx.plan
```

`gate.frameStatus(url)` returns `"blocked" | "ask" | "ok"` without prompting (used before
captures). Grants carry `prompted`. `safety/gate.js` also exports `redactTabList(tabs)`, which
every tab list shown to a model or client must use, and `resetDenialBackoff()`.

`type` is one of `site.visit`, `site.cross`, `page.view`, `page.pointer`, `page.keys`, `page.attach`,
`page.script`, `debug.console`, `debug.network`, `agent.shortcut`, `disk.save`. Stored records
that name any other type are ignored. With `tabId` and no `url`, the gate reads the tab URL. `require` runs
the category check and the permission engine, prompts if needed, and throws
`ToolError(..., "permission.refused")` on refusal. `actionData` is
`{screenshot?: {data, mimeType, width, height}, coordinate?, start?, text?, code?}`.

`PermissionRequest` passed to `ctx.promptUser`:
`{id, type, url, host, actionData?, allowAlways: boolean, plan?: {domains:[{host, category}], approach: string[]}}`.
`PermissionAnswer`: `{allowed: boolean, duration?: "once"|"always"}`. Plan requests have
`type: "agent.plan"`. If `promptUser` is absent, safety opens `pages/permission.html` in
a popup window, serialised, auto-denying after 30 s. `actionData` may also hold `masked` (hide
`text` until revealed), `files: [{name, mimeType, size?, thumbnail?}]` and `frameOf` (the
page embedding the frame that is asked about).

`safety/gate.js` also exports `isRestrictedUrl(url)` (about:, moz-extension:, view-source:,
AMO and other pages extensions cannot script). `safety/prompt-window.js` exports
`initSafety()` which core calls once in the background (message listeners for the popup,
storage migration, etc).

`require` and `checkUrl` are the only places that decide permissions. `no_prompts` never
applies to the bridge surface unless the user enabled the setting `bridgeSkipPermissions`
(default false), and never to "always ask" category sites.

## Visual indicator (safety), `safety/indicator-controller.js`

```js
initIndicator({onStop})                 // core calls once; onStop(sessionId) is called on a real user Stop click
showActive(tabId, sessionId)            // framed page + corner dock with Stop on tabId, quiet dock on other group tabs
hide(sessionId)
async withHidden(tabId, fn)             // hide all agent overlays around captures, reads and click dispatch
moveCursor(tabId, x, y)
```

Core calls `showActive`/`hide` around tool calls. Page tools call `withHidden` and
`moveCursor`. All of these must never throw. The Stop control exists for bridge sessions too.

## Page area contracts

Element references are `ref_N` in the top frame and `f<frameId>_ref_N` in a child frame; the
background parses the prefix and sends the bare `ref_N` to that frame. N starts at a random
multiple of 1000 in every document, so a reference kept from before a navigation or reload
is unknown in the new document instead of silently naming another element. Tools and tests
must treat refs as opaque.

`find` asks the small model, when there is one, for one JSON object
`{picks: [{ref, because}], more, none_reason}`. Only references present in the tree are used;
roles and labels come from the tree, and the model's free text is cut to one quoted line. At
most 12 candidates are returned. An unusable reply falls back to the local word matcher.

`content/a11y-tree.js` publishes `globalThis.__rcfA11y` for `page-actions.js`: `docId`,
`generate(options)`, `pageText()`, `lookup(ref)`, `refFor(el)`, `nameOf(el)`,
`isSensitive(el)`, `isVisible(el)`, `isOwnOverlay(el)`, `shadowRootOf(el)`,
`composedParent(node)`, `composedChildren(el)`, `frameIdOf(el)` and `clean(text, max)`.
Roles follow HTML-AAM and WAI-ARIA, names the Accessible Name and Description Computation.

A tree line is `<ref> <role> ["name"] [key="value"] [key=number] [flag]`, indented one space
per level. All page strings are cleaned (no line breaks or invisible characters), cut to a
fixed length and JSON-quoted. A secret value is the unquoted `value=[redacted]`. Visible
text is listed as `<ref> text "..."` with the ref of its block. Hidden content is left out,
except that the full tree lists hidden file inputs (flag `hidden`). One frame returns at
most 10,000 lines; a select lists at most 40 options.

`generate` returns `{lines, frames: [{index, frameId, depth, visible}], records?,
viewport, truncatedNodes}`, or `error: "element.unknown_ref"`. `pageText` returns
`{title, url, source, text}`. It chooses the content by prose mass: link text weighs
nothing, short scraps little, navigation and asides nothing; starting at the body it steps
into a container child while that child holds at least 70% of the mass.

`tools/screenshot.js` exports:
`captureScreenshot(tabId, ctx) -> {data, mimeType, width, height, imageId}` (stores it in
`ctx.images` and records the screenshot-to-viewport mapping),
`toCssCoords(tabId, [x,y]) -> [x,y]`, and `captureRaw(tabId) -> {data, mimeType, width,
height, viewportWidth, viewportHeight, devicePixelRatio}` (no id, no mapping update; used
by GIF and recorder).

Content scripts in the page area are injected from the manifest at `document_start`, all
frames, `match_about_blank`: `content/sensitive-rules.js`, `content/a11y-tree.js`, then
`content/page-actions.js`.

Child frames of another origin need their own `gate.require` of the same type
(`requireFrame` in `tools/read.js`). Every document has a random id (page command `doc`);
page commands sent with `expectDoc` fail in any other document, and with `expectKey` (from
`probe`/`focusKey`, used after the user was asked) fail if the target element changed.
Captures go through `guardedCapture`. `safety/request-guard.js` cancels blocked requests from
agent tabs.
`content/console-relay.js` (devtools) also at `document_start`. `content/indicator.js`
(safety) at `document_start`, top frame only. `content/console-hook.js` is a MAIN-world hook;
how it is injected is the devtools area's choice (it may need `web_accessible_resources` or
dynamic registration from `initDevtools()`).

`tools/console.js` exports `initDevtools()` and `tools/network.js` exports `initNetwork()`;
core calls both once at background start.

Content-script messages are namespaced by `msg.ns`: `"page"`, `"console"`, `"indicator"`,
`"recorder"`. Background listeners must ignore other namespaces and must validate `sender`.

## Settings (core), `lib/settings.js`

```js
export const DEFAULTS
export async function getSettings()
export async function setSettings(patch)
export function onSettingsChanged(listener)
```
Stored under `storage.local.settings`.

| key | default |
|---|---|
| `litellmUrl` | `""` |
| `litellmKey` | `""` |
| `model` | `""` |
| `smallModel` | `""` |
| `modelSupportsVision` | `true` |
| `contextWindow` | `200000` |
| `maxAgentSteps` | `100` |
| `systemPromptExtra` | `""` |
| `mcpGatewayEnabled` | `false` |
| `mcpGatewayServers` | `[]` (server ids or names to import; empty = all) |
| `mcpGatewayExcludeServers` | `["firefox_bridge"]` |
| `bridgeEnabled` | `false` |
| `bridgeUrl` | `"ws://127.0.0.1:8765/ws"` |
| `bridgeToken` | `""` |
| `browserName` | `""` |
| `bridgeSkipPermissions` | `false` |
| `javascriptToolEnabled` | `true` |
| `notificationsEnabled` | `false` |
| `permissionMode` | `"confirm_each"` |
| `blocklist` | object, owned by safety: `{blocked: string[], alwaysAsk: string[]}`; safety supplies its default when unset (`null` in DEFAULTS) |

`lib/urls.js` (core) exports `isLoopbackHost(host)`, `isSecureEndpoint(url)` (https/wss
anywhere, http/ws loopback only).

## Chat <-> background

The agent loop runs in the **background** so it survives the sidebar closing and can serve
scheduled tasks. The sidebar is a view. `agent/service.js` exports:

```js
initAgentService()   // core calls once; handles runtime.onConnect ports named "sidebar"
runAgentTask({prompt, tabId, model?, skipPermissions?, title?, unattended?}) // -> Promise<{status:"completed"|"failed"|"cancelled", messages, error?}>
stopAgentSession(sessionId)   // resolves quietly if unknown
```

The sidebar-to-agent port protocol is private to the chat area. Chat session ids start with
`chat-`, bridge session ids with `bridge-`, so core's `onStop(sessionId)` can route to
`stopAgentSession` or `bridgeClient.stopSession`.

The chat takes the window's active tab into its group when the user sends a message, except
`moz-extension:` pages, which cannot be automated; it then works in a new tab.

The gateway: chat runs its own tool loop (never `require_approval:"never"`, which drops
images). Browser tools run locally through `executeTool`. Extra tools come from
`/mcp-rest/tools/list` when enabled.

## Automations

`automations/index.js` exports `initAutomations({runAgentTask})` (alarms, notification
clicks, runtime messages). `automations/shortcuts.js` exports CRUD:
`listShortcuts()`, `getShortcut(idOrCommand)`, `saveShortcut(record)`,
`deleteShortcut(id)`, `exportShortcuts()`, `importShortcuts(json)`, `recordUsage(id)`,
`expandCommand(text)` (returns the text with a leading `/command` replaced by its prompt).
`automations/notify.js` exports `notify({title, message, tabId?, sound?})` (respects
`notificationsEnabled`). `automations/recorder.js` handles workflow recording (its screenshots
are taken inside `withHidden`) and exposes
runtime messages `{ns:"recorder", type:"start"|"stop"|"pause"|"resume"|"status"|"deleteStep"|"save", ...}`;
its content script is `content/recorder.js` (owned by automations, injected on demand).
UI pages for managing shortcuts, scheduled tasks, logs and recording live in
`automations/ui/` (`automations/ui/manage.html`), linked from the options page and sidebar.
Scheduled tasks never skip permission checks unless the user explicitly opts in per task.

## Bridge WebSocket protocol v2

JSON text frames. Extension connects to `bridgeUrl`. The token is never sent. Nonces are 32
random bytes as 64 lower-case hex characters; proofs are hex HMAC-SHA256 with the token as key.

1. ext → bridge, first frame:
   `{type:"hello", protocol:2, nonce, browser:{instanceId, name, version, extensionVersion}}`
2. bridge → ext: `{type:"challenge", nonce, proof}` with
   `proof = HMAC(token, "rcff-bridge|" + clientNonce + "|" + serverNonce)`.
3. The extension verifies it (on a mismatch it closes and waits for the user), then
   ext → bridge: `{type:"auth", proof}` with
   `proof = HMAC(token, "rcff-extension|" + serverNonce + "|" + clientNonce)`.
4. bridge verifies, then bridge → ext: `{type:"welcome", protocol:2, serverVersion}`. The
   extension processes no `tool_call` before a `welcome` that follows a verified proof. On
   failure the bridge closes with 4001 (bad proof), 4002 (protocol mismatch / bad frame /
   handshake timeout). A newer authenticated connection replaces the old one, which is closed
   with 4003; the replaced extension must not auto-reconnect.
5. bridge → ext: `{type:"tool_call", id, tool, args, session:{id, name}}`. `session.id` is
   `[A-Za-z0-9_.-]{1,64}`; default `default`. The extension prefixes it with `bridge-`.
6. ext → bridge: `{type:"tool_result", id, content: Block[], isError, errorCode?}`
7. bridge → ext: `{type:"cancel", id}`, `{type:"session_end", sessionId}`
8. Either direction after the handshake: `{type:"ping"}` → `{type:"pong"}`. The extension pings
   every 20 s and reconnects after 60 s of silence. Backoff 2 s × 1.5, 20 % jitter, cap 60 s,
   plus an alarm watchdog.

Tokens have at least 32 characters (both ends refuse shorter ones).

Nothing in this protocol can change permission mode or approve anything. Max frame 32 MiB.

`extension/bridge/client.js` exports:
`initBridge()` (reads settings, reacts to changes, handles runtime messages
`{ns:"bridge", type:"status"}` → `{state:"disabled"|"connecting"|"connected"|"error"|"replaced"|"stopped", error?}`,
`{ns:"bridge", type:"reconnect"}`, `{ns:"bridge", type:"disconnect"}`; broadcasts
`{ns:"bridge", type:"statusChanged", status}`), and `stopSession(sessionId)` (cancel
**all** bridge calls and reject every further one until the user reconnects; takes any
`bridge-` prefixed id; the state survives restarts). A Stop, a disconnect or a lost connection
withdraws bridge plan approvals and recordings (`revokeSessions("bridge-")`). It creates contexts with
`createContext({surface:"bridge", sessionId, sessionName, toolUseId, signal})`.

## Bridge server

`bridge/firefox_bridge.py`: ONE file, PEP 723 inline dependencies, `uv run`. Serves MCP
Streamable HTTP at `/mcp` (bearer token) and the extension WebSocket at `/ws` (separate
token) on one port, binding 127.0.0.1 by default. It embeds a copy of the `bridge`-surface
tool definitions from `extension/tools/schemas.json`; `scripts/sync_schemas.py` regenerates
the embedded block and a test fails if they drift. In LiteLLM the server key must be
`firefox_bridge` (no hyphen).

## Page-to-options links

Options page: `options/options.html` (`options_ui`, open in tab). It links to
`automations/ui/manage.html`. Sidebar: `sidebar/sidebar.html`.
