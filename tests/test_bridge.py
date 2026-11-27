#!/usr/bin/env -S uv run --script
# SPDX-License-Identifier: AGPL-3.0-or-later
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "mcp>=2.3,<3",
#     "uvicorn>=0.54,<1",
#     "websockets>=15,<19",
#     "starlette>=1.0,<2",
#     "anyio>=4.5,<5",
# ]
# ///
"""End-to-end tests of bridge/firefox_bridge.py: real server process, fake extension, official MCP client.

    uv run tests/test_bridge.py [-v]
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import hmac
import importlib.util
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import httpx2
import websockets
from mcp import Client, ClientSession
from mcp.client.streamable_http import streamable_http_client

ROOT = Path(__file__).resolve().parent.parent
BRIDGE = ROOT / "bridge" / "firefox_bridge.py"
MCP_TOKEN = "test-mcp-token-0123456789abcdefgh"
WS_TOKEN = "test-extension-token-0123456789abcdef"
PNG = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWMjWQAAAABJRU5ErkJggg==")


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def clean_env(**extra) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("FIREFOX_BRIDGE_")}
    env.update(extra)
    return env


def run_cli(*args, env=None) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(BRIDGE), *args], env=env or clean_env(), capture_output=True, text=True, timeout=30
    )


class BridgeProcess:
    def __init__(self, *extra: str) -> None:
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.url = self.base + "/mcp"
        self.ws_url = f"ws://127.0.0.1:{self.port}/ws"
        self.extra = extra

    async def __aenter__(self):
        self.log = tempfile.TemporaryFile("w+")
        env = clean_env(FIREFOX_BRIDGE_TOKEN=MCP_TOKEN, FIREFOX_BRIDGE_EXTENSION_TOKEN=WS_TOKEN)
        self.process = subprocess.Popen(
            [sys.executable, str(BRIDGE), "serve", "--port", str(self.port), *self.extra],
            env=env, stdout=self.log, stderr=subprocess.STDOUT,
        )
        async with httpx2.AsyncClient() as http:
            for _ in range(200):
                if self.process.poll() is not None:
                    raise RuntimeError("bridge exited early:\n" + self.output())
                with contextlib.suppress(httpx2.TransportError):
                    if (await http.get(self.base + "/health")).status_code == 200:
                        return self
                await asyncio.sleep(0.05)
        raise RuntimeError("bridge did not start:\n" + self.output())

    def output(self) -> str:
        self.log.seek(0)
        return self.log.read()

    async def __aexit__(self, *exc):
        self.process.terminate()
        try:
            self.process.wait(10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.log.close()


CLIENT_NONCE = "cd" * 32


def hello(protocol=2, nonce=CLIENT_NONCE) -> str:
    return json.dumps({
        "type": "hello", "protocol": protocol, "nonce": nonce,
        "browser": {"instanceId": "i", "name": "test", "version": "142.0", "extensionVersion": "0"},
    })


def proof(token: str, *parts: str) -> str:
    return hmac.new(token.encode(), "|".join(parts).encode(), hashlib.sha256).hexdigest()


async def authenticate(ws, token=WS_TOKEN, nonce=CLIENT_NONCE) -> dict:
    """The extension's side of the handshake; returns the welcome frame."""
    await ws.send(hello(nonce=nonce))
    challenge = json.loads(await asyncio.wait_for(ws.recv(), 5))
    assert challenge["type"] == "challenge" and len(challenge["nonce"]) == 64, challenge
    assert challenge["proof"] == proof(WS_TOKEN, "rcff-bridge", nonce, challenge["nonce"])
    await ws.send(json.dumps({"type": "auth", "proof": proof(token, "rcff-extension", challenge["nonce"], nonce)}))
    return json.loads(await asyncio.wait_for(ws.recv(), 5))


