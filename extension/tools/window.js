// SPDX-License-Identifier: AGPL-3.0-or-later
import { ToolError } from "../lib/errors.js";

const MAX_WIDTH = 7680;
const MAX_HEIGHT = 4320;

export const handlers = {
  resize_window: async ({ width, height, tabId }, ctx) => {
    const w = Math.floor(width);
    const h = Math.floor(height);
    if (!(w >= 1 && h >= 1 && w <= MAX_WIDTH && h <= MAX_HEIGHT)) {
      throw new ToolError(`Width must be 1-${MAX_WIDTH} and height 1-${MAX_HEIGHT} pixels.`, "args.invalid");
    }
    await ctx.tabs.assertMember(ctx.sessionId, tabId);
    const { windowId } = await browser.tabs.get(tabId);
    const before = await browser.windows.get(windowId);
    // Maximised, minimised and fullscreen windows ignore sizes until restored.
    if (before.state !== "normal") await browser.windows.update(windowId, { state: "normal" });
    await browser.windows.update(windowId, { width: w, height: h });
    const after = await browser.windows.get(windowId);
    const differs = after.width !== w || after.height !== h;
    return {
      output: `Requested a window size of ${w}x${h} (outer size, not the page viewport). ` +
        `The window reports ${after.width}x${after.height}.` +
        (differs ? " The window manager may limit or delay resizing." : ""),
      tabId,
    };
  },
};
