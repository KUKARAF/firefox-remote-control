#!/usr/bin/env -S uv run --script
# SPDX-License-Identifier: AGPL-3.0-or-later
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "selenium==4.54.0",
#     "pillow>=11",
#     "mcp>=2.3,<3",
#     "uvicorn>=0.54,<1",
#     "websockets>=15,<19",
#     "starlette>=1.0,<2",
#     "anyio>=4.5,<5",
# ]
# ///
"""End-to-end tests: the unmodified extension in headless Firefox, the real bridge, a real MCP client.

    uv run tests/e2e/run_e2e.py [-v] [-f] [-k pattern]

Needs desktop Firefox (FIREFOX_BINARY, default /usr/lib64/firefox/firefox). Selenium
fetches geckodriver itself if it is missing. Temporary profiles only. Tests share one
browser and run in name order; test_00 does the setup the others rely on, so keep it
selected when using -k.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

from cases_bridge import BridgeToolTests, SafetyTests
from cases_ui import ConsoleTests, SidebarTests, UiTests
from env import setup_environment, teardown_environment


class Result(unittest.TextTestResult):
    """Prints each traceback as soon as it happens; a hung later test must not hide it."""

    def addError(self, test, err):
        super().addError(test, err)
        self.stream.writeln(self.errors[-1][1])

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.stream.writeln(self.failures[-1][1])


def main() -> int:
    verbosity = 2 if "-v" in sys.argv else 1
    patterns = [sys.argv[i + 1] for i, a in enumerate(sys.argv[:-1]) if a == "-k"]
    loader = unittest.TestLoader()
    if patterns:
        loader.testNamePatterns = [f"*{p}*" for p in patterns + ["test_00"]]
    suite = unittest.TestSuite(
        loader.loadTestsFromTestCase(case) for case in (BridgeToolTests, SafetyTests, SidebarTests, UiTests, ConsoleTests)
    )
    setup_environment(Path(__file__).resolve().parent)
    try:
        result = unittest.TextTestRunner(
            verbosity=verbosity, resultclass=Result, failfast="-f" in sys.argv
        ).run(suite)
    finally:
        teardown_environment()
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
