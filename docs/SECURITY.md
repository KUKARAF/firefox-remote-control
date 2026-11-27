# Security

This extension lets a language model, and optionally remote MCP clients, act in your browser
with your signed-in sessions. This page says what it defends against, what it promises and
what it cannot prevent.

## Threat model

| Party | Trust | What it may try |
|---|---|---|
| You | trusted | |
| The model (sidebar or behind an MCP client) | untrusted | any tool call, including ones a web page talked it into |
| MCP client with the MCP token | untrusted, but admitted | any tool call, any session id, timing of prompts, flooding |
| Web pages and their frames | hostile | prompt injection, swapping content under an approval, faking fields, blocking the Stop button |
| A program or other local user that can reach the bridge address | hostile | posing as the bridge or the extension, exhausting connections |
| The LiteLLM proxy and model provider | trusted with what is sent to them | they see messages, page text and screenshots |

Out of scope: malware running as your user (it can read the Firefox profile and the token
file), a compromised Firefox, and other extensions with access to your pages.

## Who can use the MCP server

Anyone who holds the MCP token, and anyone whose LiteLLM key is allowed to use the
`firefox_bridge` server, drives **the same browser** with your logins. The
`X-Bridge-Session` header is a label chosen by the client, not an identity or a boundary: one
client can use another's session, tabs, standing grants and plan.

