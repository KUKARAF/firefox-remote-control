// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";

import { SseParser, CompletionAccumulator, createClient, errorFromResponse, LlmError } from "../../extension/agent/litellm.js";
import {
  pruneImages, buildMessages, blocksToContent, imagePart, textPart, stripReminderTags,
  REMOVED_IMAGE_NOTE, NO_VISION_NOTE,
} from "../../extension/agent/history.js";
import { compactHistory, thresholds, ContextMeter } from "../../extension/agent/compaction.js";
import { buildGatewayTools, gatewayToolName, createGatewayApproval } from "../../extension/agent/gateway.js";
import { createDomainGuard, navigationTargets } from "../../extension/agent/domain-guard.js";
import { runAgentLoop, StopRun, CANCELLED_TEXT } from "../../extension/agent/loop.js";
import { resolveCommand, commandMode, taskMode } from "../../extension/agent/commands.js";
import { expandWith, findShortcut } from "../../extension/automations/shortcuts.js";
import { renderMarkdown, safeUrl } from "../../extension/sidebar/markdown.js";
import { planImage } from "../../extension/sidebar/attachments.js";

// ---------------------------------------------------------------- SSE and streaming

test("SSE parser handles split chunks, CRLF, comments and multi-line data", () => {
  const input = ": hi\r\ndata: {\"a\":1}\r\n\r\nevent: x\ndata: one\ndata: two\n\ndata:[DONE]\r\r";
  for (const size of [1, 2, 3, 7, input.length]) {
    const seen = [];
    const parser = new SseParser((d) => seen.push(d));
    for (let i = 0; i < input.length; i += size) parser.push(input.slice(i, i + size));
    parser.end();
    assert.deepEqual(seen, ['{"a":1}', "one\ntwo", "[DONE]"], `chunk size ${size}`);
  }
});

const delta = (d, extra = {}) => ({ choices: [{ delta: d, ...extra }] });

test("accumulator assembles interleaved tool-call deltas by index", () => {
  const acc = new CompletionAccumulator();
  acc.add(delta({ content: "Hi " }));
  acc.add(delta({ tool_calls: [{ index: 0, id: "a", function: { name: "find", arguments: '{"que' } }] }));
  acc.add(delta({ tool_calls: [{ index: 1, id: "b", function: { name: "navigate", arguments: "" } }] }));
  acc.add(delta({ tool_calls: [{ index: 0, function: { arguments: 'ry":"x"}' } }, { index: 1, function: { arguments: "{}" } }] }));
  acc.add(delta({}, { finish_reason: "tool_calls" }));
  acc.add({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } });
  const r = acc.result();
  assert.equal(r.text, "Hi ");
  assert.deepEqual(r.toolCalls.map((c) => [c.id, c.name, c.arguments]), [["a", "find", '{"query":"x"}'], ["b", "navigate", "{}"]]);
  assert.equal(r.finishReason, "tool_calls");
  assert.equal(r.usage.prompt_tokens, 5);
});

test("accumulator copes with missing index and id, and a reused index", () => {
  const acc = new CompletionAccumulator();
  acc.add(delta({ tool_calls: [{ function: { name: "a", arguments: "{" } }] }));
  acc.add(delta({ tool_calls: [{ function: { arguments: "}" } }] }));
  acc.add(delta({ tool_calls: [{ index: 3, id: "x", function: { name: "b", arguments: "{}" } }] }));
  acc.add(delta({ tool_calls: [{ index: 3, id: "y", function: { name: "c", arguments: "{}" } }] }));
  const { toolCalls } = acc.result();
  assert.deepEqual(toolCalls.map((c) => c.name), ["a", "b", "c"]);
  assert.equal(toolCalls[0].arguments, "{}");
  assert.ok(toolCalls[0].id);
});

function sseResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  }), { status, headers: { "content-type": "text/event-stream" } });
}
const frame = (o) => `data: ${JSON.stringify(o)}\n\n`;

test("client retries server errors and truncated streams, then succeeds", async () => {
  const replies = [
    new Response("overloaded", { status: 529 }),
    sseResponse([frame(delta({ content: "par" }))]),
    sseResponse([frame(delta({ content: "done é" }, { finish_reason: "stop" })), "data: [DONE]\n\n"]),
  ];
  let sent;
  const client = createClient({
    baseUrl: "https://x.test/v1/", apiKey: "k", delay: () => 1,
    fetchImpl: async (url, init) => { sent = { url, init }; return replies.shift(); },
  });
  let retries = 0;
  const result = await client.stream({ model: "m", messages: [], onRetry: () => retries++ });
  assert.equal(result.text, "done é");
  assert.equal(retries, 2);
  assert.equal(sent.url, "https://x.test/v1/chat/completions");
  assert.equal(sent.init.redirect, "error");
});

