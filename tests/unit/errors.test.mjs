// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

import { ERROR_CODES, ToolError } from "../../extension/lib/errors.js";

const root = new URL("../../", import.meta.url);
const sources = readdirSync(new URL("extension/", root), { recursive: true })
  .filter((name) => name.endsWith(".js") && name !== "lib/errors.js")
  .map((name) => `extension/${name}`)
  .concat("bridge/firefox_bridge.py");

test("error codes follow one scheme", () => {
  for (const code of Object.keys(ERROR_CODES)) assert.match(code, /^[a-z]+\.[a-z]+(_[a-z]+)*$/);
  assert.ok(Object.hasOwn(ERROR_CODES, new ToolError("x").code));
});

test("every error code used in the sources is listed", () => {
  const areas = [...new Set(Object.keys(ERROR_CODES).map((code) => code.split(".")[0]))];
  // Permission names share the "area.name" form, so they are known apart from codes.
  const other = new Set(["page.visit", "page.view", "page.pointer", "page.keys", "page.attach", "page.script",
    "site.visit", "site.cross", "gif.js"]);
  const literal = new RegExp(`["'\`]((?:${areas.join("|")})\\.[a-z_]+)["'\`]`, "g");
  const seen = new Set();
  for (const name of sources) {
    for (const [, code] of readFileSync(new URL(name, root), "utf8").matchAll(literal)) {
      if (other.has(code)) continue;
      assert.ok(Object.hasOwn(ERROR_CODES, code), `${name}: ${code}`);
      seen.add(code);
    }
  }
  // "tool.failed" is only ever the default of ToolError.
  assert.deepEqual(Object.keys(ERROR_CODES).filter((code) => !seen.has(code)), ["tool.failed"], "unused codes");
});

test("no error is raised with a code outside the scheme", () => {
  const raised = /(?:ToolError|PageError|errorResult|failure|errorFrame|BridgeError|error_result)\([^;]*?,\s*"([a-z_]+)"\s*[),]/g;
  for (const name of sources) {
    const found = [...readFileSync(new URL(name, root), "utf8").matchAll(raised)].map((m) => m[1]);
    assert.deepEqual(found, [], name);
  }
});
