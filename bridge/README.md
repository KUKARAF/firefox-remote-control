# Firefox bridge

`firefox_bridge.py` lets any MCP client, normally through LiteLLM's MCP gateway, drive the
Firefox extension. The whole server is this one file: copy it to a machine that has
[uv](https://docs.astral.sh/uv/) and run it. Dependencies are declared inside the file
(PEP 723).

```
MCP client ─▶ LiteLLM ──MCP Streamable HTTP, /mcp──▶ firefox_bridge.py ◀──WebSocket, /ws── Firefox
```

| Path | Who | Authentication |
|---|---|---|
| `/mcp` | LiteLLM or another MCP client | `Authorization: Bearer <MCP token>` |
| `/ws` | the extension | mutual challenge-response with the extension token, which is never sent |
| `/health` | monitoring | none for `{"status":"ok"}`; with the MCP token also version and whether a browser is connected |

> **Whoever holds the MCP token, or a LiteLLM key that can use this server, controls your
> logged-in browser.** Treat both like your passwords. Read
> [Access control](#access-control-in-litellm) before connecting LiteLLM.

## Quick start (everything on one machine)

```bash
uv run firefox_bridge.py tokens    # creates the tokens if needed and prints them
uv run firefox_bridge.py           # serves on http://127.0.0.1:8765
```

In the extension options, enable the bridge, keep the URL `ws://127.0.0.1:8765/ws` and paste
`FIREFOX_BRIDGE_EXTENSION_TOKEN`. Give `FIREFOX_BRIDGE_TOKEN` to LiteLLM.

## Tokens

There are two different tokens, so that a leak on one side does not open the other.

| Environment variable | Used by |
|---|---|
| `FIREFOX_BRIDGE_TOKEN` | LiteLLM / MCP clients |
| `FIREFOX_BRIDGE_EXTENSION_TOKEN` | the extension |

Environment variables take precedence. A token that is not in the environment is read from
`$XDG_CONFIG_HOME/firefox-bridge/tokens.json` (default `~/.config/...`, mode 0600; change with
`--token-file` or `FIREFOX_BRIDGE_TOKEN_FILE`). If it is not there either, it is generated,
and saved. `serve` never prints a token, so none ends up in the journal or in container logs;
it only says that it made one. Use `tokens` to read them.

- Show them again: `uv run firefox_bridge.py tokens`
- Replace the stored ones: `uv run firefox_bridge.py tokens --rotate`, then restart the
  bridge and update LiteLLM and the extension. Tokens set in the environment are not rotated.

Tokens need at least 32 ASCII characters without spaces, must not be repetitive, and the two
must differ. Use random values: anyone who can reach `/ws` can ask the bridge for one proof and
try guesses against it offline, which is only harmless if the token cannot be guessed.
Generated tokens have 256 random bits.

The extension and the bridge speak protocol 2 and must be updated together. See
[../docs/SECURITY.md](../docs/SECURITY.md) for what the handshake does and does not protect.

## Commands and options

```
uv run firefox_bridge.py [serve] [options]
uv run firefox_bridge.py tokens [--rotate]
uv run firefox_bridge.py litellm-config [--url URL]
uv run firefox_bridge.py systemd-unit [--system] [--uv PATH] [--script PATH] [-- serve options]
```

| `serve` option | Environment | Default |
|---|---|---|
| `--host` | `FIREFOX_BRIDGE_HOST` | `127.0.0.1` |
| `--port` | `FIREFOX_BRIDGE_PORT` | `8765` |
| `--allowed-host NAME[:PORT]` (repeatable) | `FIREFOX_BRIDGE_ALLOWED_HOSTS` (comma list) | loopback names and the bind address |
| `--tls-cert`, `--tls-key` | `FIREFOX_BRIDGE_TLS_CERT`, `FIREFOX_BRIDGE_TLS_KEY` | no TLS |
| `--behind-proxy`, `--insecure` | | off |
| `--call-timeout` seconds | `FIREFOX_BRIDGE_CALL_TIMEOUT` | `110` |
| `--auth-timeout` seconds (whole handshake) | | `10` |
| `--max-concurrent-calls` | | `16` |
| `--log-level` | | `info` |

**Binding.** On a non-loopback address the bridge refuses to start without TLS unless you pass
`--behind-proxy` (a TLS proxy, VPN or private container network protects the port) or
`--insecure` (you accept that tokens and page contents travel in clear text). Both flags only
lift that refusal. They do not add protection, so also firewall the port.

**Host allowlist.** Requests whose `Host` header is unknown get HTTP 421. Add every name that
LiteLLM or Firefox uses to reach the bridge. An entry without a port matches any port, and
`name:port` matches only that port. `X-Forwarded-*` headers are ignored.

## Deployment

Both sides must reach the bridge: LiteLLM at `/mcp` and your Firefox at `/ws`. A remote or
containerised LiteLLM cannot use your computer's `127.0.0.1`.

The extension accepts plain `ws://` only for loopback. For any other host it needs `wss://`
with a certificate that Firefox already trusts. Self-signed certificates fail without a prompt.

### On a server, behind a TLS reverse proxy (recommended for remote use)

Run the bridge on the server's loopback interface and tell it the public name:

```bash
uv run firefox_bridge.py --allowed-host bridge.example.com
```

Caddy:

```
bridge.example.com {
    reverse_proxy 127.0.0.1:8765
}
```

nginx (inside a TLS `server` block):

```nginx
location / {
    proxy_pass http://127.0.0.1:8765;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;  # map $http_upgrade $connection_upgrade { default upgrade; '' close; }
    proxy_read_timeout 180s;      # replies are single JSON bodies, so allow a full tool call
    proxy_send_timeout 180s;
    client_max_body_size 25m;     # file_upload sends file bytes inline
}
```

- Any other proxy in the path also needs a read timeout above `--call-timeout`.
- If only your own network or VPN needs the bridge, restrict `/mcp` and `/ws` there. LiteLLM
  and your Firefox are the only clients.
- If the proxy runs elsewhere (another host or container), the bridge needs
  `--host 0.0.0.0 --behind-proxy --allowed-host bridge.example.com`, and only the proxy
  should be able to reach port 8765.
- Do not strip or add an `Origin` header. The bridge rejects web origins on `/ws` and any
  origin on `/mcp`.

### Direct TLS, without a proxy

```bash
uv run firefox_bridge.py --host 0.0.0.0 --allowed-host bridge.lan \
  --tls-cert /etc/ssl/bridge/fullchain.pem --tls-key /etc/ssl/bridge/privkey.pem
```

Restart the bridge after renewing the certificate.

### LiteLLM in Docker, bridge on the host

The container must reach an address the bridge listens on. For example, bind to the Docker
bridge address and use the name LiteLLM will send:

```bash
uv run firefox_bridge.py --host 172.17.0.1 --behind-proxy --allowed-host host.docker.internal
```

The LiteLLM URL is then `http://host.docker.internal:8765/mcp` (on Linux add
`--add-host=host.docker.internal:host-gateway` to the container). Firefox on the same host must
then use TLS or a loopback proxy, because the bridge no longer listens on 127.0.0.1. If you
need both, `--host 0.0.0.0 --behind-proxy` plus a firewall rule also works.

### systemd

User service, no root needed:

```bash
uv run /opt/or/any/path/firefox_bridge.py tokens          # create and show the tokens
mkdir -p ~/.config/systemd/user
uv run /opt/or/any/path/firefox_bridge.py systemd-unit -- --allowed-host bridge.example.com \
  > ~/.config/systemd/user/firefox-bridge.service
systemctl --user daemon-reload
systemctl --user enable --now firefox-bridge
loginctl enable-linger                                     # keep running after logout
```

System service with an unprivileged dynamic user:

```bash
sudo install -Dm755 firefox_bridge.py /opt/firefox-bridge/firefox_bridge.py
sudo install -m755 "$(command -v uv)" /usr/local/bin/uv
uv run /opt/firefox-bridge/firefox_bridge.py systemd-unit --system \
  | sudo tee /etc/systemd/system/firefox-bridge.service >/dev/null
sudo systemctl daemon-reload && sudo systemctl enable --now firefox-bridge
sudo cat /var/lib/firefox-bridge/firefox-bridge/tokens.json
```

The tokens are never written to the journal; read them from the file above. You can instead
set them in `/etc/firefox-bridge.env` (mode 0600, root) before the first start. The
first start also needs network access so that uv can download the dependencies.

## LiteLLM

The server key **must be `firefox_bridge`**. A `-` is LiteLLM's tool prefix separator and the
proxy refuses to start with it.

### config.yaml

`uv run firefox_bridge.py litellm-config --url https://bridge.example.com/mcp` prints:

```yaml
mcp_servers:
  firefox_bridge:                      # keep this name: "-" is LiteLLM's tool prefix separator
    server_id: "firefox_bridge"        # pinned so key grants survive URL changes
    url: "https://bridge.example.com/mcp"
    transport: "http"                # Streamable HTTP
    auth_type: "bearer_token"
    auth_value: os.environ/FIREFOX_BRIDGE_TOKEN
    timeout: 120                     # keep above the bridge --call-timeout
    description: "Control the user's Firefox"
    extra_headers: ["x-bridge-session"]   # optional: forward the client's session header
    # Whoever can use this server drives your logged-in browser.
    allow_all_keys: false
    available_on_public_internet: false
```

`available_on_public_internet: false` limits the server to clients that LiteLLM considers
internal. If your own clients reach LiteLLM from a public address, they will not see it.
Decide this deliberately.

Set `FIREFOX_BRIDGE_TOKEN` in LiteLLM's environment. Gateway clients see the tools with a
prefix, normally `firefox_bridge-<tool>`. The prefix can be configured in LiteLLM, so do not
hard-code it.

### REST or UI registration (LiteLLM with a database)

This needs `general_settings.store_model_in_db: true` and a proxy admin key. In the UI use
*MCP Servers > Add New MCP Server*. Over REST:

```bash
curl -sS "$LITELLM/v1/mcp/server" \
  -H "Authorization: Bearer $LITELLM_ADMIN_KEY" -H "Content-Type: application/json" \
  -d @- <<JSON
{"server_name": "firefox_bridge", "alias": "firefox_bridge",
 "url": "https://bridge.example.com/mcp", "transport": "http",
 "auth_type": "bearer_token", "credentials": {"auth_value": "$FIREFOX_BRIDGE_TOKEN"},
 "timeout": 120, "allow_all_keys": false}
JSON
```

Always set `transport`: the REST default is `sse`, which this bridge does not serve. The
request shape was taken from LiteLLM 1.111.0's source. Creating a server through a database
has **not** been tested here.

## Access control in LiteLLM

Everyone who can use this server drives **the same browser**, with your logins.

1. Keep `allow_all_keys: false`. Never add the server to a public or default access group.
2. Grant it only to the keys that need it, and if possible only some tools:

   ```bash
   curl -sS "$LITELLM/key/update" -H "Authorization: Bearer $LITELLM_ADMIN_KEY" \
     -H "Content-Type: application/json" -d '{"key": "sk-...",
       "object_permission": {"mcp_servers": ["firefox_bridge"],
         "mcp_tool_permissions": {"firefox_bridge": ["tabs_context", "navigate", "computer"]}}}'
   ```

   Leaving out `javascript_tool`, `file_upload` and `browser_batch` limits what a stolen key
   can do. `browser_batch` runs other tools inside one call, so a per-tool list in LiteLLM
   does **not** restrict what a batch contains.
3. **Verify that a key without a grant cannot reach the server.** Do not assume it. LiteLLM's
   documentation says that when no level defines a list, access can be open by default, and
   this was not tested here (it needs a database). Create a throwaway key with no MCP grant
   and run:

   ```bash
   K=sk-ungranted-test-key
   curl -sS "$LITELLM/mcp-rest/tools/list" -H "x-litellm-api-key: Bearer $K"
   #   must contain no firefox_bridge tools
   curl -sS "$LITELLM/mcp-rest/tools/call" -H "x-litellm-api-key: Bearer $K" \
     -H "Content-Type: application/json" \
     -d '{"server_id":"firefox_bridge","name":"tabs_context","arguments":{}}'
   #   must be refused (for example HTTP 403), not answered by the bridge
   curl -sS "$LITELLM/firefox_bridge/mcp" -H "x-litellm-api-key: Bearer $K" \
     -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
   #   must list no tools or return an error
   ```

   If the key gets through, look at `general_settings.require_key_mcp_access_defined`,
   `mcp_allow_all_keys_respects_mcp_scope`, and explicit per-key or per-team
   `object_permission` settings (`["no-mcp-servers"]` blocks a key from all servers). Repeat
   the test after changing them and after LiteLLM upgrades.
4. Without a database, LiteLLM has only the master key to protect the server.
5. LiteLLM logging and guardrail integrations may store tool results, including screenshots.
   Check what your proxy keeps.

The extension applies its own permission prompts to remote calls. These are a second line of
defence, not a replacement for the rules above.

## Behaviour

- The tool list is static and is served with no browser connected. Calls then return an error
  result that says so. A tool the user disabled in the extension is still listed, but calling
  it returns an error.
- One browser at a time. A newly authenticated extension replaces the previous one, which is
  closed with code 4003 and does not reconnect by itself.
- **Sessions.** Each session has its own tab group. Send `X-Bridge-Session: <name>`
  (`[A-Za-z0-9_.-]`, up to 64 characters) to choose one. The default is `default`, which all
  clients that send no header share. The header is a label, not a security boundary. Through
  LiteLLM it needs `extra_headers: ["x-bridge-session"]`. The extension runs the calls of one
  session one after another.
- **Ending a session.** `DELETE /mcp` with the bearer token and `X-Bridge-Session` cancels its
  calls and releases its tab group. Tabs stay open. This is specific to the bridge, and
  LiteLLM does not forward it. Sessions do not expire by themselves.
- **Timeouts and cancellation.** After `--call-timeout`, or when the MCP client closes the
  HTTP request, the extension is told to cancel. An action already performed is not undone.
  A `notifications/cancelled` message sent as a separate request is ignored, because the
  stateless transport cannot tell which client's request it refers to.
- **Images** are returned as MCP image content. `/mcp` answers with plain JSON rather than
  SSE, so the 1 MiB SSE event limit of Python MCP clients does not apply to a direct
  connection. LiteLLM's own `/mcp` endpoint answers its clients with SSE, so screenshots
  over about 700 KB may still fail in such clients. `/mcp-rest/tools/call` returns plain JSON.
- Do not use LiteLLM's automatic tool execution (`require_approval: "never"`) with this
  server. LiteLLM 1.111.0 replaces images with the text `[Generated Image]`.
- **Stop.** A Stop by the user in Firefox, for any session, halts all of remote control: every
  call is answered with `session.stopped` until the user presses Connect again.
- Limits: 32 MiB per WebSocket frame, 24 MiB per MCP request body, 64 connections, and 8
  unfinished handshakes (4 per peer address; the oldest is dropped to make room).

## Troubleshooting

| Symptom | Cause |
|---|---|
| HTTP 421 | The `Host` name is missing from `--allowed-host`. The bridge log shows the rejected value. |
| HTTP 401 on `/mcp` | Wrong token. The MCP token is not the extension token. |
| HTTP 403 | A browser-like `Origin` header reached `/mcp`, or a web origin reached `/ws`. |
| Extension: token rejected (4001) | Wrong extension token. Fix it, then reconnect. |
| Extension: "replaced" (4003) | Another browser or profile uses the same bridge. |
| "No Firefox browser is connected" | The extension is off, cannot reach `/ws`, or was disconnected. |
| LiteLLM lists no tools | Check `transport: "http"`, the URL ending in `/mcp`, the token, the Host allowlist and the key grant. An unreachable server shows as an empty list. |

## Development

The tool definitions embedded in the file come from `extension/tools/schemas.json`:

```bash
python3 scripts/sync_schemas.py          # regenerate
python3 scripts/sync_schemas.py --check  # fails on drift (also covered by the tests)
uv run tests/test_bridge.py -v           # real server, fake extension, official MCP client
node --test tests/unit/bridge.test.mjs   # extension/bridge/client.js
```

License: AGPL-3.0-or-later.