test("client does not retry auth errors; long rate limits are final", async () => {
  let calls = 0;
  const client = createClient({
    baseUrl: "https://x.test", delay: () => 1,
    fetchImpl: async () => { calls++; return new Response('{"error":{"message":"nope"}}', { status: 401 }); },
  });
  await assert.rejects(client.stream({ model: "m", messages: [] }), /rejected the API key.*nope/);
  assert.equal(calls, 1);
  assert.equal(errorFromResponse(429, "{}", "3600").retryable, false);
  assert.equal(errorFromResponse(429, "{}", "5").retryable, true);
  assert.equal(errorFromResponse(400, "prompt is too long", null).kind, "overflow");
});

test("client abort and idle timeout", async () => {
  const hanging = async () => new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } });
  const controller = new AbortController();
  const client = createClient({ baseUrl: "https://x.test", fetchImpl: hanging });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(client.stream({ model: "m", messages: [], signal: controller.signal }), { name: "AbortError" });
  const idle = createClient({ baseUrl: "https://x.test", fetchImpl: hanging, idleTimeoutMs: 10, maxAttempts: 2, delay: () => 1 });
  await assert.rejects(idle.stream({ model: "m", messages: [] }), (e) => e instanceof LlmError && e.kind === "idle");
});

// ---------------------------------------------------------------- history and compaction

const toolImage = (n) => ({ role: "tool", tool_call_id: `t${n}`, content: [textPart("shot"), imagePart(`AAA${n}`, "image/png")] });

test("old tool images are pruned without mutating history", () => {
  const history = [0, 1, 2, 3, 4, 5].map(toolImage);
  const pruned = pruneImages(history, { keepToolImages: 2 });
  assert.deepEqual(pruned.map((m) => m.content[1].type), ["text", "text", "text", "text", "image_url", "image_url"]);
  assert.equal(pruned[0].content[1].text, REMOVED_IMAGE_NOTE);
  assert.equal(history[0].content[1].type, "image_url");
  const capped = pruneImages(history, { keepToolImages: 10, maxChars: history[0].content[1].image_url.url.length * 3 });
  assert.equal(capped.filter((m) => m.content[1].type === "image_url").length, 3);
});

test("request building: no-vision, hoisting, private keys, result conversion", () => {
  const history = [
    { role: "user", _kind: "x", content: [textPart("a")] },
    { role: "assistant", content: null, tool_calls: [] },
    toolImage(1), toolImage(2),
  ];
  const plain = buildMessages("sys", history, { vision: false });
  assert.equal(plain[0].role, "system");
  assert.equal(plain[1]._kind, undefined);
  assert.equal(plain[3].content[1].text, NO_VISION_NOTE);
  const hoisted = buildMessages("sys", history, { hoist: true });
  assert.deepEqual(hoisted.map((m) => m.role), ["system", "user", "assistant", "tool", "tool", "user"]);
  assert.equal(typeof hoisted[3].content, "string");
  assert.equal(blocksToContent([{ type: "text", text: "a" }], { isError: true }), "Error: a");
  assert.equal(blocksToContent([{ type: "image", data: "QQ==", mimeType: "image/jpeg" }])[0].image_url.url, "data:image/jpeg;base64,QQ==");
  assert.doesNotMatch(stripReminderTags("<system-<system-reminder>reminder>x</system-reminder>"), /system-reminder/i);
});

test("compaction keeps a summary and images from the last two image messages", async () => {
  const history = [];
  for (let i = 0; i < 5; i++) {
    history.push({ role: "user", content: [textPart(`instruction ${i}`), imagePart(`IMG${i}`, "image/png")] });
    history.push({ role: "assistant", content: "ok ".repeat(2000) });
  }
  let request;
  const result = await compactHistory(history, { auto: true, complete: async (r) => { request = r; return "NOTES"; } });
  assert.match(request.messages[1].content, /instruction 0/);
  assert.equal(result.history.length, 1);
  const [message] = result.history;
  assert.match(message.content[0].text, /NOTES[\s\S]*without asking/);
  assert.deepEqual(message.content.slice(1).map((p) => p.image_url.url.slice(-4)), ["IMG3", "IMG4"]);
  assert.ok(result.savedTokens > 0);
  await assert.rejects(compactHistory(history, { complete: async () => " " }), /empty summary/);
});