class FakeExtension:
    """Answers tool_call frames according to the tool name and records everything else."""

    def __init__(self, bridge: BridgeProcess) -> None:
        self.bridge = bridge
        self.calls: asyncio.Queue = asyncio.Queue()
        self.cancels: asyncio.Queue = asyncio.Queue()
        self.ends: asyncio.Queue = asyncio.Queue()
        self.pongs: asyncio.Queue = asyncio.Queue()
        self.hold: set[str] = set()

    async def __aenter__(self):
        self.ws = await websockets.connect(
            self.bridge.ws_url, origin="moz-extension://3c1b6f0e-test", max_size=32 * 1024 * 1024
        )
        welcome = await authenticate(self.ws)
        assert welcome["type"] == "welcome" and welcome["protocol"] == 2 and welcome["serverVersion"]
        self.task = asyncio.create_task(self.run())
        return self

    async def __aexit__(self, *exc):
        await self.ws.close()
        await self.task

    async def run(self):
        with contextlib.suppress(websockets.ConnectionClosed):
            async for raw in self.ws:
                message = json.loads(raw)
                if message["type"] == "tool_call":
                    await self.calls.put(message)
                    if message["tool"] not in self.hold:
                        await self.reply(message)
                elif message["type"] == "cancel":
                    await self.cancels.put(message["id"])
                elif message["type"] == "session_end":
                    await self.ends.put(message["sessionId"])
                elif message["type"] == "pong":
                    await self.pongs.put(message)

    async def reply(self, call):
        tool, args = call["tool"], call["args"]
        error, code = False, None
        if tool == "computer":
            data = base64.b64encode(os.urandom(args.get("duration", 0) and 2_000_000 or 64)).decode()
            content = [{"type": "text", "text": "captured"},
                       {"type": "image", "data": data, "mimeType": "image/jpeg"},
                       {"type": "image", "data": PNG, "mimeType": "image/png"}]
        elif tool == "navigate":
            content, error, code = [{"type": "text", "text": "blocked"}], True, "site.blocked"
        elif tool == "find":
            content = [{"type": "weird"}, {"type": "image", "data": PNG, "mimeType": "text/html"}]
        else:
            content = [{"type": "text", "text": json.dumps({"args": args, "session": call["session"]})}]
        frame = {"type": "tool_result", "id": call["id"], "content": content, "isError": error}
        if code:
            frame["errorCode"] = code
        await self.ws.send(json.dumps(frame))


@contextlib.asynccontextmanager
async def mcp_client(bridge: BridgeProcess, **headers):
    async with httpx2.AsyncClient(headers={"Authorization": f"Bearer {MCP_TOKEN}", **headers}, timeout=60) as http:
        async with Client(streamable_http_client(bridge.url, http_client=http)) as client:
            yield client


def rpc(method: str, params=None, id=1) -> dict:
    return {"jsonrpc": "2.0", "id": id, "method": method, "params": params or {}}


ACCEPT = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
AUTH = {**ACCEPT, "Authorization": f"Bearer {MCP_TOKEN}"}


async def close_code(ws) -> int:
    with contextlib.suppress(websockets.ConnectionClosed):
        while True:
            await asyncio.wait_for(ws.recv(), 5)
    return ws.close_code


class ServerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        asyncio.get_running_loop().set_debug(False)  # no slow-callback noise from process startup
        self.bridge = await BridgeProcess("--call-timeout", "3", "--auth-timeout", "1",
                                          "--max-concurrent-calls", "4").__aenter__()

    async def asyncTearDown(self):
        await self.bridge.__aexit__(None, None, None)

    async def test_mcp_auth_host_origin_and_routes(self):
        async with httpx2.AsyncClient() as http:
            body = rpc("tools/list")
            for headers in (ACCEPT, {**ACCEPT, "Authorization": "Bearer wrong"},
                            {**ACCEPT, "Authorization": f"Bearer {WS_TOKEN}"},
                            {**ACCEPT, "Authorization": MCP_TOKEN}):
                response = await http.post(self.bridge.url, json=body, headers=headers)
                self.assertEqual(response.status_code, 401)
            for origin in ("https://evil.example", "null", "moz-extension://abc"):
                response = await http.post(self.bridge.url, json=body, headers={**AUTH, "Origin": origin})
                self.assertEqual(response.status_code, 403)
            for path in ("/mcp", "/health"):
                response = await http.get(self.bridge.base + path, headers={**AUTH, "Host": "evil.example:1"})
                self.assertEqual(response.status_code, 421)
            self.assertEqual((await http.get(self.bridge.url, headers=AUTH)).status_code, 405)
            self.assertEqual((await http.get(self.bridge.base + "/nope", headers=AUTH)).status_code, 404)
            health = await http.get(self.bridge.base + "/health")
            self.assertEqual(health.json(), {"status": "ok"}, "no details without the token")
            wrong = await http.get(self.bridge.base + "/health", headers={"Authorization": f"Bearer {WS_TOKEN}"})
            self.assertEqual(wrong.json(), {"status": "ok"})
            detail = await http.get(self.bridge.base + "/health", headers=AUTH)
            self.assertIs(detail.json()["extensionConnected"], False)
            for secret in (MCP_TOKEN, WS_TOKEN):
                self.assertNotIn(secret, health.text)
            # Sessionless JSON-RPC (what simple clients do) gets plain JSON back.
            response = await http.post(self.bridge.url, json=body, headers=AUTH)
            self.assertEqual(response.status_code, 200)
            self.assertTrue(response.headers["content-type"].startswith("application/json"))
            big = await http.post(self.bridge.url, content=b"x" * (24 * 1024 * 1024 + 1), headers=AUTH)
            self.assertEqual(big.status_code, 413)
        for secret in (MCP_TOKEN, WS_TOKEN):
            self.assertNotIn(secret, self.bridge.output())

    async def test_websocket_rejections(self):
        for kwargs in ({"origin": "https://evil.example"}, {"origin": "http://127.0.0.1:8000"}, {"origin": "null"},
                       {"additional_headers": {"Authorization": "x"}, "origin": "https://a.b"}):
            with self.assertRaises(websockets.InvalidStatus) as caught:
                await websockets.connect(self.bridge.ws_url, **kwargs)
            self.assertEqual(caught.exception.response.status_code, 403)
        cases = [
            (hello(protocol=1), 4002),
            (hello(protocol=True), 4002),
            (hello(nonce="short"), 4002),
            (hello(nonce="CD" * 32), 4002),
            (json.dumps({"type": "hello", "protocol": 1, "token": WS_TOKEN, "browser": {}}), 4002),
            (json.dumps({"type": "ping"}), 4002),
            ("not json", 4002),
            ("[1]", 4002),
            ("x" * 20000, 4002),
            (b"\x00\x01", 4002),
            (None, 4002),  # auth timeout
        ]
        for frame, expected in cases:
            async with websockets.connect(self.bridge.ws_url) as ws:
                if frame is not None:
                    await ws.send(frame)
                self.assertEqual(await close_code(ws), expected, repr(frame)[:60])

    async def test_websocket_wrong_proofs_never_get_a_tool_call(self):
        ready = {"type": "tool_result", "id": "x", "content": []}
        async with websockets.connect(self.bridge.ws_url) as ws:
            for_token = ("wrong-token-wrong-token-wrong-token!", MCP_TOKEN)
            for token in for_token:
                async with websockets.connect(self.bridge.ws_url) as bad:
                    with self.assertRaises(websockets.ConnectionClosed) as caught:
                        await authenticate(bad, token)
                    self.assertEqual(caught.exception.rcvd.code, 4001)
            # Reflecting the bridge's own proof, replaying a proof, or skipping the step fails.
            await ws.send(hello())
            challenge = json.loads(await asyncio.wait_for(ws.recv(), 5))
            self.assertNotIn(WS_TOKEN, json.dumps(challenge))
            await ws.send(json.dumps({"type": "auth", "proof": challenge["proof"]}))
            self.assertEqual(await close_code(ws), 4001)
        replayed = proof(WS_TOKEN, "rcff-extension", challenge["nonce"], CLIENT_NONCE)
        for frame, expected in ((json.dumps({"type": "auth", "proof": replayed}), 4001),
                                (json.dumps({"type": "auth", "proof": "é" * 64}), 4001),
                                (json.dumps(ready), 4002), (None, 4002)):
            async with websockets.connect(self.bridge.ws_url) as ws:
                await ws.send(hello())
                again = json.loads(await asyncio.wait_for(ws.recv(), 5))
                self.assertNotEqual(again["nonce"], challenge["nonce"])
                async with mcp_client(self.bridge) as client:
                    result = await client.call_tool("tabs_context", {})
                    self.assertEqual(result.meta["errorCode"], "bridge.not_connected")
                if frame is not None:
                    await ws.send(frame)
                self.assertEqual(await close_code(ws), expected, repr(frame)[:60])

    async def test_idle_handshakes_cannot_lock_the_extension_out(self):
        idle = [await websockets.connect(self.bridge.ws_url) for _ in range(12)]
        try:
            async with FakeExtension(self.bridge):
                async with mcp_client(self.bridge) as client:
                    self.assertFalse((await client.call_tool("tabs_context", {})).is_error)
            self.assertEqual(await close_code(idle[0]), 1013, "the oldest is dropped to make room")
        finally:
            for ws in idle:
                await ws.close()

    async def test_static_list_without_browser_and_clear_error(self):
        source = json.loads((ROOT / "extension/tools/schemas.json").read_text())
        expected = {t["name"]: t for t in source["tools"] if "bridge" in t["surfaces"]}
        async with mcp_client(self.bridge) as client:
            listed = {t.name: t for t in (await client.list_tools()).tools}
            self.assertEqual(set(listed), set(expected))
            for name, tool in listed.items():
                self.assertEqual(tool.input_schema, expected[name]["inputSchema"])
                self.assertEqual(tool.description, expected[name]["description"])
            result = await client.call_tool("tabs_context", {})
            self.assertTrue(result.is_error)
            self.assertIn("No Firefox browser is connected", result.content[0].text)
            self.assertTrue((await client.call_tool("nope", {})).is_error)

    async def test_calls_images_sessions_and_legacy_client(self):
        async with FakeExtension(self.bridge) as ext:
            async with mcp_client(self.bridge) as client:
                result = await client.call_tool("tabs_context", {"createIfEmpty": True})
                self.assertFalse(result.is_error)
                echoed = json.loads(result.content[0].text)
                self.assertEqual(echoed, {"args": {"createIfEmpty": True},
                                          "session": {"id": "default", "name": "default"}})
                shot = await client.call_tool("computer", {"action": "screenshot", "tabId": 1})
                self.assertEqual([c.type for c in shot.content], ["text", "image", "image"])
                self.assertEqual((shot.content[2].mime_type, shot.content[2].data), ("image/png", PNG))
                # Far above the 1 MiB SSE event limit of Python MCP clients.
                large = await client.call_tool("computer", {"action": "screenshot", "tabId": 1, "duration": 1})
                self.assertGreater(len(large.content[1].data), 2_500_000)
                failed = await client.call_tool("navigate", {"url": "x", "tabId": 1})
                self.assertTrue(failed.is_error)
                self.assertEqual(failed.meta["errorCode"], "site.blocked")
                odd = await client.call_tool("find", {"query": "x", "tabId": 1})
                self.assertEqual({c.text for c in odd.content}, {"[unsupported content block omitted]"})
            async with mcp_client(self.bridge, **{"X-Bridge-Session": "work.1_a-B"}) as client:
                result = await client.call_tool("tabs_context", {})
                self.assertEqual(json.loads(result.content[0].text)["session"]["id"], "work.1_a-B")
            for bad in ("has space", "a" * 65, "a/b"):
                async with mcp_client(self.bridge, **{"X-Bridge-Session": bad}) as client:
                    result = await client.call_tool("tabs_context", {})
                    self.assertTrue(result.is_error)
                    self.assertIn("X-Bridge-Session", result.content[0].text)
            # Handshake-era client, as older gateways behave.
            async with httpx2.AsyncClient(headers={"Authorization": f"Bearer {MCP_TOKEN}"}) as http:
                async with streamable_http_client(self.bridge.url, http_client=http) as streams:
                    async with ClientSession(*streams[:2]) as session:
                        await session.initialize()
                        self.assertGreater(len((await session.list_tools()).tools), 10)
                        self.assertFalse((await session.call_tool("tabs_context", {})).is_error)
            await ext.ws.send(json.dumps({"type": "ping"}))
            await asyncio.wait_for(ext.pongs.get(), 5)
            async with httpx2.AsyncClient() as http:
                self.assertIs(
                    (await http.get(self.bridge.base + "/health", headers=AUTH)).json()["extensionConnected"], True)
                gone = await http.delete(self.bridge.url, headers={**AUTH, "X-Bridge-Session": "work"})
                self.assertEqual(gone.status_code, 204)
                self.assertEqual(await asyncio.wait_for(ext.ends.get(), 5), "work")
                self.assertEqual((await http.delete(self.bridge.url, headers=AUTH)).status_code, 400)
                self.assertEqual((await http.delete(self.bridge.url)).status_code, 401)

    async def test_concurrency_out_of_order_and_limit(self):
        async with FakeExtension(self.bridge) as ext:
            ext.hold.add("get_page_text")
            async with mcp_client(self.bridge) as client:
                tasks = [asyncio.create_task(client.call_tool("get_page_text", {"tabId": i})) for i in range(4)]
                held = [await asyncio.wait_for(ext.calls.get(), 5) for _ in range(4)]
                self.assertEqual(len({c["id"] for c in held}), 4)
                busy = await client.call_tool("tabs_context", {})
                self.assertIn("Too many", busy.content[0].text)
                for call in reversed(held):
                    await ext.reply(call)
                for i, result in enumerate(await asyncio.gather(*tasks)):
                    self.assertEqual(json.loads(result.content[0].text)["args"], {"tabId": i})

    async def test_timeout_sends_cancel_and_late_reply_is_ignored(self):
        async with FakeExtension(self.bridge) as ext:
            ext.hold.add("get_page_text")
            async with mcp_client(self.bridge) as client:
                result = await client.call_tool("get_page_text", {"tabId": 1})
                self.assertTrue(result.is_error)
                self.assertEqual(result.meta["errorCode"], "bridge.timeout")
                call = await asyncio.wait_for(ext.calls.get(), 1)
                self.assertEqual(await asyncio.wait_for(ext.cancels.get(), 2), call["id"])
                await ext.reply(call)
                self.assertFalse((await client.call_tool("tabs_context", {})).is_error)

    async def test_client_disconnect_cancels_in_both_protocol_eras(self):
        modern_meta = {"io.modelcontextprotocol/protocolVersion": "2026-07-28",
                       "io.modelcontextprotocol/clientCapabilities": {},
                       "io.modelcontextprotocol/clientInfo": {"name": "t", "version": "1"}}
        params = {"name": "get_page_text", "arguments": {"tabId": 1}}
        eras = {
            "legacy": (params, {}),
            "modern": ({**params, "_meta": modern_meta},
                       {"MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call",
                        "Mcp-Name": "get_page_text"}),
        }
        async with FakeExtension(self.bridge) as ext:
            ext.hold.add("get_page_text")
            for era, (body, headers) in eras.items():
                async with httpx2.AsyncClient() as http:
                    task = asyncio.create_task(
                        http.post(self.bridge.url, json=rpc("tools/call", body), headers={**AUTH, **headers})
                    )
                    call = await asyncio.wait_for(ext.calls.get(), 2)
                    task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await task
                # Well before the 3 s call timeout, so this is the disconnect path.
                self.assertEqual(await asyncio.wait_for(ext.cancels.get(), 1.5), call["id"], era)
            async with mcp_client(self.bridge) as client:
                self.assertFalse((await client.call_tool("tabs_context", {})).is_error)
        self.assertNotIn("Traceback", self.bridge.output())

    async def test_extension_disconnect_fails_pending_call(self):
        ext = await FakeExtension(self.bridge).__aenter__()
        ext.hold.add("get_page_text")
        async with mcp_client(self.bridge) as client:
            task = asyncio.create_task(client.call_tool("get_page_text", {"tabId": 1}))
            await asyncio.wait_for(ext.calls.get(), 2)
            await ext.ws.close()
            result = await asyncio.wait_for(task, 2)
            self.assertEqual(result.meta["errorCode"], "bridge.disconnected")
            result = await client.call_tool("tabs_context", {})
            self.assertEqual(result.meta["errorCode"], "bridge.not_connected")

    async def test_replacement_closes_old_with_4003(self):
        async with FakeExtension(self.bridge) as old:
            old.hold.add("get_page_text")
            async with mcp_client(self.bridge) as client:
                task = asyncio.create_task(client.call_tool("get_page_text", {"tabId": 1}))
                await asyncio.wait_for(old.calls.get(), 2)
                # A failed handshake must not displace the working connection.
                async with websockets.connect(self.bridge.ws_url) as intruder:
                    with self.assertRaises(websockets.ConnectionClosed) as caught:
                        await authenticate(intruder, "wrong-token-wrong-token-wrong-token!")
                    self.assertEqual(caught.exception.rcvd.code, 4001)
                self.assertIsNone(old.ws.close_code)
                async with FakeExtension(self.bridge) as new:
                    result = await asyncio.wait_for(task, 2)
                    self.assertTrue(result.is_error)
                    self.assertIn("replaced", result.content[0].text)
                    await asyncio.wait_for(old.task, 5)
                    self.assertEqual(old.ws.close_code, 4003)
                    self.assertFalse((await client.call_tool("tabs_context", {})).is_error)
                    await asyncio.wait_for(new.calls.get(), 1)


