// SPDX-License-Identifier: AGPL-3.0-or-later
// The tool-use loop. All effects are injected, so it runs under Node in tests.

import { blocksToContent, contentParts, textPart } from "./history.js";

export const CANCELLED_TEXT = "Cancelled by the user before this tool call finished.";
const SKIPPED_TEXT = "Not run: the agent run was stopped.";

/** Thrown by hooks to end the run with an explanation. */
export class StopRun extends Error {
  constructor(message) {
    super(message);
    this.name = "StopRun";
  }
}

function raceAbort(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function parseArguments(raw) {
  if (!raw || !raw.trim()) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function assistantMessage(text, toolCalls) {
  const message = { role: "assistant", content: text || null };
  if (toolCalls.length) {
    message.tool_calls = toolCalls.map((c) => {
      const call = {
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: parseArguments(c.arguments) ? c.arguments || "{}" : "{}" },
      };
      if (c.extra?.provider_specific_fields) call.provider_specific_fields = c.extra.provider_specific_fields;
      if (c.extra?.functionFields) call.function.provider_specific_fields = c.extra.functionFields;
      return call;
    });
  }
  return message;
}

function errorResult(text, errorCode) {
  return { content: [{ type: "text", text }], isError: true, errorCode };
}

/**
 * options:
 *   history          mutable message array, ending with the new user (or tool) message
 *   callModel({signal, onText, onRetry}) -> {text, toolCalls, usage, finishReason}
 *   executeTool(name, args, ctx) -> {content, isError, errorCode?}
 *   makeContext(toolUseId, signal) -> ctx
 *   beforeRequest()  may rewrite history in place (compaction)
 *   guardTool(call, args) -> refusal string or undefined
 *   beforeTool(call, args) / afterTool(call, args, result)  may throw StopRun
 *   toolResultSuffix() -> string appended to the last tool result of a turn
 *   events: onTurnStart, onText, onRetry, onTurnEnd, onToolStart, onToolEnd, onUsage
 */
export async function runAgentLoop(options) {
  const {
    history, callModel, executeTool, makeContext = async () => ({}), signal,
    maxSteps = 100, beforeRequest, guardTool, beforeTool, afterTool, toolResultSuffix, events = {},
  } = options;
  const cancelled = () => signal?.aborted;

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (cancelled()) return { status: "cancelled" };
      await beforeRequest?.();
      if (cancelled()) return { status: "cancelled" };

      let partial = "";
      events.onTurnStart?.();
      let turn;
      try {
        turn = await callModel({
          signal,
          onText: (piece) => { partial += piece; events.onText?.(piece, partial); },
          onRetry: (info) => { partial = ""; events.onRetry?.(info); },
        });
      } catch (e) {
        events.onTurnEnd?.({ text: partial, toolCalls: [] });
        // Keep what the user already saw; half-streamed tool calls are dropped.
        if (cancelled()) {
          if (partial) history.push(assistantMessage(partial, []));
          return { status: "cancelled" };
        }
        throw e;
      }
      events.onTurnEnd?.(turn);
      const calls = turn.toolCalls || [];
      if (turn.text || calls.length) history.push(assistantMessage(turn.text, calls));
      if (turn.usage) events.onUsage?.(turn.usage);

      if (!calls.length) {
        if (turn.finishReason === "content_filter") return { status: "failed", error: "The model declined to answer (content filter)." };
        if (!turn.text) return { status: "failed", error: "The model returned an empty response." };
        if (turn.finishReason === "length") return { status: "completed", note: "The reply was cut off at the output token limit." };
        return { status: "completed" };
      }

      let stop = null;
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        const args = parseArguments(call.arguments);
        let result;
        if (cancelled()) result = errorResult(CANCELLED_TEXT, "call.cancelled");
        else if (stop) result = errorResult(SKIPPED_TEXT, "call.cancelled");
        else {
          events.onToolStart?.(call, args || {});
          try {
            if (!args) {
              result = errorResult("The tool arguments were not a valid JSON object. Send the call again.", "args.invalid");
            } else {
              const refusal = guardTool?.(call, args);
              if (refusal) result = errorResult(refusal, "permission.refused");
              else {
                await beforeTool?.(call, args);
                const ctx = await makeContext(call.id, signal);
                if (cancelled()) throw new DOMException("Aborted", "AbortError");
                result = await raceAbort(executeTool(call.name, args, ctx), signal);
                // Output of a page the user has not approved is withheld if this throws.
                await afterTool?.(call, args, result);
              }
            }
          } catch (e) {
            if (cancelled()) result = errorResult(CANCELLED_TEXT, "call.cancelled");
            else if (e instanceof StopRun) {
              stop = e.message;
              result = errorResult(e.message, "run.stopped");
            } else result = errorResult(`The tool crashed: ${e.message}`, e.code || "tool.crashed");
          }
        }
        history.push({
          role: "tool",
          tool_call_id: call.id,
          content: blocksToContent(result.content, { isError: result.isError }),
        });
        events.onToolEnd?.(call, args || {}, result);
      }

      if (cancelled()) return { status: "cancelled" };
      if (stop) return { status: "failed", error: stop };

      const suffix = await toolResultSuffix?.();
      if (suffix) {
        const last = history[history.length - 1];
        const parts = [...contentParts(last.content), textPart(suffix)];
        last.content = parts.every((p) => p.type === "text") ? parts.map((p) => p.text).join("\n") : parts;
      }
    }
    return { status: "failed", error: `Stopped after ${maxSteps} steps. Send "continue" to carry on.` };
  } catch (e) {
    if (cancelled()) return { status: "cancelled" };
    return { status: "failed", error: e.message || String(e), errorKind: e.kind };
  }
}