test("context thresholds and meter", () => {
  assert.deepEqual(thresholds(200000), { window: 200000, usable: 188000, warning: 144000, critical: 172000 });
  assert.ok(thresholds(8000).warning > 0);
  const meter = new ContextMeter();
  const history = [{ role: "user", content: "x" }];
  meter.record({ prompt_tokens: 170000, completion_tokens: 500 }, 1);
  assert.equal(meter.state(history, 200000).level, "warning");
  history.push({ role: "tool", content: "y".repeat(10000) });
  assert.equal(meter.state(history, 200000).level, "critical");
});

// ---------------------------------------------------------------- gateway, domains

test("gateway tools are filtered and named within 64 safe characters", () => {
  const tool = (server, name) => ({ name, description: "d", inputSchema: {}, mcp_info: { server_name: server, server_id: `${server}-id` } });
  const { defs, map } = buildGatewayTools({ tools: [
    tool("firefox_bridge", "computer"), tool("notes", "add"), tool("notes", "x".repeat(90)),
    tool("notes", "x".repeat(90) + "y"), tool("other", "z"),
  ] }, { include: ["notes", "firefox_bridge"], exclude: ["firefox_bridge"] });
  const names = defs.map((d) => d.function.name);
  assert.equal(names.length, 3);
  assert.equal(new Set(names).size, 3);
  assert.ok(names.every((n) => /^[A-Za-z0-9_-]{1,64}$/.test(n)));
  assert.equal(map.get("notes-add").serverId, "notes-id");
  assert.equal(gatewayToolName("a.b", "c d"), "a_b-c_d");
});

test("every gateway call needs approval outside skip mode, and never runs unattended without opt-in", async () => {
  const approve = createGatewayApproval();
  const mail = { serverId: "s1", rawName: "send", server: "mail" };
  const asked = [];
  let reply = { allowed: true, duration: "once" };
  const ask = async (request) => { asked.push(request); return reply; };
  for (const mode of ["confirm_each", "plan_first"]) assert.equal(await approve(mail, { to: "a@b" }, { mode, ask }), true);
  assert.equal(asked.length, 2);
  assert.equal(asked[0].type, "agent.external_tool");
  assert.equal(asked[0].host, "mail");
  assert.match(asked[0].actionData.text, /send[\s\S]*a@b/);

  // Unattended: nobody to ask.
  assert.equal(await approve(mail, {}, { mode: "confirm_each", ask: null }), false);
  assert.equal(await approve(mail, {}, { mode: "plan_first", ask: null }), false);
  assert.equal(await approve(mail, {}, { mode: undefined, ask }), false);
  assert.equal(await approve(mail, {}, { mode: "no_prompts", ask: null }), true); // explicit opt-in

  reply = { allowed: false, duration: "always" };
  assert.equal(await approve(mail, {}, { mode: "confirm_each", ask }), false);
  reply = { allowed: true, duration: "always" };
  assert.equal(await approve(mail, {}, { mode: "confirm_each", ask }), true);
  const count = asked.length;
  assert.equal(await approve(mail, {}, { mode: "confirm_each", ask }), true);
  assert.equal(asked.length, count);
  // Per tool, and the grant does not help an unattended call.
  await approve({ ...mail, rawName: "delete" }, {}, { mode: "confirm_each", ask });
  assert.equal(asked.length, count + 1);
  assert.equal(await approve(mail, {}, { mode: "confirm_each", ask: null }), false);
  assert.equal(await createGatewayApproval()(mail, {}, { mode: "confirm_each", ask: null }), false);
});

const saved = [
  { id: "prompt_1", command: "daily", prompt: "Do the daily report", skipPermissions: true },
  { id: "prompt_2", command: "safe", prompt: "Read only", skipPermissions: false },
];
const deps = {
  getShortcut: async (key) => findShortcut(saved, key),
  expandCommand: async (text) => expandWith(saved, text),
};