class CommandLineTests(unittest.TestCase):
    def test_schema_drift(self):
        check = subprocess.run([sys.executable, str(ROOT / "scripts/sync_schemas.py"), "--check"],
                               capture_output=True, text=True)
        self.assertEqual(check.returncode, 0, check.stderr)

    def test_drift_is_detected(self):
        spec = importlib.util.spec_from_file_location("sync_schemas", ROOT / "scripts/sync_schemas.py")
        sync = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sync)
        source = json.loads(sync.SCHEMAS.read_text())
        source["tools"][0]["description"] += " changed"
        current = BRIDGE.read_text()
        self.assertNotEqual(sync.render(current, sync.bridge_tools(json.dumps(source))), current)

    def test_exposure_rules(self):
        env = clean_env(FIREFOX_BRIDGE_TOKEN=MCP_TOKEN, FIREFOX_BRIDGE_EXTENSION_TOKEN=WS_TOKEN)
        result = run_cli("--host", "0.0.0.0", env=env)
        self.assertEqual(result.returncode, 2)
        self.assertIn("without TLS", result.stderr)
        result = run_cli("serve", "--tls-cert", str(BRIDGE), env=env)
        self.assertEqual(result.returncode, 2)
        same = clean_env(FIREFOX_BRIDGE_TOKEN=MCP_TOKEN, FIREFOX_BRIDGE_EXTENSION_TOKEN=MCP_TOKEN)
        self.assertIn("different", run_cli("serve", env=same).stderr)
        for weak in ("short", "x" * 31, "0123456789abcdefghij", "ab" * 30):
            env = clean_env(FIREFOX_BRIDGE_TOKEN=MCP_TOKEN, FIREFOX_BRIDGE_EXTENSION_TOKEN=weak)
            self.assertEqual(run_cli("serve", env=env).returncode, 2, weak)

    def test_token_file(self):
        with tempfile.TemporaryDirectory() as directory:
            env = clean_env(XDG_CONFIG_HOME=directory)
            path = Path(directory) / "firefox-bridge" / "tokens.json"
            first = run_cli("tokens", env=env)
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            data = json.loads(path.read_text())
            self.assertNotEqual(data["mcp_token"], data["extension_token"])
            self.assertIn(data["mcp_token"], first.stdout)
            self.assertEqual(run_cli("tokens", env=env).stdout, first.stdout)
            path.chmod(0o644)
            run_cli("tokens", env=env)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertNotEqual(run_cli("tokens", "--rotate", env=env).stdout, first.stdout)
            self.assertEqual([p.name for p in path.parent.iterdir()], ["tokens.json"])

    def test_serve_never_prints_tokens(self):
        async def start(env):
            port = free_port()
            process = subprocess.Popen([sys.executable, str(BRIDGE), "--port", str(port)], env=env,
                                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            async with httpx2.AsyncClient() as http:
                for _ in range(200):
                    with contextlib.suppress(httpx2.TransportError):
                        await http.get(f"http://127.0.0.1:{port}/health")
                        break
                    await asyncio.sleep(0.05)
            process.terminate()
            return process.communicate(timeout=10)[0]

        with tempfile.TemporaryDirectory() as directory:
            env = clean_env(XDG_CONFIG_HOME=directory)
            first = asyncio.run(start(env))
            data = json.loads((Path(directory) / "firefox-bridge/tokens.json").read_text())
            second = asyncio.run(start(env))
            self.assertIn(" tokens --token-file ", first)
            for token in data.values():
                self.assertNotIn(token, first)
                self.assertNotIn(token, second)

    def test_helpers(self):
        env = clean_env(FIREFOX_BRIDGE_TOKEN=MCP_TOKEN)
        snippet = run_cli("litellm-config", "--url", "https://b.example/mcp", env=env).stdout
        for text in ("  firefox_bridge:", 'url: "https://b.example/mcp"', "allow_all_keys: false",
                     "os.environ/FIREFOX_BRIDGE_TOKEN"):
            self.assertIn(text, snippet)
        self.assertNotIn(MCP_TOKEN, snippet)
        unit = run_cli("systemd-unit", "--uv", "/opt/my tools/uv", "--", "--allowed-host", "b.example",
                       env=env).stdout
        self.assertIn('ExecStart="/opt/my tools/uv" run --script', unit)
        self.assertIn("serve --allowed-host b.example", unit)
        self.assertNotIn(MCP_TOKEN, unit)
        self.assertIn("DynamicUser=yes", run_cli("systemd-unit", "--system", env=env).stdout)


class TlsAndHostTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        asyncio.get_running_loop().set_debug(False)

    async def test_allowed_host_for_proxies(self):
        async with BridgeProcess("--allowed-host", "bridge.example", "--allowed-host", "x.test:8443") as bridge:
            async with httpx2.AsyncClient() as http:
                for host, status in (("bridge.example", 200), ("BRIDGE.example:443", 200), ("x.test:8443", 200),
                                     ("x.test", 421), ("bridge.example.evil", 421), ("bridge.example:1x", 421),
                                     ("[::1]:9", 200)):
                    response = await http.get(bridge.base + "/health", headers={"Host": host})
                    self.assertEqual(response.status_code, status, host)
            with self.assertRaises(websockets.InvalidStatus):
                await websockets.connect(bridge.ws_url, additional_headers={"Host": "evil.example"})

    @unittest.skipUnless(shutil.which("openssl"), "openssl not available")
    async def test_tls(self):
        with tempfile.TemporaryDirectory() as directory:
            cert, key = f"{directory}/cert.pem", f"{directory}/key.pem"
            subprocess.run(
                ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
                 "-keyout", key, "-out", cert], check=True, capture_output=True)
            port = free_port()
            process = subprocess.Popen(
                [sys.executable, str(BRIDGE), "--port", str(port), "--tls-cert", cert, "--tls-key", key],
                env=clean_env(FIREFOX_BRIDGE_TOKEN=MCP_TOKEN, FIREFOX_BRIDGE_EXTENSION_TOKEN=WS_TOKEN),
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                async with httpx2.AsyncClient(verify=False) as http:
                    for _ in range(200):
                        with contextlib.suppress(httpx2.TransportError):
                            response = await http.get(f"https://127.0.0.1:{port}/health")
                            break
                        await asyncio.sleep(0.05)
                    self.assertEqual(response.status_code, 200)
            finally:
                process.terminate()
                process.wait(10)


if __name__ == "__main__":
    unittest.main()
