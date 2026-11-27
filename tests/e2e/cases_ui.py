# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sidebar agent against the fake LiteLLM, options page, automations page, console log."""

from __future__ import annotations

import asyncio
import json
import re
import time
import unittest

from selenium.common.exceptions import StaleElementReferenceException
from selenium.webdriver.common.by import By

from env import E, Case, url
from harness import ADDON_ID, BASE, wait_until


def tab_id_in(body: dict) -> int:
    text = json.dumps(body["messages"])
    return int(re.findall(r'initialTabId\\*"?:(\d+)', text)[0])


def tool_messages(body: dict) -> list[dict]:
    return [m for m in body["messages"] if m["role"] == "tool"]


def has_image(message: dict) -> bool:
    content = message.get("content")
    return isinstance(content, list) and any(p.get("type") == "image_url" for p in content)


class SidebarTests(unittest.TestCase):
    """The sidebar document, loaded in a tab of its own so that WebDriver can drive it."""

    handle = None

    @classmethod
    def setUpClass(cls):
        ff = E.ff
        ff.go_home()
        ff.driver.switch_to.new_window("tab")
        cls.handle = ff.driver.current_window_handle
        ff.driver.get(BASE + "sidebar/sidebar.html")
        E.cards = []

    @classmethod
    def tearDownClass(cls):
        E.ff.driver.switch_to.window(cls.handle)
        E.ff.driver.close()
        E.ff.go_home()

    def setUp(self):
        self.d = E.ff.driver
        self.d.switch_to.window(self.handle)
        E.llm.script.clear()
        E.llm.delay = 0

    def page(self) -> str:
        self.d.switch_to.window(self.handle)
        return self.d.execute_script("return document.body.innerText")

    def send(self, text: str) -> None:
        self.d.switch_to.window(self.handle)
        box = self.d.find_element(By.ID, "input")
        box.clear()
        box.send_keys(text)
        E.ff.click("#send")

    def run_until(self, needle: str, allow: str = "Allow once", timeout: float = 60) -> list[str]:
        """Wait for `needle` in the transcript, answering sidebar permission cards on the way."""
        cards = []
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.d.switch_to.window(self.handle)
            try:
                if E.ff.visible("#prompt"):
                    card = self.d.find_element(By.ID, "prompt").text
                    time.sleep(0.9)  # the card ignores input for a moment
                    for button in self.d.find_elements(By.CSS_SELECTOR, "#prompt button"):
                        if button.text.startswith(allow):
                            button.click()
                            cards.append(card)
                            break
                    time.sleep(0.3)
                    continue
                messages = self.d.find_element(By.ID, "messages").text
                if needle in messages and not E.ff.visible("#stop"):
                    return cards
            except StaleElementReferenceException:
                pass
            time.sleep(0.2)
        raise TimeoutError(f"no {needle!r} in sidebar; cards={cards}; page:\n{self.page()}")

    def test_30_consent_and_models(self):
        wait_until(lambda: E.ff.visible("#consent"), what="consent notice")
        E.ff.click("#accept-consent")
        wait_until(lambda: not E.ff.visible("#consent"), what="consent closed")
        wait_until(lambda: "fake-small" in [o.get_attribute("value") for o in self.d.find_elements(By.CSS_SELECTOR, "#model option")], what="model list")
        self.assertFalse(E.ff.visible("#banner-host"))
        self.assertFalse(E.ff.visible("#banner-config"))
        self.assertIn("Bearer sk-e2e-key", E.llm.auth)

    def test_31_full_agent_loop(self):
        seen = {}

        def first(body):
            seen["tab"] = tab_id_in(body)
            return {"text": "Opening the form.", "calls": [("navigate", {"url": url("/form"), "tabId": seen["tab"]})]}

        E.llm.script += [
            first,
            lambda body: {"calls": [("computer", {"action": "screenshot", "tabId": seen["tab"]})]},
            lambda body: {"calls": [("find", {"query": "press me button", "tabId": seen["tab"]})]},
            lambda body: {"calls": [("computer", {"action": "left_click", "tabId": seen["tab"], "ref": re.findall(r"ref_\d+", str(tool_messages(body)[-1]["content"]))[0]})]},
            {"text": "**All done** with the form."},
        ]
        start = len(E.llm.requests)
        self.send("Open the test form, take a screenshot and press the button")
        cards = self.run_until("All done")
        bodies = E.llm.requests[start:]
        self.assertEqual(len([b for b in bodies if b.get("stream")]), 5, self.page())
        self.assertTrue(cards, "no permission card was shown in the sidebar")
        self.assertIn("site.test", cards[0])
        names = {t["function"]["name"] for t in bodies[0]["tools"]}
        self.assertIn("computer", names)
        after_shot = bodies[2]["messages"]
        self.assertTrue(has_image(tool_messages(bodies[2])[-1]), json.dumps(after_shot)[-2000:])
        image = [p for p in tool_messages(bodies[2])[-1]["content"] if p["type"] == "image_url"][0]
        self.assertRegex(image["image_url"]["url"], r"^data:image/(jpeg|png);base64,")
        self.assertIn("clicked", E.ff.page_log(seen["tab"]))
        self.d.switch_to.window(self.handle)
        self.assertTrue(self.d.find_elements(By.CSS_SELECTOR, "#messages .thumbs img"), "no screenshot thumbnail")
        self.assertTrue(self.d.find_elements(By.CSS_SELECTOR, "#messages .assistant strong"), "markdown not rendered")
        tabs = {t["id"]: t for t in E.ff.tabs()}
        self.assertNotEqual(tabs[seen["tab"]]["groupId"], -1)
        own = [t for t in tabs.values() if t["url"].endswith("sidebar/sidebar.html")]
        self.assertEqual(own[0]["groupId"], -1, "the extension's own page was taken into the agent group")
        E.chat_tab = seen["tab"]

    def test_32_deny_in_sidebar(self):
        tab = E.chat_tab
        E.llm.script += [{"calls": [("get_page_text", {"tabId": tab})]}, {"text": "Understood, stopping there."}]
        start = len(E.llm.requests)
        self.send("Read the page")
        cards = self.run_until("Understood", allow="Deny")
        self.assertEqual(len(cards), 1)
        self.assertIn("declined", json.dumps(tool_messages(E.llm.requests[start + 1])[-1]))

    def test_33_stop_button(self):
        E.llm.delay = 0.4
        E.llm.script += [{"text": "slow " * 200}]
        self.send("Talk slowly")
        wait_until(lambda: E.ff.visible("#stop") and "slow slow" in self.page(), what="streaming")
        E.ff.click("#stop")
        wait_until(lambda: not E.ff.visible("#stop"), what="stopped")
        self.assertIn("Stopped.", self.page())

    def test_34_no_prompts_mode_and_new_chat(self):
        E.ff.click("#new-chat")
        wait_until(lambda: "All done" not in self.page(), what="new chat")
        self.d.find_element(By.CSS_SELECTOR, '#mode option[value="no_prompts"]').click()
        wait_until(lambda: E.ff.visible("#skip-warning"), what="warning")
        E.ff.click("#skip-confirm")
        seen = {}

        def first(body):
            seen["tab"] = tab_id_in(body)
            return {"calls": [("browser_batch", {"actions": [
                {"name": "navigate", "input": {"url": url("/article"), "tabId": seen["tab"]}},
                {"name": "get_page_text", "input": {"tabId": seen["tab"]}},
            ]})]}

        E.llm.script += [first, {"text": "Batch complete."}]
        self.send("Read the article")
        self.assertEqual(self.run_until("Batch complete."), [], "no_prompts still prompted")
        self.d.find_element(By.CSS_SELECTOR, '#mode option[value="confirm_each"]').click()

    def test_35_gateway_tools(self):
        ff = E.ff
        ff.open_home()
        wait_until(lambda: ff.driver.find_element(By.ID, "litellmUrl").get_attribute("value"), what="options")
        ff.click('#test-litellm')
        wait_until(lambda: "Connected. 2 model(s)" in ff.text('form[data-form="litellm"] [data-status]'), what="test connection")
        ff.click("#mcpGatewayEnabled")
        ff.click('form[data-form="gateway"] button[type=submit]')
        wait_until(lambda: ff.text('form[data-form="gateway"] [data-status]') == "Saved.", what="saved")
        ff.click("#test-gateway")
        wait_until(lambda: "demo (1 tools)" in ff.text('form[data-form="gateway"] [data-status]'), what="gateway list")
        self.d.switch_to.window(self.handle)
        E.llm.script += [{"calls": [("demo-echo", {"text": "ping"})]}, {"text": "Gateway replied."}]
        start = len(E.llm.requests)
        self.send("Use the echo tool")
        cards = self.run_until("Gateway replied.")
        self.assertEqual(len(cards), 1)
        self.assertEqual(E.llm.gateway_calls[-1], {"server_id": "demo-id", "name": "echo", "arguments": {"text": "ping"}})
        self.assertIn("echo: ping", json.dumps(tool_messages(E.llm.requests[start + 1])[-1]))

    def test_36_attach_screenshot_and_slash_menu(self):
        E.ff.click("#new-chat")
        box = self.d.find_element(By.ID, "input")
        box.clear()
        box.send_keys("/comp")
        wait_until(lambda: "/compact" in E.ff.text("#slash-menu"), what="slash menu")
        box.clear()