test("a shortcut's skipPermissions only applies when its prompt was expanded", async () => {
  for (const input of ["/daily", "  /daily with extra", "/DAILY\nmore"]) {
    const r = await resolveCommand(input, deps);
    assert.match(r.text, /^Do the daily report/, input);
    assert.equal(commandMode(r.shortcut), "no_prompts", input);
  }
  for (const input of ["/daily/x", "/daily.txt please", "/daily,", "see /daily", "/prompt_1", "/prompt_1 go", "/unknown", "daily"]) {
    const r = await resolveCommand(input, deps);
    assert.equal(r.shortcut, null, input);
    assert.equal(commandMode(r.shortcut), undefined, input);
    assert.equal(r.text, input.trim(), input);
  }
  // A lookup that finds a record while expansion does nothing grants nothing.
  const stale = await resolveCommand("/daily", { ...deps, expandCommand: async (t) => t });
  assert.equal(stale.shortcut, null);
  const failing = await resolveCommand("/daily", { ...deps, expandCommand: async () => { throw new Error("x"); } });
  assert.equal(failing.shortcut, null);
});

test("skipPermissions:false stays in ask mode", async () => {
  assert.equal(commandMode((await resolveCommand("/safe", deps)).shortcut), undefined);
  for (const value of [false, undefined, null, "true", 1]) assert.equal(taskMode(value), "confirm_each");
  assert.equal(taskMode(true), "no_prompts");
});

test("domain guard prompts on unexpected cross-site moves only", async () => {
  let url = "about:newtab";
  const asked = [];
  const guard = createDomainGuard({ getUrl: async () => url, approve: async (t) => { asked.push([t.fromHost, t.toHost]); } });
  await guard.check(1);
  url = "https://www.a.test/x"; await guard.check(1);
  url = "https://a.test/y"; await guard.check(1);
  assert.equal(asked.length, 0);
  url = "https://b.test/"; await guard.check(1, navigationTargets("navigate", { url: "b.test" }));
  assert.equal(asked.length, 0);
  url = "https://evil.test/"; await guard.check(1, navigationTargets("navigate", { url: "back" }));
  assert.deepEqual(asked, [["b.test", "evil.test"]]);
});

// ---------------------------------------------------------------- agent loop

const call = (id, name, args = {}) => ({ id, name, arguments: typeof args === "string" ? args : JSON.stringify(args) });
const scripted = (turns) => async ({ onText }) => {
  const turn = turns.shift();
  if (turn.text) onText(turn.text);
  return { text: "", toolCalls: [], finishReason: "stop", ...turn };
};

