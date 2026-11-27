// SPDX-License-Identifier: AGPL-3.0-or-later
// Tools imported from the LiteLLM MCP gateway REST routes. The agent runs them
// itself, because automatic gateway execution loses image results.

const MAX_NAME = 64;

function shortHash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

export function gatewayToolName(server, tool, taken = new Set()) {
  const clean = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, "_");
  const full = `${clean(server)}-${clean(tool)}`;
  if (full.length <= MAX_NAME && !taken.has(full)) return full;
  for (let n = 0; ; n++) {
    const suffix = `_${shortHash(`${server}\u0000${tool}\u0000${n}`)}`;
    const name = full.slice(0, MAX_NAME - suffix.length) + suffix;
    if (!taken.has(name)) return name;
  }
}

function serverKeys(tool) {
  const info = tool?.mcp_info || {};
  return [info.server_name, info.server_id, info.alias].filter(Boolean).map((s) => String(s).toLowerCase());
}

export function buildGatewayTools(listing, { include = [], exclude = [], reserved = [] } = {}) {
  const lower = (list) => new Set((list || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean));
  const wanted = lower(include);
  const unwanted = lower(exclude);
  const taken = new Set(reserved);
  const defs = [];
  const map = new Map();
  for (const tool of listing?.tools || []) {
    const keys = serverKeys(tool);
    if (!tool?.name || !keys.length) continue;
    if (keys.some((k) => unwanted.has(k))) continue;
    if (wanted.size && !keys.some((k) => wanted.has(k))) continue;
    const info = tool.mcp_info;
    const server = info.alias || info.server_name || info.server_id;
    const name = gatewayToolName(server, tool.name, taken);
    taken.add(name);
    const parameters = tool.inputSchema && typeof tool.inputSchema === "object"
      ? tool.inputSchema : { type: "object", properties: {} };
    defs.push({
      type: "function",
      function: {
        name,
        description: `[External tool from "${server}"] ${String(tool.description || "")}`.slice(0, 2000),
        parameters: parameters.type ? parameters : { ...parameters, type: "object" },
      },
    });
    map.set(name, { serverId: info.server_id || info.server_name, rawName: tool.name, server });
  }
  return { defs, map };
}

export function gatewayResultToBlocks(result) {
  const blocks = [];
  for (const item of result?.content || []) {
    if (item?.type === "text") blocks.push({ type: "text", text: String(item.text ?? "") });
    else if (item?.type === "image" && item.data && /^image\/(png|jpeg|gif|webp)$/.test(item.mimeType)) {
      blocks.push({ type: "image", data: item.data, mimeType: item.mimeType });
    } else if (item?.type === "resource" && typeof item.resource?.text === "string") {
      blocks.push({ type: "text", text: item.resource.text });
    } else blocks.push({ type: "text", text: `[Unsupported ${item?.type || "unknown"} content omitted]` });
  }
  if (!blocks.length && result?.structuredContent) {
    blocks.push({ type: "text", text: JSON.stringify(result.structuredContent) });
  }
  const MAX_TEXT = 100000;
  for (const b of blocks) {
    if (b.type === "text" && b.text.length > MAX_TEXT) b.text = `${b.text.slice(0, MAX_TEXT)}\n[output truncated]`;
  }
  return { content: blocks, isError: Boolean(result?.isError) };
}

/**
 * Site permissions and the blocklist cannot cover external tools, so outside
 * unsupervised mode every call needs the user's approval. "Always" means this tool
 * for this chat only. With nobody to ask (ask = null) the call is refused.
 */
export function createGatewayApproval() {
  const allowed = new Set();
  return async function approve(entry, args, { mode, ask }) {
    if (mode === "no_prompts") return true;
    if (mode !== "confirm_each" && mode !== "plan_first") return false;
    if (!ask) return false;
    const key = JSON.stringify([entry.serverId, entry.rawName]);
    if (allowed.has(key)) return true;
    const full = JSON.stringify(args ?? {}, null, 2);
    const limit = 20000;
    const shown = full.length > limit
      ? `${full.slice(0, limit)}\n[${full.length - limit} more characters are not shown]` : full;
    const answer = await ask({
      type: "agent.external_tool", url: "", host: String(entry.server), allowAlways: true,
      actionData: { text: `Tool: ${entry.rawName}\nArguments:\n${shown}` },
    });
    if (answer?.allowed !== true) return false;
    if (answer.duration === "always") allowed.add(key);
    return true;
  };
}

export async function loadGatewayTools(client, options) {
  const listing = await client.json("/mcp-rest/tools/list", { signal: options?.signal });
  const built = buildGatewayTools(listing, options);
  const warning = listing?.error ? `Some MCP servers could not be listed: ${listing.message || listing.error}` : null;
  return { ...built, warning };
}

export async function callGatewayTool(client, entry, args, signal) {
  try {
    const result = await client.json("/mcp-rest/tools/call", {
      method: "POST",
      body: { server_id: entry.serverId, name: entry.rawName, arguments: args || {} },
      signal,
    });
    return gatewayResultToBlocks(result);
  } catch (e) {
    if (signal?.aborted) throw e;
    return { content: [{ type: "text", text: e.message }], isError: true, errorCode: "gateway.failed" };
  }
}
