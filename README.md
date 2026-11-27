# Remote Control for Firefox

An open-source (AGPL-3.0-or-later) AI browser agent for Firefox.

- **Sidebar chat.** An agent that looks at and operates web pages, using models served by
  your own [LiteLLM](https://docs.litellm.ai/) proxy. It can also use tools from LiteLLM's
  MCP gateway.
- **Remote control over MCP.** [`bridge/firefox_bridge.py`](bridge/firefox_bridge.py) is a
  single-file MCP server. Register it in LiteLLM, and MCP clients that are allowed to use it
  can drive your browser.

```
                       /v1/chat/completions, /mcp-rest/*
LiteLLM proxy  ◀───────────────────────────────────────────  extension (sidebar agent)
      │
      │ MCP Streamable HTTP                         WebSocket
      └───────────────▶  bridge/firefox_bridge.py  ◀───────  extension (background)
```

There is no telemetry. The extension connects to the LiteLLM and bridge addresses you
configure, and the agent loads the pages you let it visit.

> **This gives a language model control of a browser that is signed in to your accounts.**
> Web pages can try to steer the model (prompt injection). Read
> [docs/SECURITY.md](docs/SECURITY.md) first, and consider using a separate Firefox profile.

## Status

Early release (0.1.0). It is covered by unit tests, bridge tests and an end-to-end suite
that runs the extension in headless Firefox 160, with a real bridge and a fake LiteLLM.

Not yet tested: everyday headed use, HiDPI and page zoom, install-time permission prompts,
Firefox versions other than 160, a real model behind a real LiteLLM inside the browser, and
a remote or TLS bridge. The bridge was tried separately against a local LiteLLM 1.111.0 with
dummy keys. LiteLLM access control with a database has not been tested.

## Features

- Screenshots, clicks, typing, keys, scrolling, dragging and zoom
- Accessibility-style page tree with element references, text extraction and element search
- Navigation, form filling, file and image upload, window resizing, batched calls
- JavaScript execution (can be turned off), console and network request logs
- GIF recording of agent actions
- The agent works only in its own tab group
- Per-site permission prompts, plan approval, block list, managed policy, Stop controls
- Saved shortcuts, scheduled tasks, workflow recording, notifications

## Limitations compared with a Chrome debugger-based agent

Firefox extensions have no debugger protocol access, so:

- **Input is simulated** with DOM events. Some sites ignore it. It cannot open native file
  pickers or menus, apply CSS `:hover`, or use features that need a real user gesture.
- **JavaScript fails on pages whose Content Security Policy forbids `eval`.** There is
  deliberately no fallback, because it would run model-supplied code with the extension's
  privileges.
- Screenshots show page content only, not browser dialogs or native popups.
- The sidebar can only be opened by you.
- Scheduled tasks run only while Firefox is running.

It is a Manifest V2 extension: in our tests a Manifest V3 background page was suspended even
while its WebSocket was open. Desktop Firefox 142 or later is declared; Android is not
supported.

## Install the extension

From a clone of this repository (there is no build step):

1. Open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on…** and select `extension/manifest.json`.

A temporary add-on is removed when Firefox closes. A permanent install needs a build signed
by Mozilla, which this project does not provide yet. Note that Mozilla's review may object
to `javascript_tool`, which evaluates code in web pages.

## Set up the sidebar chat

In the extension's options page, enter your LiteLLM URL and key, test the connection and
choose a model that supports tool calls (and ideally vision). Remote addresses must use
`https:`. Open the sidebar from the toolbar button's popup, which also has a Stop control, or with
<kbd>Alt+Shift+R</kbd>.

To use tools from other MCP servers behind your LiteLLM, enable the MCP gateway option.

## Deploy the bridge

You need [uv](https://docs.astral.sh/uv/). Copy `bridge/firefox_bridge.py` to the machine
that should run it; dependencies are declared inside the file.

```bash
uv run firefox_bridge.py tokens          # create and print the two tokens
uv run firefox_bridge.py                 # serve on http://127.0.0.1:8765
uv run firefox_bridge.py litellm-config  # print the LiteLLM config.yaml snippet
uv run firefox_bridge.py systemd-unit    # print a systemd unit
```

In the extension options, enable the bridge, keep `ws://127.0.0.1:8765/ws` and paste the
**extension** token. Give the **MCP** token to LiteLLM:

```yaml
mcp_servers:
  firefox_bridge:                      # no hyphens in this name
    url: "http://127.0.0.1:8765/mcp"
    transport: "http"
    auth_type: "bearer_token"
    auth_value: os.environ/FIREFOX_BRIDGE_TOKEN
    timeout: 120
    allow_all_keys: false
```

LiteLLM and Firefox must both be able to reach the bridge. For a remote bridge, use TLS
(`wss://` for the extension) and add the public name with `--allowed-host`. See
[bridge/README.md](bridge/README.md) for reverse proxy, Docker, systemd and **access
control** instructions. Verify that a LiteLLM key without a grant cannot use the server.

## Development

```bash
node --test tests/unit/*.test.mjs   # extension unit tests
uv run tests/test_bridge.py         # bridge server tests
uv run tests/e2e/run_e2e.py -v      # headless Firefox, about 5 minutes
```

The design and module contracts are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). After
editing `extension/tools/schemas.json`, run `python3 scripts/sync_schemas.py`.

## Provenance

This independent project offers functionality similar to an existing proprietary Chrome
browser-agent extension. It was developed with AI coding agents. How independent the code is
from that extension:

- One agent analysed the extension and wrote a functional description. The coordinating
  agent read it. The first implementing agents worked from it and from shared contracts, and
  were instructed not to open the extension itself.
- Audits against the original then found that the description had carried too much detail.
  Parts of page reading, text clean-up, JavaScript output filtering, element finding,
  internal identifiers and tuning values followed the original too closely.
- These parts were rewritten or changed. The agents that rewrote the removed code were not
  given the description or the original. The rewrites were **not fully blind**: the agent
  rewriting page reading read the existing secret-field rules and kept their interface and
  several patterns, and old tests and remaining code showed the second agent some of the
  behaviour it was replacing. The coordinating agent made a first round of renames itself.
- A final targeted check found no remaining code items to fix. Such checks cannot prove that
  no similarity remains.
- Some tool names, parameters and limits are intentionally similar, so that models and
  clients behave predictably. The screenshot size budget follows public vision-model
  documentation.

No asset files from the original are included. This is not a legal opinion.

Not affiliated with or endorsed by Mozilla, LiteLLM or any model provider. Firefox is a
trademark of the Mozilla Foundation.

## License

Copyright (C) 2026 the Remote Control for Firefox contributors.

This program is free software: you can redistribute it and/or modify it under the terms of
the GNU Affero General Public License as published by the Free Software Foundation, either
version 3 of the License, or (at your option) any later version. It is distributed without
any warranty. See [LICENSE](LICENSE). If you run a modified bridge as a network service, the
AGPL requires you to offer its users the corresponding source.