class UiTests(Case):
    async def pump_popups(self, done, timeout=60):
        prompts = []
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            info = E.ff.answer_prompt("once")
            if info:
                prompts.append(info)
            if done():
                return prompts
            await asyncio.sleep(0.3)
        raise TimeoutError(f"run did not finish; prompts={prompts}")

    def logs(self) -> list[dict]:
        data = E.ff.js("return await browser.storage.local.get(null)")
        for value in data.values():
            if isinstance(value, list) and value and isinstance(value[0], dict) and "taskId" in value[0]:
                return value
        return []

    async def test_40_manage_shortcut_and_test_run(self):
        ff = E.ff
        ff.open_home("automations/ui/manage.html#new")
        wait_until(lambda: ff.visible("#editor"), what="editor")
        ff.type_into('[name="title"]', "E2E task")
        ff.type_into('[name="command"]', "e2e-task")
        ff.type_into('[name="prompt"]', "Take a screenshot of the page and report.")
        ff.type_into('[name="url"]', url("/form"))
        ff.click('#editor button[type=submit]')
        wait_until(lambda: "E2E task" in ff.text("#shortcut-list"), what="saved shortcut")

        def shot(body):
            return {"calls": [("computer", {"action": "screenshot", "tabId": tab_id_in(body)})]}

        E.llm.script[:] = [shot, {"text": "Scheduled run report: ok."}]
        windows_before = len(ff.js("return await browser.windows.getAll()"))
        for button in ff.driver.find_elements(By.CSS_SELECTOR, "#shortcut-list button"):
            if button.text == "Test run":
                button.click()
                break
        prompts = await self.pump_popups(lambda: any(
            log.get("status") in ("completed", "failed") for log in self.logs()))
        log = self.logs()[0]
        self.assertEqual(log["status"], "completed", log)
        self.assertIn("Scheduled run report: ok.", json.dumps(log["messages"]))
        self.assertTrue(prompts, "a test run without a sidebar must ask in a popup")
        self.assertGreater(len(ff.js("return await browser.windows.getAll()")), windows_before)
        ff.open_home("automations/ui/manage.html#logs")
        wait_until(lambda: "E2E task: completed" in ff.text("#log-list"), what="log shown")

    async def test_41_bridge_shortcuts(self):
        listing = await self.ok("shortcuts_list")
        self.assertIn("e2e-task", listing.text)
        before = len(self.logs())
        E.llm.script[:] = [{"text": "Shortcut run finished."}]
        denied = await self.tool("shortcuts_execute", {"command": "e2e-task"}, answer="deny")
        self.assertEqual(denied.code, "permission.refused", denied)
        started = await self.ok("shortcuts_execute", {"command": "e2e-task"})
        self.assertFalse(started.prompts[0]["has_always"])
        await self.pump_popups(lambda: len(self.logs()) > before and self.logs()[0].get("status") in ("completed", "failed"))
        self.assertEqual(self.logs()[0]["status"], "completed", self.logs()[0])

    async def test_42_schedule_and_alarm(self):
        ff = E.ff
        ff.open_home("automations/ui/manage.html#schedule?prompt=Say+hello")
        wait_until(lambda: ff.visible("#editor"), what="editor")
        ff.type_into('[name="title"]', "Soon")
        soon = ff.js("const d = new Date(Date.now() + 70000); return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2,'0')).join(':')")
        ff.driver.execute_script("document.querySelector('[name=specificTime]').value = arguments[0]", soon)
        ff.click('#editor button[type=submit]')
        wait_until(lambda: "Soon" in ff.text("#task-list"), what="task listed")
        self.assertIn("Next run:", ff.text("#task-list"))
        def task_alarm():
            alarms = ff.js("return (await browser.alarms.getAll()).map(a => [a.name, a.scheduledTime - Date.now()])")
            return [delay for name, delay in alarms if "bridge" not in name]

        delays = wait_until(task_alarm, timeout=5, what="task alarm")
        self.assertTrue(0 < delays[0] <= 71000, delays)
        # Let the real alarm fire.
        E.llm.script[:] = [{"text": "Hello from the alarm."}]
        await self.pump_popups(lambda: any(
            log.get("trigger") == "schedule" and log.get("status") in ("completed", "failed") for log in self.logs()), timeout=100)
        log = [entry for entry in self.logs() if entry.get("trigger") == "schedule"][0]
        self.assertEqual(log["status"], "completed", log)

    async def test_43_record_workflow(self):
        ff = E.ff
        ff.open_home("automations/ui/manage.html#record")
        wait_until(lambda: ff.visible("#record-start"), what="recorder")
        ff.type_into("#record-url", url("/record", "other.test"))
        handles = set(ff.driver.window_handles)
        ff.click("#record-start")
        wait_until(lambda: set(ff.driver.window_handles) - handles, what="recorded tab")
        recorded = (set(ff.driver.window_handles) - handles).pop()
        ff.driver.switch_to.window(recorded)
        wait_until(lambda: ff.exists("#btn"), what="page")
        time.sleep(1.5)
        ff.click("#btn")
        time.sleep(1)
        ff.driver.find_element(By.ID, "name").send_keys("Recorded Name")
        ff.driver.find_element(By.ID, "pw").send_keys("TopSecret99")
        ff.click("#btn")
        time.sleep(1.5)
        ff.go_home()
        wait_until(lambda: ff.visible("#record-controls"), what="controls")
        status = ff.js("return await browser.runtime.sendMessage({ns: 'recorder', type: 'status'})")
        dump = json.dumps(status)
        self.assertIn("Recorded Name", dump)
        self.assertNotIn("TopSecret99", dump)
        self.assertNotIn("hunter2", dump)
        actions = [step["action"] for step in status["steps"]]
        self.assertIn("click", actions, dump)
        self.assertIn("type", actions, dump)
        self.assertTrue(any(step["hasScreenshot"] for step in status["steps"]), dump)
        ff.click("#record-stop")
        wait_until(lambda: "stopped" in ff.text("#record-state"), what="stopped")
        ff.click("#record-save")
        wait_until(lambda: ff.visible("#editor"), what="draft")
        self.assertEqual(ff.driver.find_element(By.CSS_SELECTOR, '[name="command"]').get_attribute("value"), "recorded-flow")
        ff.click('#editor button[type=submit]')
        wait_until(lambda: "Recorded flow" in ff.text("#shortcut-list"), what="saved")

    async def test_44_native_sidebar_and_blocked_page(self):
        ff = E.ff
        ff.open_home()
        widget = re.sub(r"[^a-z0-9_-]", "_", ADDON_ID.lower()) + "-sidebar-action"
        with ff.driver.context("chrome"):
            ff.driver.execute_async_script(
                "const done = arguments[arguments.length - 1]; SidebarController.show(arguments[0]).then(done, done);", widget)
        wait_until(lambda: ff.js("return await browser.sidebarAction.isOpen({})"), what="native sidebar open")
        time.sleep(2)
        with ff.driver.context("chrome"):
            ff.driver.execute_script("SidebarController.hide()")
        ff.open_home("pages/blocked.html?url=http%3A%2F%2Fblocked.test%2F")
        self.assertIn("blocked.test", ff.text("body"))
        ff.open_home()


