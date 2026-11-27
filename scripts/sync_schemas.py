#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Embed the bridge-surface tool definitions into bridge/firefox_bridge.py.

    python3 scripts/sync_schemas.py          # rewrite the generated block
    python3 scripts/sync_schemas.py --check  # exit 1 if it is out of date
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCHEMAS = ROOT / "extension" / "tools" / "schemas.json"
BRIDGE = ROOT / "bridge" / "firefox_bridge.py"
BEGIN = "# BEGIN GENERATED TOOL SCHEMAS (scripts/sync_schemas.py; do not edit by hand)\n"
END = "# END GENERATED TOOL SCHEMAS\n"
LIMIT = 64 - len("firefox_bridge-")  # name length some model APIs accept after LiteLLM's prefix


def bridge_tools(source: str) -> list[dict]:
    tools = []
    for tool in json.loads(source)["tools"]:
        if "bridge" not in tool["surfaces"]:
            continue
        if len(tool["name"]) > LIMIT:
            raise SystemExit(f"tool name too long for the gateway prefix: {tool['name']}")
        tools.append({key: tool[key] for key in ("name", "description", "inputSchema")})
    return tools


def render(bridge_source: str, tools: list[dict]) -> str:
    # One tool per line keeps diffs readable without bloating the single-file server.
    lines = ",\n".join(json.dumps(tool, separators=(",", ":")) for tool in tools)
    if "'''" in lines:
        raise SystemExit("schemas contain ''' and cannot be embedded")
    block = f"TOOL_SCHEMAS_JSON = r'''[\n{lines}\n]'''\n"
    head, found_begin, rest = bridge_source.partition(BEGIN)
    _, found_end, tail = rest.partition(END)
    if not (found_begin and found_end):
        raise SystemExit(f"markers not found in {BRIDGE}")
    return head + BEGIN + block + END + tail


def main() -> int:
    current = BRIDGE.read_text(encoding="utf-8")
    updated = render(current, bridge_tools(SCHEMAS.read_text(encoding="utf-8")))
    if updated == current:
        print("embedded tool schemas are up to date")
        return 0
    if "--check" in sys.argv[1:]:
        print("embedded tool schemas are out of date: run python3 scripts/sync_schemas.py", file=sys.stderr)
        return 1
    BRIDGE.write_text(updated, encoding="utf-8")
    print(f"updated {BRIDGE.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
