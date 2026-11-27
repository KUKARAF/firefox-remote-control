# SPDX-License-Identifier: AGPL-3.0-or-later
"""Drives a headless Firefox with the real extension, and the real bridge process.

Nothing here relies on test hooks in the extension. Setup goes through the options
page; inspection uses the public WebExtension APIs from one of the extension's own pages.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
from PIL import Image
from selenium import webdriver
from selenium.common.exceptions import JavascriptException, NoSuchElementException, NoSuchWindowException
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service

ROOT = Path(__file__).resolve().parents[2]
EXTENSION = ROOT / "extension"
BRIDGE = ROOT / "bridge" / "firefox_bridge.py"
ADDON_ID = "firefox-remote-control@kukaraf.github.io"
UUID = "5f0c1c2e-7a43-4a34-9d2b-0e6f1d3a9c11"
BASE = f"moz-extension://{UUID}/"
FIREFOX = os.environ.get("FIREFOX_BINARY", "/usr/lib64/firefox/firefox")
MCP_TOKEN = "e2e-mcp-token-0123456789abcdefgh"
WS_TOKEN = "e2e-extension-token-0123456789abcdef"


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_until(predicate, timeout=15.0, step=0.2, what="condition"):
    deadline = time.monotonic() + timeout
    while True:
        value = predicate()
        if value:
            return value
        if time.monotonic() > deadline:
            raise TimeoutError(f"timed out waiting for {what}")
        time.sleep(step)


class Bridge:
    def __init__(self) -> None:
        self.port = free_port()
        self.process = None
        self.log = tempfile.TemporaryFile("w+")

    @property
    def ws_url(self) -> str:
        return f"ws://127.0.0.1:{self.port}/ws"

    def health(self):
        try:
            request = urllib.request.Request(
                f"http://127.0.0.1:{self.port}/health", headers={"Authorization": f"Bearer {MCP_TOKEN}"})
            with urllib.request.urlopen(request, timeout=2) as reply:
                return json.load(reply)
        except (urllib.error.URLError, ConnectionError, TimeoutError):
            return None

    def start(self) -> None:
        env = {k: v for k, v in os.environ.items() if not k.startswith("FIREFOX_BRIDGE_")}
        env.update(FIREFOX_BRIDGE_TOKEN=MCP_TOKEN, FIREFOX_BRIDGE_EXTENSION_TOKEN=WS_TOKEN)
        self.process = subprocess.Popen(
            [sys.executable, str(BRIDGE), "serve", "--port", str(self.port)],
            env=env, stdout=self.log, stderr=subprocess.STDOUT,
        )
        wait_until(self.health, what="bridge /health")

    def stop(self) -> None:
        if self.process is None:
            return
        self.process.terminate()
        try:
            self.process.wait(10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.process = None

    def output(self) -> str:
        self.log.seek(0)
        return self.log.read()

    @contextlib.asynccontextmanager
    async def client(self, session: str = "default"):
        """An MCP client configured the way LiteLLM talks to the bridge."""
        headers = {"Authorization": f"Bearer {MCP_TOKEN}"}
        if session != "default":
            headers["x-bridge-session"] = session
        async with httpx2.AsyncClient(headers=headers, timeout=120) as http:
            url = f"http://127.0.0.1:{self.port}/mcp"
            async with Client(streamable_http_client(url, http_client=http)) as client:
                yield client


class Reply:
    def __init__(self, result, prompts) -> None:
        self.result = result
        self.prompts = prompts
        self.is_error = bool(result.is_error)
        self.text = "\n".join(c.text for c in result.content if c.type == "text")
        self.images = [c for c in result.content if c.type == "image"]
        self.code = (result.meta or {}).get("errorCode")

    def __repr__(self) -> str:
        return f"Reply(error={self.is_error}, code={self.code}, images={len(self.images)}, text={self.text[:1500]!r})"

    def image(self, index=0) -> Image.Image:
        return Image.open(io.BytesIO(base64.b64decode(self.images[index].data)))


class Firefox:
    def __init__(self, workdir: Path) -> None:
        self.workdir = workdir
        self.downloads = workdir / "downloads"
        self.downloads.mkdir()
        self.log_path = workdir / "firefox.log"
        self.log = open(self.log_path, "w")
        options = Options()
        options.add_argument("-headless")
        options.add_argument("--width=1200")
        options.add_argument("--height=900")
        options.binary_location = FIREFOX
        prefs = {
            "extensions.webextensions.uuids": json.dumps({ADDON_ID: UUID}),
            "network.dns.localDomains": "site.test,other.test,blocked.test,ask.test",
            "dom.security.https_first": False,
            "dom.security.https_first_schemeless": False,
            "devtools.console.stdout.content": True,
            "devtools.console.stdout.chrome": True,
            "browser.download.folderList": 2,
            "browser.download.dir": str(self.downloads),
            "browser.download.useDownloadDir": True,
        }
        for name, value in prefs.items():
            options.set_preference(name, value)
        os.environ["MOZ_REMOTE_ALLOW_SYSTEM_ACCESS"] = "1"
        service = Service(log_output=self.log, service_args=["--allow-system-access"])
        self.driver = webdriver.Firefox(options=options, service=service)
        self.driver.set_script_timeout(60)
        # A temporary add-on from the unmodified source directory.
        self.driver.install_addon(str(EXTENSION), temporary=True)
        self.home = self.driver.current_window_handle
        time.sleep(2)

    def quit(self) -> None:
        self.driver.quit()
        self.log.close()

    # ------------------------------------------------------------ extension page access

    def go_home(self) -> None:
        self.driver.switch_to.window(self.home)

    def open_home(self, page="options/options.html") -> None:
        self.go_home()
        self.driver.get(BASE + page)

    def js(self, body: str, *args):
        """Run an async function body in the home extension page, where `browser` exists."""
        self.go_home()
        script = (
            "const done = arguments[arguments.length - 1];"
            "const args = Array.prototype.slice.call(arguments, 0, -1);"
            f"(async (...a) => {{ {body} }})(...args).then("
            "(v) => done({ok: true, v: v === undefined ? null : v}),"
            "(e) => done({ok: false, e: String(e && e.message || e)}));"
        )
        reply = self.driver.execute_async_script(script, *args)
        if not reply["ok"]:
            raise JavascriptException(reply["e"])
        return reply["v"]

    def tabs(self) -> list[dict]:
        return self.js("return (await browser.tabs.query({})).map(t => ({id: t.id, url: t.url, title: t.title,"
                       " groupId: t.groupId, active: t.active, windowId: t.windowId}));")

    def in_tab(self, tab_id: int, code: str, frame_id: int = 0):
        """Evaluate in a tab's content-script world; used only to observe results."""
        return self.js("const r = await browser.tabs.executeScript(a[0], {code: a[1], frameId: a[2]}); return r[0];",
                       tab_id, code, frame_id)

    def page_log(self, tab_id: int) -> str:
        return self.in_tab(tab_id, "document.getElementById('log')?.textContent ?? ''")

    def type_into(self, css: str, value: str) -> None:
        element = self.driver.find_element(By.CSS_SELECTOR, css)
        element.clear()
        element.send_keys(value)

    def click(self, css: str) -> None:
        self.driver.find_element(By.CSS_SELECTOR, css).click()

    def text(self, css: str) -> str:
        return self.driver.find_element(By.CSS_SELECTOR, css).text

    def exists(self, css: str) -> bool:
        return bool(self.driver.find_elements(By.CSS_SELECTOR, css))

    def visible(self, css: str) -> bool:
        found = self.driver.find_elements(By.CSS_SELECTOR, css)
        return bool(found) and found[0].is_displayed()

    def handle_for_url(self, needle: str) -> str:
        for handle in self.driver.window_handles:
            try:
                self.driver.switch_to.window(handle)
                if needle in self.driver.current_url:
                    return handle
            except NoSuchWindowException:
                continue
        raise NoSuchWindowException(f"no tab with {needle!r}")

    # ------------------------------------------------------------ permission popup

    def prompt_handle(self):
        for handle in self.driver.window_handles:
            if handle == self.home:
                continue
            try:
                self.driver.switch_to.window(handle)
                if "pages/permission.html" in self.driver.current_url:
                    return handle
            except NoSuchWindowException:
                continue
        return None

    def answer_prompt(self, answer: str):
        """If the popup is showing a request, answer it with a real click. Returns its details."""
        handle = self.prompt_handle()
        info = None
        try:
            if handle:
                # Stay on the popup: every WebDriver window switch focuses it, which re-arms its delay.
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline and not any(
                        e.is_enabled() for e in self.driver.find_elements(By.CSS_SELECTOR, "#once")):
                    time.sleep(0.1)
                card = self.driver.find_elements(By.CSS_SELECTOR, "#card:not([hidden])")
                button = {"once": "#once", "always": "#always", "deny": "#deny", "close": "#deny"}[answer]
                found = self.driver.find_elements(By.CSS_SELECTOR, button)
                if card and found and found[0].is_enabled() and found[0].is_displayed():
                    info = {
                        "heading": self.text("#heading"),
                        "host": self.text("#host"),
                        "preview": self.text("#preview"),
                        "has_screenshot": self.exists("#preview img"),
                        "has_always": self.visible("#always"),
                    }
                    if answer == "close":
                        self.driver.close()
                    else:
                        found[0].click()
                    wait_until(lambda: handle not in self.driver.window_handles, 10, what="popup to close")
        except (NoSuchWindowException, NoSuchElementException):
            pass
        finally:
            self.go_home()
        return info

    async def call(self, client, tool: str, args: dict, answer: str | None = "once", timeout: float = 90) -> Reply:
        """One MCP tool call, answering any permission popups with `answer`."""
        task = asyncio.ensure_future(client.call_tool(tool, args))
        prompts = []
        deadline = time.monotonic() + timeout
        while not task.done():
            if time.monotonic() > deadline:
                task.cancel()
                raise TimeoutError(f"{tool} {args} did not finish; prompts so far: {prompts}")
            if answer == "unexpected-ok":
                answer = "once"
            if answer is not None:
                info = self.answer_prompt(answer)
                if info:
                    prompts.append(info)
            await asyncio.wait([task], timeout=0.2)
        return Reply(task.result(), prompts)

    # ------------------------------------------------------------ indicator

    def click_stop(self, needle: str) -> bool:
        """Click the on-page Stop button (closed shadow root) with a real pointer action."""
        handle = self.handle_for_url(needle)
        self.driver.switch_to.window(handle)
        time.sleep(0.5)
        shot = Image.open(io.BytesIO(self.driver.get_screenshot_as_png())).convert("RGB")
        width, height = shot.size
        reds = [(x, y) for y in range(height - 90, height) for x in range(width)
                if all(abs(a - b) <= 6 for a, b in zip(shot.getpixel((x, y)), (176, 0, 88)))]
        if len(reds) < 50:
            self.go_home()
            return False
        xs = sorted(x for x, _ in reds)
        ys = sorted(y for _, y in reds)
        x, y = (xs[0] + xs[-1]) // 2, (ys[0] + ys[-1]) // 2
        ratio = self.driver.execute_script("return window.devicePixelRatio")
        actions = ActionChains(self.driver)
        actions.w3c_actions.pointer_action.move_to_location(int(x / ratio) - 24, int(y / ratio))
        actions.w3c_actions.pointer_action.click()
        actions.perform()
        time.sleep(1)
        self.go_home()
        return True

    # ------------------------------------------------------------ console

    def extension_console_errors(self) -> list[str]:
        """Errors and warnings attributed to the extension: script errors plus console output."""
        with self.driver.context("chrome"):
            script_errors = self.driver.execute_script(
                "return Services.console.getMessageArray()"
                ".filter(m => m instanceof Ci.nsIScriptError)"
                ".filter(m => (m.sourceName || '').startsWith(arguments[0]) || (m.errorMessage || '').includes(arguments[0]))"
                ".map(m => (m.flags & 1 ? 'warning: ' : 'error: ') + m.errorMessage + ' @ ' + m.sourceName + ':' + m.lineNumber);",
                BASE,
            )
        return script_errors

    def console_api_lines(self) -> list[str]:
        """console.error/warn lines printed to stdout by any content or extension context."""
        self.log.flush()
        text = self.log_path.read_text(errors="replace")
        return [line for line in text.splitlines() if line.startswith(("console.error", "console.warn"))]


@contextlib.contextmanager
def scratch_dir():
    """A work directory outside /tmp, also used by Selenium for the temporary profile."""
    parent = Path.home() / ".cache" / "ff-e2e-tmp"
    parent.mkdir(parents=True, exist_ok=True)
    path = Path(tempfile.mkdtemp(prefix="run-", dir=parent))
    old = os.environ.get("TMPDIR")
    os.environ["TMPDIR"] = str(path)
    tempfile.tempdir = str(path)
    try:
        yield path
    finally:
        tempfile.tempdir = None
        if old is None:
            os.environ.pop("TMPDIR", None)
        else:
            os.environ["TMPDIR"] = old
        shutil.rmtree(path, ignore_errors=True)
        with contextlib.suppress(OSError):
            parent.rmdir()