test("loop runs tools in order and appends the reminder to the last result", async () => {
  const history = [{ role: "user", content: "go" }];
  const ran = [];
  const result = await runAgentLoop({
    history,
    callModel: scripted([{ toolCalls: [call("1", "a", { x: 1 }), call("2", "b", "{bad")] }, { text: "done" }]),
    executeTool: async (name, args) => { ran.push([name, args]); return { content: [{ type: "text", text: "r" }], isError: false }; },
    toolResultSuffix: async () => "TABS",
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(ran, [["a", { x: 1 }]]);
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant", "tool", "tool", "assistant"]);
  assert.equal(history[1].tool_calls[1].function.arguments, "{}");
  assert.match(history[3].content, /not a valid JSON[\s\S]*TABS/);
});

test("loop: cancel during a tool answers every outstanding call", async () => {
  const controller = new AbortController();
  const history = [{ role: "user", content: "go" }];
  const result = await runAgentLoop({
    history, signal: controller.signal,
    callModel: scripted([{ toolCalls: [call("1", "slow"), call("2", "never")] }]),
    executeTool: () => { setTimeout(() => controller.abort(), 5); return new Promise(() => {}); },
  });
  assert.equal(result.status, "cancelled");
  const results = history.filter((m) => m.role === "tool");
  assert.deepEqual(results.map((m) => m.tool_call_id), ["1", "2"]);
  assert.ok(results.every((m) => m.content.includes(CANCELLED_TEXT)));
});

test("loop: cancel during streaming keeps partial text only", async () => {
  const controller = new AbortController();
  const history = [{ role: "user", content: "go" }];
  const result = await runAgentLoop({
    history, signal: controller.signal,
    callModel: async ({ onText }) => { onText("half"); controller.abort(); throw new DOMException("Aborted", "AbortError"); },
    executeTool: async () => assert.fail(),
  });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(history.at(-1), { role: "assistant", content: "half" });
});

test("loop: StopRun withholds output and ends; guard refuses; step cap", async () => {
  const history = [{ role: "user", content: "go" }];
  const stopped = await runAgentLoop({
    history,
    callModel: scripted([{ toolCalls: [call("1", "a"), call("2", "b")] }]),
    executeTool: async () => ({ content: [{ type: "text", text: "SECRET" }], isError: false }),
    afterTool: async () => { throw new StopRun("moved sites"); },
  });
  assert.deepEqual(stopped, { status: "failed", error: "moved sites" });
  assert.equal(history.filter((m) => m.role === "tool").length, 2);
  assert.ok(!JSON.stringify(history).includes("SECRET"));

  let executed = 0;
  const capped = await runAgentLoop({
    history: [], maxSteps: 3,
    callModel: async () => ({ text: "", toolCalls: [call("1", "a")] }),
    guardTool: () => "plan first",
    executeTool: async () => { executed++; },
  });
  assert.match(capped.error, /3 steps/);
  assert.equal(executed, 0);
});

// ---------------------------------------------------------------- markdown

class FakeNode {
  constructor(tag, text) { this.tag = tag; this.text = text; this.children = []; this.attrs = {}; }
  appendChild(node) {
    if (node.tag === "#fragment") this.children.push(...node.children);
    else this.children.push(node);
    return node;
  }
  setAttribute(k, v) { this.attrs[k] = v; }
  set textContent(v) { this.children = v ? [new FakeNode("#text", v)] : []; }
  get textContent() { return this.tag === "#text" ? this.text : this.children.map((c) => c.textContent).join(""); }
  set innerHTML(_v) { throw new Error("innerHTML must not be used"); }
  *walk() { yield this; for (const c of this.children) yield* c.walk(); }
}
const fakeDoc = {
  createElement: (t) => new FakeNode(t),
  createTextNode: (t) => new FakeNode("#text", t),
  createDocumentFragment: () => new FakeNode("#fragment"),
};
const render = (source) => {
  const root = new FakeNode("div");
  renderMarkdown(source, root, fakeDoc);
  return [...root.walk()];
};

test("markdown builds the expected structure", () => {
  const nodes = render("# T\n\nsome **bold** and `a<b`\n\n- one\n  - two\n- three\n\n```js\nx **y**\n```\n\n|a|b|\n|-|-|\n|1|2|\n\n> q");
  const tags = nodes.map((n) => n.tag);
  for (const t of ["h1", "p", "strong", "code", "ul", "li", "pre", "table", "th", "td", "blockquote"]) assert.ok(tags.includes(t), t);
  assert.equal(tags.filter((t) => t === "ul").length, 2);
  assert.equal(nodes.find((n) => n.tag === "pre").textContent, "x **y**");
});

test("markdown is safe against hostile input", () => {
  const nodes = render([
    '<img src=x onerror="alert(1)"> <script>bad()</script>',
    "[js](javascript:alert(1)) [data](data:text/html,x) [rel](/x) [ext](moz-extension://abc/p)",
    "![pixel](https://evil.test/?d=secret)",
    '[ok](https://a.test/"onmouseover="x)',
  ].join("\n\n"));
  const allowed = new Set(["div", "#text", "p", "br", "a"]);
  assert.ok(nodes.every((n) => allowed.has(n.tag)), "no unexpected elements");
  for (const a of nodes.filter((n) => n.tag === "a")) {
    assert.match(a.attrs.href, /^https:\/\//);
    assert.equal(a.attrs.rel, "noopener noreferrer");
    assert.deepEqual(Object.keys(a.attrs).sort(), ["href", "rel", "target", "title"]);
  }
  assert.match(nodes[0].textContent, /<script>bad\(\)<\/script>/);
  assert.equal(safeUrl(" JaVaScRiPt:alert(1)"), null);
});

test("markdown stays fast on adversarial input", () => {
  const started = Date.now();
  for (const s of ["*".repeat(20000), "[".repeat(20000), "`a ".repeat(5000), ">".repeat(5000), "_a ".repeat(5000), "- ".repeat(3000), "|".repeat(5000) + "\n" + "-|".repeat(5000)]) render(s);
  assert.ok(Date.now() - started < 5000);
});

test("attachment limits", () => {
  assert.ok(planImage({ type: "image/svg+xml", size: 1 }).error);
  assert.ok(planImage({ type: "image/gif", size: 4_000_000 }).error);
  assert.deepEqual(planImage({ type: "image/png", size: 100, width: 100, height: 100 }), { recompress: false, scale: 1 });
  assert.equal(planImage({ type: "image/jpeg", size: 100, width: 5152, height: 10 }).scale, 0.5);
});
