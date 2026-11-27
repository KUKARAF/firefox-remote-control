// SPDX-License-Identifier: AGPL-3.0-or-later
import { ToolError } from "../lib/errors.js";

function cleanList(value) {
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string")) return null;
  return value.map((s) => s.trim()).filter(Boolean);
}

export const handlers = {
  update_plan: async (args, ctx) => {
    const domains = cleanList(args.domains);
    const approach = cleanList(args.approach);
    const fields = {};
    if (!domains) fields.domains = "must be an array of host names";
    if (!approach?.length) fields.approach = "must be a non-empty array of steps";
    if (Object.keys(fields).length) {
      throw new ToolError(
        JSON.stringify({ error: { type: "args.invalid", message: "The plan is not valid.", fields } }),
        "args.invalid",
      );
    }
    const answer = await ctx.gate.requestPlan({ domains, approach });
    if (!answer?.approved) {
      throw new ToolError("The user did not approve this plan. Ask what they want changed before continuing.", "plan.declined");
    }
    const steps = approach.map((step, i) => `${i + 1}. ${step}`).join("\n");
    return { output: `The user approved the plan. Follow these steps:\n${steps}` };
  },
};
