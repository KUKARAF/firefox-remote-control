# SPDX-License-Identifier: AGPL-3.0-or-later
"""The shared test environment: one Firefox, one bridge, a page server, a fake LiteLLM."""

from __future__ import annotations

import asyncio
import contextlib
import json
import re
import unittest
from types import SimpleNamespace

from harness import Bridge, Firefox, scratch_dir
from servers import FakeLiteLLM, page_server, serve

E = SimpleNamespace()
_stack: list = []


def setup_environment(here) -> None:
    scratch = scratch_dir()
    workdir = scratch.__enter__()
    _stack.append(scratch)
    E.workdir = workdir
    E.root = here.parents[1]
    E.pages = page_server()
    E.llm = serve(FakeLiteLLM())
    E.bridge = Bridge()
    E.bridge.start()
    E.ff = Firefox(workdir)
    E.console_marks = []


def teardown_environment() -> None:
    for closer in ("ff", "bridge", "pages", "llm"):
        item = getattr(E, closer, None)
        if item is None:
            continue
        if closer == "ff":
            item.quit()
        elif closer == "bridge":
            item.stop()
        else:
            item.shutdown()
    while _stack:
        _stack.pop().__exit__(None, None, None)


def url(path: str, host: str = "site.test") -> str:
    return f"http://{host}:{E.pages.server_address[1]}{path}"


class Case(unittest.IsolatedAsyncioTestCase):
    """Base class with helpers for driving the bridge."""

    session = "default"

    async def asyncSetUp(self):
        asyncio.get_running_loop().set_debug(False)
        self._client_cm = E.bridge.client(self.session)
        self.client = await self._client_cm.__aenter__()

    async def asyncTearDown(self):
        with contextlib.suppress(RuntimeError):
            await self._client_cm.__aexit__(None, None, None)

    async def tool(self, name, args=None, answer="once", client=None, **kw):
        return await E.ff.call(client or self.client, name, args or {}, answer=answer, **kw)

    async def ok(self, name, args=None, answer="once", client=None):
        reply = await self.tool(name, args, answer, client)
        self.assertFalse(reply.is_error, f"{name} {args}: {reply}")
        return reply

    async def agent_tab(self, client=None) -> int:
        """The id of the session's first tab, creating the group if needed."""
        reply = await self.ok("tabs_context", {"createIfEmpty": True}, client=client)
        return json.loads(reply.text.split("\n")[0])["availableTabs"][0]["tabId"]

    async def goto(self, path, host="site.test", tab=None, answer="once") -> int:
        tab = tab or await self.agent_tab()
        await self.ok("navigate", {"url": url(path, host), "tabId": tab}, answer=answer)
        return tab

    def ref(self, tree: str, pattern: str) -> str:
        for line in tree.splitlines():
            if re.search(pattern, line):
                found = re.match(r"\s*((?:f\d+_)?ref_\d+) ", line)
                if found:
                    return found.group(1)
        self.fail(f"no ref for {pattern!r} in:\n{tree}")