class ConsoleTests(unittest.TestCase):
    # Messages Firefox itself logs in situations these tests create on purpose. Each pattern
    # is deliberately narrow; anything else fails the run.
    EXPECTED = (
        # Firefox stops any script, however short, that is running in a window being torn down.
        r"^warning: Script terminated by timeout at:\n(\S*@\S*/content/[\w-]+\.js:\d+:\d+\n)+ @ ",
        # A content script's message was still in flight when its page unloaded.
        r"^error: Promise rejected after context unloaded: Actor 'Conduits' destroyed .*\n @ \S+/content/",
        # A tool ran against our own blocked-site page: Firefox refuses to script it, as intended.
        r"Content Script execution in moz-extension document has .*blocked.* @ \S+/pages/blocked\.html",
        # test_26 stops the bridge on purpose.
        r"can.t establish a connection to the server at ws://127\.0\.0\.1:\d+/ws",
    )

    def test_99_no_unexplained_console_errors(self):
        found = E.ff.extension_console_errors() + [
            line for line in E.ff.console_api_lines()
            if BASE in line or "bridge" in line.lower() or "failed" in line.lower()]
        unexpected = [m for m in found if not any(re.search(e, m) for e in self.EXPECTED)]
        self.assertEqual(unexpected, [], "\n".join(unexpected))