- Keep `allow_all_keys: false`, grant single keys, and verify that an ungranted key is refused
  (see [bridge/README.md](../bridge/README.md#access-control-in-litellm)).
- **LiteLLM per-tool limits do not apply inside `browser_batch`.** The gateway sees one call
  to `browser_batch`; the tools inside it run in the browser. A key that may use
  `browser_batch` may use every bridge tool, including `javascript_tool` and `file_upload`.
  Leave `browser_batch` out of any restricted tool list. Turning JavaScript off in the
  extension options also applies inside batches.

## What the extension guarantees

These are enforced in the extension, whatever the model or client says.

- **Tab scope.** Tools act only on tabs in the session's tab group.
- **No caller code in privileged realms.** Strings from the model, a client or a page are
  never evaluated in a content-script or extension realm. `javascript_tool` runs in the page's
  own world; if the page forbids eval it fails.
- **Permissions per site, per kind of action.** A standing "Always allow" covers one action,
  one host and port, one scheme (`https:` and `http:` are separate) and one surface (sidebar
  or remote). Running JavaScript, saving downloads and starting shortcuts have no standing
  grant. "Always ask" sites ask every time. Refusals stored for a site cover everything.
- **Approval is a pointer action in the popup.** The popup window takes focus when the agent
  chooses, so no key approves; Escape refuses. In the sidebar, Enter can allow once when
  focus is not in a field or on a control, and a standing grant always needs a click.
- **Back-off.** After three refused remote requests in a row (cancelled ones count), the
  popup stops appearing for 30 seconds, doubling up to 10 minutes. An approval or pressing
  Connect resets it.
- **Embedded frames.** Reading or sending input into a frame of another origin needs its own
  permission of the same kind, naming the page that embeds it. `about:blank`, `srcdoc` and
  `data:` frames count as their parent. Hidden foreign frames are left out of page trees.
  Captures are refused while a blocked or refused frame is visible, and ask first while an
  "always ask" frame is visible.
- **Approvals are bound to what you saw.** Commands are bound to the document that was there
  before the question. After a question was shown, clicks, form changes, uploads and typing
  are refused if the target or focused element changed. JavaScript is not run if the document
  changed. Blank tabs are free to read only when empty and without a site's origin.
- **Recording is reading.** Every GIF frame needs the `page.view` permission; saving a GIF asks every
  time; export prompts show a preview and the source sites. Recordings are erased on Stop,
  session end and bridge disconnect.
- **Blocked targets.** In tabs of the agent's groups, a blocking request listener cancels
  documents and frames on blocked sites, and every request to cloud metadata and link-local
  addresses, including redirects. This also applies while you browse in such a tab yourself.
  Tab lists shown to a model or client do not name blocked pages.
- **Stop.** A Stop on any remote session, or the toolbar popup's Stop, halts the whole remote
  surface: running calls are aborted, every later call is refused whatever session id it uses,
  shortcut runs started remotely are stopped, and plans and recordings are discarded. It stays
  so, also across restarts, until you press Connect. The on-page Stop button listens before
  any page script.
- **Remote plans** end on Stop, disconnect, a lost connection or 10 idle minutes, and never
  cover JavaScript. A shortcut started remotely runs under the remote permission rules,
  without gateway tools, and its confirmation shows the whole prompt and the start address.
- **Prompts show what is sent:** typed and form values (masked until revealed when the page
  calls the field secret), file names, sizes and image previews.

### Bridge connection

Protocol 2 is a mutual challenge-response with HMAC-SHA256 over two fresh 32-byte nonces. The
token is never sent. The extension answers no tool call until the other side has proved that
it knows the token. A program that takes the port while the bridge is down learns nothing it
can use. `serve` never prints tokens. Unauthenticated `/health` returns only
`{"status":"ok"}`.

## Residual risks

### Prompt injection

Text and images from pages go to the model, which may follow instructions in them. Nothing
here can tell an injected instruction from yours. The defences are the limits above and your
reading of each prompt. A grant, a plan or "act without asking" lets an injected model act
within it without further questions. Data read from one site can be carried to another
through a URL, typed text or an upload that you or a grant allow.

### Act without asking

With skip-permissions (sidebar mode or `bridgeSkipPermissions`) only the block list,
"always ask" sites, downloads, shortcuts, plan limits and the tab group still protect you.
`bridgeSkipPermissions` gives every holder of the MCP token your signed-in browser.

### javascript_tool

Approved code runs with all the page's powers: it can read anything the page can, including
`localStorage`, non-HttpOnly cookies and secrets on screen, send it anywhere the page may,
and act as you on that site. The output filter replaces what it recognises in results and
error text: values stored under credential names (object keys, name/value records,
`name=value` and JSON text), session cookies, web tokens, authorization values, some vendor
API keys, private keys, URL passwords, card numbers, IBANs, US social security numbers and a
result that is nothing but a long random-looking token. The output filter is incomplete and
trivially bypassed by encoding, splitting or renaming a value; an unnamed or short secret
passes. The page can lie about the result. Stop and cancellation do not interrupt code that
is already running. The document check compares the address and load time; it is made inside
the page, where a page that already controls its own world can interfere. Read the code in
the prompt, or turn the tool off.

### Synthetic input

Input is made with DOM events (`isTrusted` is false), and default actions are emulated.

- Pages can detect, ignore or treat it differently from real input, and can react to hover,
  focus or key events by moving things.
- The target check after a prompt compares the element and what its control says (tag, role,
  link or form target, name, button text). It does not detect changes of surrounding text or
  styling (the same button under a new question), changes behind an unchanged element, the
  drop end of a drag, or a page that changes between two strokes. Without a prompt (stored
  grant or plan) only the document is checked.
- Pages that change constantly may cause approved actions to be refused; retry.
- Cancelling stops keystrokes between strokes. A stroke being handled, a click or drag in
  progress, a form value and anything the page already did are not undone.

### Frames, captures and logs

- A screenshot, zoom or GIF frame includes the pixels of visible cross-origin frames from
  ordinary sites under the top page's read permission. Only blocked, refused and "always ask"
  frames are treated specially. Plan limits are not applied to pixels. Visibility is judged
  from the frame element's size, position and CSS `display`/`visibility`, once before and once
  after the capture; a frame that appears only in between can be captured. A covered or fully
  transparent frame counts as visible.
- `read_console_messages` and `read_network_requests` include messages and request URLs from
  a tab's embedded frames under the top page's permission. URLs can carry tokens.
- The origin check for a frame uses its address. A `data:` frame is attributed to its parent
  even if another frame navigated it there.

### Redaction

Hidden values are recognised by field type, autocomplete, names and labels, and by the shape
of the value (card numbers, codes of 6 to 8 digits, some key formats). A field once seen as
secret stays hidden in that document. A secret in a field that none of this recognises is
returned, as is a password that was already revealed before the extension first saw it with
no telling name. Page text (`get_page_text`, non-field elements), screenshots and console output
are **not** redacted. JavaScript results get only the partial filter described under
javascript_tool.

### Request blocking

The listener covers tabs already in an agent group. A new tab or window opened by an agent tab
is not covered until it joins the group (and may never join). Requests without a tab, such as
those of service workers, are not covered. Sub-resources on user-blocked sites (images,
scripts, fetches) are not cancelled. Hosts are matched by name: a public name that resolves
to a metadata or internal address (DNS rebinding) is not detected. Private network addresses
are allowed.

### In-page controls

A page can cover the on-page Stop button, for example with a dialog or a top-layer element,
or open a modal dialog that stalls it. Use the toolbar button, the sidebar's Stop or
Disconnect in the options. Disabling the extension always works.

### Approval prompts

Keyboard-only users cannot approve in the popup window (they can use the sidebar for sidebar
runs). A click you were about to make can still land on a popup after its 700 ms arming
delay. The back-off limits, but does not remove, the nuisance of repeated prompts.

### Bridge

- The handshake authenticates both ends **once; it does not protect the channel**. Plain `ws:`
  on loopback has no encryption or per-message authentication, and the proofs are not tied to
  an address. A man in the middle who can relay between the extension and a running bridge
  can take over the session after the handshake. Use `wss:` for anything but loopback.
- The bridge gives its proof to any client that sends a well-formed hello, which allows
  offline guessing. This is why both ends require 32 characters and the bridge rejects
  repetitive values; it cannot prove a chosen token is random. Use generated tokens. A leaked
  extension token lets its holder pose as either end.
- Denial of service: each connection may send up to 32 MiB before it is authenticated
  (the WebSocket server has one size limit for the whole connection). At most 8 handshakes
  (4 per address) are held, the oldest making room for the newest, and 64 connections in
  total. A local program that reconnects very fast can still delay or displace the extension,
  or use up the connection limit. Behind a reverse proxy all peers share one address; limit
  connections there too.

### Stored data

The LiteLLM key, the bridge token and permission records are unencrypted in the Firefox
profile. LiteLLM logging may keep tool results, including screenshots.
