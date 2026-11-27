// SPDX-License-Identifier: AGPL-3.0-or-later
// form_input: set the value of a form control by reference.
import { ToolError } from "../lib/errors.js";
import {
  checkAborted, documentOf, hidden, parseRef, requireFrame, resolveTabId, sendPage,
} from "./read.js";

async function formInput(args, ctx) {
  if (!["string", "boolean", "number"].includes(typeof args.value)) {
    throw new ToolError("value must be a string, number or boolean.", "args.invalid");
  }
  const { frameId, local } = parseRef(args.ref);
  const tabId = await resolveTabId(args, ctx);

  // Bound before any question is asked, so the answer applies to this document only.
  const { docId } = await documentOf(tabId, frameId, ctx);
  const { key } = await sendPage(tabId, frameId, "probe", { ref: local, expectDoc: docId },
    { signal: ctx.signal });
  let sensitive = true;
  try {
    sensitive = (await sendPage(tabId, frameId, "peek", { ref: local, expectDoc: docId })).sensitive;
  } catch (error) {
    if (error.code === "call.cancelled") throw error;
  }
  // The value comes from the agent, so the user may always see it. The page's claim that
  // the field is sensitive only hides it until the user asks to see it.
  const actionData = { text: String(args.value), ...(sensitive && { masked: true }) };
  const grant = await ctx.gate.require("page.keys", { tabId, actionData });
  const frame = await requireFrame(ctx, tabId, frameId, "page.keys", { actionData });

  const result = await hidden(tabId, async () => {
    await grant.verify();
    checkAborted(ctx);
    return sendPage(tabId, frameId, "setValue", {
      ref: local, value: args.value, expectDoc: docId,
      expectKey: grant.prompted || frame?.prompted ? key : undefined,
    }, { signal: ctx.signal });
  });
  return { output: JSON.stringify({ ...result, ref: args.ref }), tabId };
}

export const handlers = { form_input: formInput };
