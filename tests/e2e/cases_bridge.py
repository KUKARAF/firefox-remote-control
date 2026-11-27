# SPDX-License-Identifier: AGPL-3.0-or-later
"""Bridge-surface tools, tab isolation, permissions, block list, Stop and reconnect."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import json
import re
import time

from PIL import Image
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys

from env import E, Case, url
from harness import WS_TOKEN, wait_until


def png_b64(size=(40, 30), colour=(10, 200, 30)) -> str:
    buffer = io.BytesIO()
    Image.new("RGB", size, colour).save(buffer, "PNG")
    return base64.b64encode(buffer.getvalue()).decode()


class BridgeToolTests(Case):
    async def test_00_configure_through_options_page(self):
        ff = E.ff
        ff.open_home()
        wait_until(lambda: ff.driver.find_element(By.ID, "bridgeUrl").get_attribute("value"), what="options filled")
        self.assertFalse(ff.visible("#host-access"), "all-sites access missing")
        ff.type_into("#litellmUrl", E.llm.url)
        ff.type_into("#litellmKey", "sk-e2e-key")
        ff.type_into("#model", "fake-model")
        ff.click('form[data-form="litellm"] button[type=submit]')
        wait_until(lambda: ff.text('form[data-form="litellm"] [data-status]') == "Saved.", what="litellm saved")
        for box, host in (("blocked", "blocked.test"), ("alwaysAsk", "ask.test")):
            ff.driver.find_element(By.ID, box).send_keys("\n" + host)
        ff.click('form[data-form="blocklist"] button[type=submit]')
        wait_until(lambda: ff.text('form[data-form="blocklist"] [data-status]') == "Saved.", what="blocklist saved")
        ff.click("#bridgeEnabled")
        ff.type_into("#bridgeUrl", E.bridge.ws_url)
        ff.type_into("#bridgeToken", WS_TOKEN)
        ff.click('form[data-form="bridge"] button[type=submit]')
        wait_until(lambda: ff.text("#bridge-state") == "connected", what="bridge connected")
        wait_until(lambda: E.bridge.health().get("browser_connected", True), what="health")

    async def test_01_tool_list(self):
        names = {t.name for t in (await self.client.list_tools()).tools}
        expected = json.loads((E.root / "extension/tools/schemas.json").read_text())["tools"]
        self.assertEqual(names, {t["name"] for t in expected if "bridge" in t["surfaces"]})

    async def test_02_tabs_navigate_screenshot(self):
        tab = await self.agent_tab()
        group = [t for t in E.ff.tabs() if t["id"] == tab][0]
        self.assertNotEqual(group["groupId"], -1, "agent tab is not in a Firefox tab group")
        title = E.ff.js("return (await browser.tabGroups.get(a[0])).title", group["groupId"])
        self.assertIn("Remote control", title)
        reply = await self.ok("navigate", {"url": url("/form"), "tabId": tab})
        self.assertEqual(len(reply.prompts), 1, reply)
        self.assertIn("site.test", reply.prompts[0]["host"])
        self.assertIn("Open a page", reply.prompts[0]["heading"])
        self.assertIn("site.test", reply.text, "tab context block missing")
        shot = await self.ok("computer", {"action": "screenshot", "tabId": tab})
        self.assertEqual(len(shot.images), 1, shot)
        image = shot.image()
        self.assertGreater(image.width, 400)
        self.assertGreater(len(set(image.convert("L").getdata())), 3, "screenshot is blank")
        self.assertRegex(shot.text, r"shot_\w+")
        self.assertTrue(shot.prompts, "screenshot was not gated by a prompt")

    async def test_03_read_page_find_text(self):
        tab = await self.goto("/form")
        tree = await self.ok("read_page", {"tabId": tab, "filter": "interactive"})
        self.assertIn('button "Press me"', tree.text)
        self.assertNotIn("hunter2", tree.text)
        full = await self.ok("read_page", {"tabId": tab})
        self.assertNotIn("hunter2", full.text)
        sub = await self.ok("read_page", {"tabId": tab, "ref_id": self.ref(tree.text, '"Press me"')})
        self.assertIn("Press me", sub.text)
        found = await self.ok("find", {"tabId": tab, "query": "press me button"})
        self.assertIn("Press me", found.text)
        await self.goto("/article")
        text = await self.ok("get_page_text", {"tabId": tab})
        self.assertIn("First paragraph of the readable article text.", text.text)
        self.assertNotIn("Menu junk", text.text)

    async def test_04_input_actions(self):
        tab = await self.goto("/form")
        tree = (await self.ok("read_page", {"tabId": tab, "filter": "interactive"})).text
        button = self.ref(tree, 'button "Press me"')

        def computer(action, **extra):
            return self.ok("computer", {"action": action, "tabId": tab, **extra})

        first = await computer("left_click", ref=button)
        self.assertTrue(first.prompts, "click was not gated")
        self.assertTrue(first.prompts[0]["has_screenshot"], "click prompt lacks a screenshot")
        self.assertIn("clicked", E.ff.page_log(tab))
        await computer("double_click", ref=button)
        self.assertIn("dblclicked", E.ff.page_log(tab))
        await computer("right_click", ref=button)
        self.assertIn("context", E.ff.page_log(tab))

        await self.ok("form_input", {"tabId": tab, "ref": self.ref(tree, '"Full name"'), "value": "Ada"})
        await self.ok("form_input", {"tabId": tab, "ref": self.ref(tree, "checkbox"), "value": True})
        await self.ok("form_input", {"tabId": tab, "ref": self.ref(tree, "combobox"), "value": "Green"})
        values = "[document.getElementById('name').value, document.getElementById('agree').checked, document.getElementById('color').value].join()"
        self.assertEqual(E.ff.in_tab(tab, values), "Ada,true,g")

        # Coordinate click into the name field using screenshot pixels, then type and keys.
        shot = await computer("screenshot")
        box = E.ff.in_tab(tab, "(() => { const r = document.getElementById('name').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2, innerWidth]; })()")
        scale = shot.image().width / box[2]
        point = [round(box[0] * scale), round(box[1] * scale)]
        await computer("triple_click", coordinate=point)
        await computer("type", text="Grace Hopper")
        self.assertEqual(E.ff.in_tab(tab, "document.getElementById('name').value"), "Grace Hopper")
        await computer("key", text="Backspace", repeat=3)
        self.assertEqual(E.ff.in_tab(tab, "document.getElementById('name').value"), "Grace Hop")
        await computer("key", text="ctrl+a Delete")
        self.assertEqual(E.ff.in_tab(tab, "document.getElementById('name').value"), "")
        await computer("type", text="x\n")
        self.assertIn("submitted", E.ff.page_log(tab))

        edit = self.ref(tree, "Rich editor")
        await computer("left_click", ref=edit)
        await computer("type", text="rich text")
        self.assertEqual(E.ff.in_tab(tab, "document.getElementById('edit').innerText.trim()"), "rich text")

        full = (await self.ok("read_page", {"tabId": tab})).text
        await computer("hover", ref=self.ref(full, "Hover here"))
        self.assertIn("hovered", E.ff.page_log(tab))

        await computer("scroll_to", ref=self.ref(full, "Drag source"))
        shot = await computer("screenshot")
        centres = E.ff.in_tab(tab, "(() => ['src','dst'].map(i => { const r = document.getElementById(i).getBoundingClientRect(); return [r.x + 40, r.y + r.height / 2]; }).concat([[innerWidth]]))()")
        scale = shot.image().width / centres[2][0]
        start, end = ([round(v * scale) for v in c] for c in centres[:2])
        drag = await computer("left_click_drag", start_coordinate=start, coordinate=end)
        self.assertIn("drag-dropped payload", E.ff.page_log(tab), drag)

        E.ff.in_tab(tab, "scrollTo(0, 0)")
        scrolled = await computer("scroll", coordinate=[300, 300], scroll_direction="down", scroll_amount=5)
        self.assertEqual(len(scrolled.images), 1, scrolled)
        self.assertGreater(E.ff.in_tab(tab, "scrollY"), 100)
        bottom = (await self.ok("find", {"tabId": tab, "query": "bottom button"})).text
        ref = re.search(r"(?:f\d+_)?ref_\d+", bottom).group(0)
        await computer("scroll_to", ref=ref)
        await computer("left_click", ref=ref)
        self.assertIn("bottom clicked", E.ff.page_log(tab))

        zoomed = await computer("zoom", region=[0, 0, 300, 200])
        self.assertEqual(len(zoomed.images), 1)
        waited = await computer("wait", duration=1)
        self.assertIn("Waited", waited.text)
        E.ff.in_tab(tab, "scrollTo(0, 0)")
        before = (await computer("screenshot")).image()
        self.assertGreater(before.width, 300)

    async def test_05_uploads(self):
        tab = await self.goto("/form")
        tree = (await self.ok("read_page", {"tabId": tab})).text
        file_ref = self.ref(tree, 'type="file"')
        data = base64.b64encode(b"hello file").decode()
        await self.ok("file_upload", {"tabId": tab, "ref": file_ref,
                                      "files": [{"name": "a.txt", "data": data, "mimeType": "text/plain"}]})
        self.assertIn("file a.txt:10", E.ff.page_log(tab))
        shot = await self.ok("computer", {"action": "screenshot", "tabId": tab})
        image_id = re.search(r"shot_\w+", shot.text).group(0)
        await self.ok("upload_image", {"tabId": tab, "imageId": image_id, "ref": file_ref})
        self.assertRegex(E.ff.page_log(tab), r"file image\.jpg:\d{3,}")
        reply = await self.ok("upload_image", {"tabId": tab, "imageId": image_id, "ref": self.ref(tree, "Drop zone")})
        self.assertRegex(E.ff.page_log(tab), r"dropped image\.jpg:\d{3,}:image/jpeg", reply)
        self.assertNotIn("did not signal", reply.text)

    async def test_06_javascript(self):
        tab = await self.goto("/console")
        reply = await self.ok("javascript_tool", {"action": "javascript_exec", "tabId": tab,
                                                  "text": "await Promise.resolve(1); window.pageGlobal"})
        self.assertIn("page-global-value", reply.text)
        self.assertTrue(reply.prompts)
        self.assertFalse(reply.prompts[0]["has_always"])
        self.assertIn("window.pageGlobal", reply.prompts[0]["preview"])
        bad = await self.tool("javascript_tool", {"action": "javascript_exec", "tabId": tab, "text": "nope()"})
        self.assertTrue(bad.is_error)
        self.assertIn("nope", bad.text)

    async def test_07_console_and_network(self):
        tab = await self.agent_tab()
        await self.goto("/console", tab=tab)
        await asyncio.sleep(1)
        reply = await self.ok("read_console_messages", {"tabId": tab})
        for needle in ("hello-from-load world {a: [1, 2]}", "careful-warning", "deliberate-test-error", "uncaught-boom"):
            self.assertIn(needle, reply.text)
        errors = await self.ok("read_console_messages", {"tabId": tab, "onlyErrors": True, "clear": True})
        self.assertNotIn("careful-warning", errors.text)
        network = await self.ok("read_network_requests", {"tabId": tab})
        self.assertRegex(network.text, r"GET 200 \S+/console\b")
        self.assertRegex(network.text, r"GET 404 \S+/missing-resource")
        filtered = await self.ok("read_network_requests", {"tabId": tab, "urlPattern": "console.js"})
        self.assertNotIn("missing-resource", filtered.text)

    async def test_08_strict_csp_page(self):
        tab = await self.agent_tab()
        await self.goto("/csp", tab=tab)
        tree = (await self.ok("read_page", {"tabId": tab, "filter": "interactive"})).text
        await self.ok("computer", {"action": "left_click", "tabId": tab, "ref": self.ref(tree, '"Press me"')})
        self.assertIn("clicked", E.ff.page_log(tab))
        await self.ok("computer", {"action": "screenshot", "tabId": tab})
        # The page forbids eval, so the tool must refuse: no fallback into an extension realm.
        for code in ("document.title", "typeof browser === 'undefined' ? 'x' : Object.keys(browser)"):
            reply = await self.tool("javascript_tool", {"action": "javascript_exec", "tabId": tab, "text": code})
            self.assertEqual(reply.code, "script.csp_blocked", reply)
            self.assertNotIn("CSP page", reply.text)
            self.assertNotIn("storage", reply.text)
        E.ff.in_tab(tab, "window.wrappedJSObject.console.log('csp-console-line')")
        console = await self.ok("read_console_messages", {"tabId": tab})
        self.assertIn("csp-console-line", console.text)

    async def test_09_frames_and_shadow_dom(self):
        tab = await self.goto("/frames")
        await asyncio.sleep(1)
        tree = (await self.ok("read_page", {"tabId": tab})).text
        for needle in ("Open shadow button", "Closed shadow button", "Inner same-origin button",
                       "Inner cross-origin button"):
            self.assertIn(needle, tree)
        for label in ("Open shadow button", "Closed shadow button"):
            await self.ok("computer", {"action": "left_click", "tabId": tab, "ref": self.ref(tree, label)})
        self.assertIn("open-shadow-clicked", E.ff.page_log(tab))
        self.assertIn("closed-shadow-clicked", E.ff.page_log(tab))
        frames = E.ff.js("return (await browser.webNavigation.getAllFrames({tabId: a[0]})).map(f => [f.frameId, f.url])", tab)
        by_path = {u.rsplit("/", 1)[1]: i for i, u in frames}
        cross_ref = self.ref(tree, "Inner cross-origin button")
        self.assertTrue(cross_ref.startswith("f"), cross_ref)
        await self.ok("computer", {"action": "left_click", "tabId": tab, "ref": cross_ref})
        self.assertIn("inner-clicked", E.ff.in_tab(tab, "document.getElementById('log').textContent", by_path["inner-cross"]))
        # By screenshot coordinate, through the frame boundary, then typing into the frame.
        shot = await self.ok("computer", {"action": "screenshot", "tabId": tab})
        inner = "(() => { const r = document.getElementById(%r).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()"
        outer = E.ff.in_tab(tab, "(() => { const r = document.getElementById('same').getBoundingClientRect(); return [r.x + 2, r.y + 2, innerWidth]; })()")
        scale = shot.image().width / outer[2]
        for element in ("inner", "ii"):
            point = E.ff.in_tab(tab, inner % element, by_path["inner-same"])
            await self.ok("computer", {"action": "left_click", "tabId": tab,
                                       "coordinate": [round((outer[0] + point[0]) * scale), round((outer[1] + point[1]) * scale)]})
        await self.ok("computer", {"action": "type", "tabId": tab, "text": "typed in frame"})
        self.assertIn("inner-clicked", E.ff.in_tab(tab, "document.getElementById('log').textContent", by_path["inner-same"]))
        self.assertEqual(E.ff.in_tab(tab, "document.getElementById('ii').value", by_path["inner-same"]), "typed in frame")
        await self.ok("form_input", {"tabId": tab, "ref": self.ref(tree, "cross-origin frame input"), "value": "via ref"})
        self.assertEqual(E.ff.in_tab(tab, "document.getElementById('ii').value", by_path["inner-cross"]), "via ref")

    async def test_10_refs_are_not_reused_across_documents(self):
        tab = await self.goto("/form")
        tree = (await self.ok("read_page", {"tabId": tab, "filter": "interactive"})).text
        old = self.ref(tree, '"Press me"')
        await self.goto("/form", tab=tab)
        await self.ok("computer", {"action": "wait", "tabId": tab, "duration": 0.5})
        again = (await self.ok("read_page", {"tabId": tab, "filter": "interactive"})).text
        self.assertNotIn(f"[{old}]", again)
        stale = await self.tool("computer", {"action": "left_click", "tabId": tab, "ref": old})
        self.assertTrue(stale.is_error, stale)
        self.assertNotIn("clicked", E.ff.page_log(tab))

    async def test_11_batch_plan_window_tabs(self):
        tab = await self.agent_tab()
        reply = await self.ok("browser_batch", {"actions": [
            {"name": "navigate", "input": {"url": url("/form"), "tabId": tab}},
            {"name": "computer", "input": {"action": "screenshot", "tabId": tab}},
            {"name": "get_page_text", "input": {"tabId": tab}},
        ]})
        self.assertEqual(len(reply.images), 1, reply)
        self.assertIn("Test form", reply.text)
        failed = await self.tool("browser_batch", {"actions": [
            {"name": "computer", "input": {"action": "left_click", "tabId": tab, "ref": "ref_999999999"}},
            {"name": "tabs_create", "input": {}},
        ]})
        self.assertTrue(failed.is_error)
        self.assertIn("item 1 of 2", failed.text)

        created = await self.ok("tabs_create")
        second = int(re.search(r"tabId (\d+)", created.text).group(1))
        await self.ok("tabs_close", {"tabId": second})
        self.assertNotIn(second, [t["id"] for t in E.ff.tabs()])

        resized = await self.ok("resize_window", {"tabId": tab, "width": 1000, "height": 800})
        self.assertIn("1000x800", resized.text)

        # A plan approval lasts as long as its bridge session, so it gets a session of its own.
        async with E.bridge.client("planned") as client:
            planned = await self.agent_tab(client)
            await self.ok("navigate", {"url": url("/form"), "tabId": planned}, client=client)
            plan = await self.ok("update_plan", {"domains": [f"site.test:{E.pages.server_address[1]}"],
                                                 "approach": ["Look at the form"]}, client=client)
            self.assertEqual(len(plan.prompts), 1)
            self.assertIn("plan", plan.prompts[0]["heading"].lower())
            quiet = await self.ok("computer", {"action": "screenshot", "tabId": planned}, answer=None, client=client)
            self.assertEqual(len(quiet.images), 1)
            outside = await self.tool("navigate", {"url": url("/article", "other.test"), "tabId": planned},
                                      answer=None, client=client)
            self.assertEqual(outside.code, "permission.refused", outside)

        listing = await self.ok("shortcuts_list")
        self.assertIn("shortcuts", listing.text)
        missing = await self.tool("shortcuts_execute", {"command": "does-not-exist"})
        self.assertEqual(missing.code, "shortcut.unknown", missing)

    async def test_12_gif_export(self):
        async with E.bridge.client("gif") as client:
            tab = await self.agent_tab(client)
            await self.ok("navigate", {"url": url("/form"), "tabId": tab}, client=client)
            await self.ok("gif_creator", {"action": "start_recording", "tabId": tab}, client=client)
            await self.ok("computer", {"action": "left_click", "tabId": tab, "coordinate": [200, 200]}, client=client)
            await self.ok("computer", {"action": "scroll", "tabId": tab, "coordinate": [200, 200]}, client=client)
            await self.ok("gif_creator", {"action": "stop_recording", "tabId": tab}, client=client)
            reply = await self.ok("gif_creator", {"action": "export", "tabId": tab, "download": True,
                                                  "filename": "e2e.gif"}, client=client)
            self.assertIn("e2e.gif", reply.text)
            path = E.ff.downloads / "e2e.gif"
            wait_until(lambda: path.exists() and path.stat().st_size > 1000, what="downloaded gif")
            time.sleep(0.5)
            image = Image.open(path)
            self.assertEqual(image.format, "GIF")
            self.assertGreaterEqual(image.n_frames, 3)
            for frame in range(image.n_frames):
                image.seek(frame)
                image.load()
            # Drop the next recording onto the page.
            await self.ok("gif_creator", {"action": "start_recording", "tabId": tab}, client=client)
            await self.ok("gif_creator", {"action": "stop_recording", "tabId": tab}, client=client)
            shot = await self.ok("computer", {"action": "screenshot", "tabId": tab}, client=client)
            E.ff.in_tab(tab, "scrollTo(0, 0)")
            box = E.ff.in_tab(tab, "(() => { const e = document.getElementById('drop'); e.scrollIntoView(); const r = e.getBoundingClientRect(); return [r.x + 20, r.y + 20]; })()")
            self.assertTrue(shot.images)
            await self.ok("gif_creator", {"action": "export", "tabId": tab, "coordinate": [round(box[0]), round(box[1])]}, client=client)
            self.assertRegex(E.ff.page_log(tab), r"dropped \S+\.gif:\d+:image/gif")


class SafetyTests(Case):
    async def test_20_tab_group_isolation(self):
        mine = await self.agent_tab()
        async with E.bridge.client("other-session") as other:
            theirs = await self.agent_tab(other)
            self.assertNotEqual(mine, theirs)
            groups = {t["id"]: t["groupId"] for t in E.ff.tabs()}
            self.assertNotEqual(groups[mine], groups[theirs])
            for name, args in (("computer", {"action": "screenshot", "tabId": mine}),
                               ("navigate", {"url": url("/form"), "tabId": mine}),
                               ("tabs_close", {"tabId": mine}),
                               ("get_page_text", {"tabId": mine})):
                reply = await self.tool(name, args, client=other)
                self.assertEqual(reply.code, "tab.outside_session", f"{name}: {reply}")
                self.assertEqual(reply.prompts, [])
            listing = await self.ok("tabs_context", client=other)
            self.assertNotIn(f'"tabId":{mine},', listing.text.replace(" ", ""))
        # A tab the user opened is not reachable.
        user_tab = E.ff.js("return (await browser.tabs.create({url: a[0], active: false})).id", url("/article"))
        reply = await self.tool("get_page_text", {"tabId": user_tab})
        self.assertEqual(reply.code, "tab.outside_session", reply)
        # The user drags it into the group: now it is. Dragged out: gone again.
        group_id = [t for t in E.ff.tabs() if t["id"] == mine][0]["groupId"]
        E.ff.js("await browser.tabs.group({groupId: a[0], tabIds: [a[1]]})", group_id, user_tab)
        time.sleep(0.5)
        await self.ok("get_page_text", {"tabId": user_tab})
        E.ff.js("await browser.tabs.ungroup([a[0]])", user_tab)
        time.sleep(0.5)
        reply = await self.tool("get_page_text", {"tabId": user_tab})
        self.assertEqual(reply.code, "tab.outside_session", reply)
        E.ff.js("await browser.tabs.remove(a[0])", user_tab)

    async def test_21_permission_deny_close_and_always(self):
        async with E.bridge.client("perm") as client:
            tab = await self.agent_tab(client)
            args = {"url": url("/article", "other.test"), "tabId": tab}
            denied = await self.tool("navigate", args, answer="deny", client=client)
            self.assertEqual(denied.code, "permission.refused", denied)
            self.assertEqual(len(denied.prompts), 1)
            self.assertNotIn("other.test", [t for t in E.ff.tabs() if t["id"] == tab][0]["url"])
            closed = await self.tool("navigate", args, answer="close", client=client)
            self.assertEqual(closed.code, "permission.refused", closed)
            allowed = await self.ok("navigate", args, answer="always", client=client)
            self.assertTrue(allowed.prompts[0]["has_always"])
            silent = await self.ok("navigate", args, answer=None, client=client)
            self.assertEqual(silent.prompts, [])
            # A standing grant covers the action it was given for, over that scheme, only.
            read = await self.ok("get_page_text", {"tabId": tab}, client=client)
            self.assertEqual(len(read.prompts), 1, "opening pages must not imply reading them")
            # "Always ask" sites offer no standing grant.
            asked = await self.ok("navigate", {"url": url("/article", "ask.test"), "tabId": tab}, client=client)
            self.assertFalse(asked.prompts[0]["has_always"])
        E.ff.open_home()
        wait_until(lambda: "other.test" in E.ff.text("#grant-list"), what="grant listed in options")
        E.ff.driver.find_element(By.CSS_SELECTOR, "#grant-list button").click()
        wait_until(lambda: "other.test" not in E.ff.text("#grant-list"), what="grant revoked")

    async def test_22_blocklist(self):
        tab = await self.agent_tab()
        direct = await self.tool("navigate", {"url": url("/article", "blocked.test"), "tabId": tab})
        self.assertEqual(direct.code, "site.blocked", direct)
        self.assertEqual(direct.prompts, [])
        metadata = await self.tool("navigate", {"url": "http://169.254.169.254/latest", "tabId": tab})
        self.assertEqual(metadata.code, "site.blocked", metadata)
        redirected = await self.tool("navigate", {"url": url("/redirect-blocked"), "tabId": tab})
        self.assertTrue(redirected.is_error, redirected)
        self.assertNotIn("The Heading", redirected.text)
        time.sleep(1)
        after = await self.tool("get_page_text", {"tabId": tab})
        self.assertNotIn("First paragraph", after.text)
        await self.goto("/link-blocked", tab=tab)
        tree = (await self.ok("read_page", {"tabId": tab, "filter": "interactive"})).text
        clicked = await self.tool("computer", {"action": "left_click", "tabId": tab, "ref": self.ref(tree, "Go to blocked")})
        time.sleep(1.5)
        shot = await self.tool("computer", {"action": "screenshot", "tabId": tab})
        self.assertTrue(clicked.is_error or shot.is_error, f"{clicked} / {shot}")
        self.assertEqual(shot.images, [])
        await self.goto("/form", tab=tab)

    async def test_23_unsaved_changes(self):
        tab = await self.goto("/unsaved")
        time.sleep(0.5)
        held = await self.tool("navigate", {"url": url("/form"), "tabId": tab})
        self.assertEqual(held.code, "navigation.held_by_page", held)
        await self.ok("navigate", {"url": url("/form"), "tabId": tab, "force": True})
        back = await self.ok("navigate", {"url": "back", "tabId": tab})
        self.assertIn("back", back.text.lower())
        time.sleep(0.5)
        await self.ok("navigate", {"url": url("/form"), "tabId": tab, "force": True})

    async def test_24_cancel_from_client(self):
        tab = await self.goto("/form")
        task = asyncio.ensure_future(self.client.call_tool("computer", {"action": "left_click", "tabId": tab, "coordinate": [200, 200]}))
        for _ in range(60):
            await asyncio.sleep(0.25)
            if E.ff.prompt_handle():
                break
        self.assertIsNotNone(E.ff.prompt_handle(), "no prompt appeared")
        E.ff.go_home()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        for _ in range(40):
            await asyncio.sleep(0.25)
            if not E.ff.prompt_handle():
                break
        self.assertIsNone(E.ff.prompt_handle(), "popup stayed open after the client cancelled")
        E.ff.go_home()

    async def test_25_stop_button_and_reconnect(self):
        async with E.bridge.client("stopme") as client:
            tab = await self.agent_tab(client)
            await self.ok("navigate", {"url": url("/article?stop-test", "ask.test"), "tabId": tab}, client=client)
            await self.ok("get_page_text", {"tabId": tab}, client=client)
            waiting = asyncio.ensure_future(
                self.tool("computer", {"action": "wait", "tabId": tab, "duration": 10}, answer=None, client=client))
            await asyncio.sleep(1.5)
            self.assertTrue(E.ff.click_stop("stop-test"), "Stop button not found on the page")
            reply = await waiting
            self.assertEqual(reply.code, "session.stopped", reply)
            again = await self.tool("tabs_context", client=client)
            self.assertEqual(again.code, "session.stopped", again)
        # The client chooses session ids, so a Stop halts every one of them.
        for name in ("default", "stopme2"):
            async with E.bridge.client(name) as client:
                other = await self.tool("tabs_context", client=client)
                self.assertEqual(other.code, "session.stopped", other)
        E.ff.open_home()
        E.ff.click("#bridge-connect")
        wait_until(lambda: E.ff.text("#bridge-state") == "connected", what="reconnected")
        async with E.bridge.client("stopme") as client:
            await self.ok("tabs_context", client=client)

    async def test_26_bridge_restart_reconnects(self):
        tab = await self.goto("/form")
        E.bridge.stop()
        await asyncio.sleep(2)
        E.ff.open_home()
        wait_until(lambda: E.ff.text("#bridge-state") != "connected", what="disconnect noticed")
        E.bridge.start()
        wait_until(lambda: E.ff.text("#bridge-state") == "connected", timeout=60, what="automatic reconnect")
        async with E.bridge.client() as client:
            reply = await self.ok("tabs_context", client=client)
            self.assertIn(str(tab), reply.text, "tab group lost across reconnect")

    async def test_27_disconnect_button(self):
        E.ff.open_home()
        E.ff.click("#bridge-disconnect")
        wait_until(lambda: E.ff.text("#bridge-state") == "stopped", what="stopped")
        reply = await self.tool("tabs_context")
        self.assertTrue(reply.is_error, reply)
        E.ff.click("#bridge-connect")
        wait_until(lambda: E.ff.text("#bridge-state") == "connected", what="connected")

    async def test_29a_popup_cannot_be_approved_by_keyboard(self):
        tab = await self.goto("/form")
        task = asyncio.ensure_future(self.client.call_tool("get_page_text", {"tabId": tab}))
        handle = None
        for _ in range(60):
            await asyncio.sleep(0.25)
            handle = E.ff.prompt_handle()
            if handle:
                break
        self.assertIsNotNone(handle, "no prompt appeared")
        driver = E.ff.driver
        wait_until(lambda: driver.find_element(By.ID, "once").is_enabled(), what="armed")
        for keys in (Keys.ENTER, (Keys.CONTROL, Keys.ENTER), Keys.SPACE):
            chord = ActionChains(driver)
            if isinstance(keys, tuple):
                chord.key_down(keys[0]).send_keys(keys[1]).key_up(keys[0]).perform()
            else:
                chord.send_keys(keys).perform()
        # Even with the focus on an approving button.
        for button in ("once", "always"):
            driver.execute_script("document.getElementById(arguments[0]).focus()", button)
            ActionChains(driver).send_keys(Keys.ENTER).perform()
            ActionChains(driver).send_keys(Keys.SPACE).perform()
        await asyncio.sleep(1)
        self.assertFalse(task.done(), "a key press approved the request")
        ActionChains(driver).send_keys(Keys.ESCAPE).perform()
        reply = await asyncio.wait_for(task, 10)
        E.ff.go_home()
        self.assertTrue(reply.is_error, reply)

    async def test_29b_embedded_frames_need_their_own_permission(self):
        async with E.bridge.client("frames") as client:
            tab = await self.agent_tab(client)
            await self.ok("navigate", {"url": url("/frames"), "tabId": tab}, client=client)
            await asyncio.sleep(1)
            tree = await self.ok("read_page", {"tabId": tab}, client=client)
            self.assertEqual(len(tree.prompts), 2, tree.prompts)
            self.assertIn("other.test", tree.prompts[1]["host"])
            self.assertIn("embedded in", tree.prompts[1]["preview"].lower())
            # Allow the page, refuse the frame: its content stays out.
            task = asyncio.ensure_future(client.call_tool("read_page", {"tabId": tab}))
            while not task.done():
                handle = E.ff.prompt_handle()
                if handle:
                    host = E.ff.text("#host")
                    E.ff.answer_prompt("deny" if "other.test" in host else "once")
                E.ff.go_home()
                await asyncio.sleep(0.3)
            text = "\n".join(c.text for c in task.result().content if c.type == "text")
            self.assertIn("Inner same-origin button", text)
            self.assertNotIn("Inner cross-origin button", text)
            self.assertIn("withheld: no permission", text)

    async def test_29c_blocked_targets_receive_no_request(self):
        tab = await self.goto("/form")
        E.pages.seen.clear()
        for path in ("/redirect-blocked", "/frame-blocked"):
            await self.tool("navigate", {"url": url(path), "tabId": tab})
            await asyncio.sleep(1)
        await self.goto("/link-blocked", tab=tab)
        tree = (await self.ok("read_page", {"tabId": tab, "filter": "interactive"})).text
        await self.tool("computer", {"action": "left_click", "tabId": tab, "ref": self.ref(tree, "Go to blocked")})
        await asyncio.sleep(1.5)
        self.assertTrue(any(path == "/redirect-blocked" for _, path in E.pages.seen))
        reached = [entry for entry in E.pages.seen if entry[0].startswith("blocked.test")]
        self.assertEqual(reached, [], "the browser sent a request to a blocked site")
        await self.goto("/form", tab=tab)

    async def test_29d_blank_popup_filled_by_a_page_is_judged_as_that_page(self):
        tab = await self.agent_tab()
        await self.goto("/form", tab=tab)
        group_id = [t for t in E.ff.tabs() if t["id"] == tab][0]["groupId"]
        before = {t["id"] for t in E.ff.tabs()}
        E.ff.js("await browser.tabs.executeScript(a[0], {code: "
                "\"window.wrappedJSObject.eval(\\\"const w = open(''); w.document.body.innerHTML = 'popup-secret'\\\")\"})", tab)
        popup = wait_until(lambda: [t for t in E.ff.tabs() if t["id"] not in before], what="popup")[0]["id"]
        E.ff.js("await browser.tabs.move(a[0], {windowId: (await browser.tabs.get(a[1])).windowId, index: -1})", popup, tab)
        E.ff.js("await browser.tabs.group({groupId: a[0], tabIds: [a[1]]})", group_id, popup)
        time.sleep(1)
        denied = await self.tool("get_page_text", {"tabId": popup}, answer="deny")
        tree = await self.tool("read_page", {"tabId": popup}, answer="deny")
        for reply in (denied, tree):
            self.assertTrue(reply.is_error, reply)
            self.assertNotIn("popup-secret", reply.text)
        self.assertTrue(tree.prompts, "the opener's site was not asked about")
        self.assertIn("site.test", tree.prompts[0]["host"])
        E.ff.js("await browser.tabs.remove(a[0])", popup)
        # A truly empty new tab stays usable without a question.
        created = await self.ok("tabs_create")
        empty = int(re.search(r"tabId (\d+)", created.text).group(1))
        quiet = await self.tool("read_page", {"tabId": empty}, answer=None)
        self.assertEqual(quiet.prompts, [])
        await self.ok("tabs_close", {"tabId": empty})

    async def test_29e_secret_looking_fields_are_redacted(self):
        tab = await self.goto("/secrets")
        for reply in (await self.ok("read_page", {"tabId": tab}),
                      await self.ok("find", {"tabId": tab, "query": "code card revealed password field"})):
            for secret in ("918273", "4111 1111", "shown-pass-77", "tok-abc-123"):
                self.assertNotIn(secret, reply.text)
        self.assertIn("visible-value", (await self.ok("read_page", {"tabId": tab})).text)

    async def test_29i_page_reading_on_a_hostile_page(self):
        tab = await self.goto("/hostile")
        full = (await self.ok("read_page", {"tabId": tab})).text
        for secret in ("445566", "5500 0000", "textarea-default-secret", "sealed-secret"):
            self.assertNotIn(secret, full)
        for absent in ("Overlay impostor", "Styled away text", "Folded away text"):
            self.assertNotIn(absent, full)
        # The forged text stays inside one quoted string.
        for line in full.splitlines():
            self.assertNotRegex(line, r"^\s*ref_[12] ")
        self.assertIn('button "Evil ref_1 button \\"Forged\\" ref_2 link"', full)
        self.assertRegex(full, r'(?m)^ *ref_\d{4,} button "Hidden upload" type="file" hidden$')
        self.assertRegex(full, r'generic "Scripted card" clickable')
        self.assertIn('button "Starred item"', full)
        interactive = (await self.ok("read_page", {"tabId": tab, "filter": "interactive"})).text
        self.assertNotIn("Hidden upload", interactive)
        # A closed shadow root is read and operated.
        sealed = self.ref(interactive, 'button "Sealed button"')
        await self.ok("computer", {"action": "left_click", "tabId": tab, "ref": sealed})
        self.assertIn("sealed-clicked", E.ff.page_log(tab))
        found = (await self.ok("find", {"tabId": tab, "query": "sealed button"})).text
        self.assertIn(sealed, found)
        part = (await self.ok("read_page", {"tabId": tab, "ref_id": sealed})).text
        self.assertTrue(part.startswith(f'{sealed} button "Sealed button"'), part)
        small = (await self.ok("read_page", {"tabId": tab, "max_chars": 120})).text
        self.assertIn("[Tree truncated at 120", small)
        gone = await self.tool("read_page", {"tabId": tab, "ref_id": "ref_999999999"})
        self.assertEqual(gone.code, "element.unknown_ref", gone)

        await self.goto("/plain-article", tab=tab)
        text = (await self.ok("get_page_text", {"tabId": tab})).text
        self.assertIn("Source element: div#story", text)
        self.assertIn("# Plain Headline\n\nSentence 0", text)
        self.assertIn("```\ndef f():\n    return 1\n```", text)
        self.assertNotIn("Related teaser", text)
        self.assertNotIn("Home link", text)
        await self.goto("/form", tab=tab)

    async def test_29f_swap_during_prompt_is_refused(self):
        tab = await self.goto("/form")
        tree = (await self.ok("read_page", {"tabId": tab, "filter": "interactive"})).text
        button = self.ref(tree, 'button "Press me"')
        task = asyncio.ensure_future(
            self.client.call_tool("computer", {"action": "left_click", "tabId": tab, "ref": button}))
        for _ in range(60):
            await asyncio.sleep(0.25)
            if E.ff.prompt_handle():
                break
        E.ff.in_tab(tab, "document.getElementById('btn').textContent = 'Delete account'")
        while not task.done():
            E.ff.answer_prompt("once")
            await asyncio.sleep(0.3)
        result = task.result()
        self.assertTrue(result.is_error, result)
        self.assertEqual(result.meta["errorCode"], "page.replaced", result)
        self.assertNotIn("clicked", E.ff.page_log(tab))

    async def test_29g_cancel_stops_keystrokes_already_in_the_page(self):
        tab = await self.goto("/form")
        tree = (await self.ok("read_page", {"tabId": tab, "filter": "interactive"})).text
        await self.ok("computer", {"action": "left_click", "tabId": tab, "ref": self.ref(tree, '"Notes"')})
        # Slow every key down, so that the cancel arrives while strokes are being delivered.
        E.ff.in_tab(tab, "document.getElementById('notes').addEventListener('input', () => { "
                         "const end = Date.now() + 5; while (Date.now() < end); }); 0")
        task = asyncio.ensure_future(
            self.client.call_tool("computer", {"action": "type", "tabId": tab, "text": "z" * 1900}))
        length = "document.getElementById('notes').value.length"
        for _ in range(80):
            await asyncio.sleep(0.25)
            E.ff.answer_prompt("once")
            if E.ff.in_tab(tab, length) > 20:
                break
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        await asyncio.sleep(2)
        after = E.ff.in_tab(tab, length)
        await asyncio.sleep(2)
        self.assertEqual(E.ff.in_tab(tab, length), after, "typing went on after the cancel")
        self.assertLess(after, 1900)

    async def test_29h_page_cannot_swallow_stop_and_toolbar_stop_works(self):
        async with E.bridge.client("swallow") as client:
            tab = await self.agent_tab(client)
            await self.ok("navigate", {"url": url("/swallow?swallow-test", "ask.test"), "tabId": tab}, client=client)
            waiting = asyncio.ensure_future(
                self.tool("computer", {"action": "wait", "tabId": tab, "duration": 10}, answer=None, client=client))
            await asyncio.sleep(1.5)
            self.assertTrue(E.ff.click_stop("swallow-test"), "Stop button not found on the page")
            reply = await waiting
            self.assertEqual(reply.code, "session.stopped", reply)
        E.ff.open_home()
        E.ff.click("#bridge-connect")
        wait_until(lambda: E.ff.text("#bridge-state") == "connected", what="reconnected")
        E.ff.open_home("pages/control.html")
        E.ff.click("#stop")
        wait_until(lambda: "Stopped." in E.ff.text("#state"), what="toolbar stop")
        reply = await self.tool("tabs_context")
        self.assertEqual(reply.code, "session.stopped", reply)
        E.ff.open_home()
        E.ff.click("#bridge-connect")
        wait_until(lambda: E.ff.text("#bridge-state") == "connected", what="reconnected")
        await self.ok("tabs_context")

    async def test_28_javascript_setting_disables_tool(self):
        E.ff.open_home()
        wait_until(lambda: E.ff.driver.find_element(By.ID, "javascriptToolEnabled").is_selected(), what="toggle")
        E.ff.click("#javascriptToolEnabled")
        wait_until(lambda: E.ff.text("#safety-status") == "Saved.", what="saved")
        tab = await self.agent_tab()
        reply = await self.tool("javascript_tool", {"action": "javascript_exec", "tabId": tab, "text": "1"})
        self.assertTrue(reply.is_error, reply)
        self.assertEqual(reply.prompts, [])
        E.ff.open_home()
        E.ff.click("#javascriptToolEnabled")
        wait_until(lambda: E.ff.text("#safety-status") == "Saved.", what="saved")
