// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal client for a LiteLLM proxy (OpenAI-compatible chat completions).
// No browser APIs are used here so the module can be unit tested in Node.

export class LlmError extends Error {
  constructor(message, { status = 0, retryable = false, retryAfter = null, kind = "api" } = {}) {
    super(message);
    this.name = "LlmError";
    this.status = status;
    this.retryable = retryable;
    this.retryAfter = retryAfter; // seconds
    this.kind = kind;
  }
}

export function normalizeBaseUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Incremental server-sent-events parser. push() accepts arbitrarily split text. */
export class SseParser {
  constructor(onData) {
    this.onData = onData;
    this.buffer = "";
    this.dataLines = [];
  }

  push(text) {
    this.buffer += text;
    let start = 0;
    const re = /\r\n|\r|\n/g;
    let match;
    while ((match = re.exec(this.buffer))) {
      // A trailing "\r" may be the first half of "\r\n": wait for more input.
      if (match[0] === "\r" && match.index === this.buffer.length - 1) break;
      this.#line(this.buffer.slice(start, match.index));
      start = re.lastIndex;
    }
    this.buffer = this.buffer.slice(start);
  }

  end() {
    if (this.buffer) this.#line(this.buffer.replace(/\r$/, ""));
    this.buffer = "";
    this.#dispatch();
  }

  #line(line) {
    if (line === "") return this.#dispatch();
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") return;
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    this.dataLines.push(value);
  }

  #dispatch() {
    if (!this.dataLines.length) return;
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    this.onData(data);
  }
}

/** Collects streamed chat-completion chunks into one assistant turn. */
export class CompletionAccumulator {
  constructor() {
    this.text = "";
    this.calls = [];
    this.byIndex = new Map();
    this.finishReason = null;
    this.usage = null;
  }

  /** Returns the new visible text contained in this chunk. */
  add(chunk) {
    if (chunk?.usage) this.usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (!choice) return "";
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    const delta = choice.delta || choice.message || {};
    for (const part of delta.tool_calls || []) this.#addCall(part);
    const piece = typeof delta.content === "string" ? delta.content : "";
    this.text += piece;
    return piece;
  }

  #addCall(part) {
    let call;
    if (Number.isInteger(part.index)) {
      call = this.byIndex.get(part.index);
      // Some adapters reuse an index for a second call; a new id means a new call.
      if (call && part.id && call.id && part.id !== call.id) call = null;
    } else if (part.id) {
      call = this.calls.find((c) => c.id === part.id);
    } else {
      call = this.calls[this.calls.length - 1];
    }
    if (!call) {
      call = { id: "", name: "", arguments: "", extra: {} };
      this.calls.push(call);
      if (Number.isInteger(part.index)) this.byIndex.set(part.index, call);
    }
    if (part.id) call.id = part.id;
    const fn = part.function || {};
    if (fn.name && fn.name !== call.name) call.name += fn.name;
    if (typeof fn.arguments === "string") call.arguments += fn.arguments;
    else if (fn.arguments && typeof fn.arguments === "object") call.arguments = JSON.stringify(fn.arguments);
    // Opaque provider data (e.g. thought signatures) must be sent back unchanged.
    if (part.provider_specific_fields) call.extra.provider_specific_fields = part.provider_specific_fields;
    if (fn.provider_specific_fields) call.extra.functionFields = fn.provider_specific_fields;
  }

  result() {
    const stamp = Date.now().toString(36);
    const toolCalls = this.calls
      .filter((c) => c.name)
      .map((c, i) => ({ ...c, id: c.id || `call_${stamp}_${i}` }));
    return { text: this.text, toolCalls, finishReason: this.finishReason, usage: this.usage };
  }
}

function abortError() {
  return new DOMException("Aborted", "AbortError");
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function backoffDelay(attempt, random = Math.random) {
  const base = Math.min(30000, 1000 * 2 ** (attempt - 1));
  return Math.round(base * (0.75 + random() * 0.5));
}

function parseRetryAfter(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, (date - Date.now()) / 1000);
}

const OVERFLOW_RE = /context.{0,20}(window|length)|prompt is too long|maximum context|too many tokens|ContextWindowExceeded/i;

export function errorFromResponse(status, bodyText, retryAfterHeader) {
  let detail = bodyText || "";
  try {
    const body = JSON.parse(bodyText);
    detail = body?.error?.message || body?.error || body?.detail?.message || body?.detail || bodyText;
    if (typeof detail !== "string") detail = JSON.stringify(detail);
  } catch {
    // not JSON
  }
  detail = String(detail).slice(0, 600);
  const retryAfter = parseRetryAfter(retryAfterHeader);
  if (status === 401 || status === 403) {
    return new LlmError(`The LiteLLM proxy rejected the API key (HTTP ${status}). ${detail}`, { status, kind: "auth" });
  }
  if (status === 429) {
    const when = retryAfter != null
      ? ` The limit resets around ${new Date(Date.now() + retryAfter * 1000).toLocaleTimeString()}.`
      : "";
    // Long waits are reported to the user instead of silently stalling the run.
    return new LlmError(`Rate limit reached.${when} ${detail}`, {
      status, retryAfter, kind: "rate_limit", retryable: retryAfter == null || retryAfter <= 60,
    });
  }
  if (OVERFLOW_RE.test(detail)) {
    return new LlmError(`The conversation is too long for this model. ${detail}`, { status, kind: "overflow" });
  }
  const retryable = status >= 500 || status === 408 || status === 409;
  return new LlmError(`LiteLLM request failed (HTTP ${status}). ${detail}`, { status, retryable, retryAfter });
}

export function createClient({
  baseUrl, apiKey, fetchImpl = (...a) => fetch(...a), maxAttempts = 10,
  idleTimeoutMs = 180000, delay = backoffDelay,
}) {
  const base = normalizeBaseUrl(baseUrl);

  function headers(json) {
    const h = {};
    if (apiKey) h.Authorization = `Bearer ${apiKey}`;
    if (json) h["Content-Type"] = "application/json";
    return h;
  }

  async function request(path, { method = "GET", body, signal, extraHeaders } = {}) {
    let response;
    try {
      response = await fetchImpl(base + path, {
        method,
        headers: { ...headers(body !== undefined), ...extraHeaders },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        // Never forward the key to another origin.
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
    } catch (e) {
      if (signal?.aborted) throw abortError();
      throw new LlmError(`Could not reach the LiteLLM proxy: ${e.message}`, { retryable: true, kind: "network" });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw errorFromResponse(response.status, text, response.headers?.get?.("retry-after"));
    }
    return response;
  }

  async function withRetries(fn, { signal, onRetry, attempts = maxAttempts }) {
    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) throw abortError();
      try {
        return await fn();
      } catch (e) {
        if (signal?.aborted) throw abortError();
        if (!(e instanceof LlmError) || !e.retryable || attempt >= attempts) throw e;
        const wait = e.retryAfter != null ? e.retryAfter * 1000 : delay(attempt);
        onRetry?.({ attempt, waitMs: wait, error: e });
        await sleep(wait, signal);
      }
    }
  }

  async function streamOnce(body, { signal, onText }) {
    const controller = new AbortController();
    const forward = () => controller.abort();
    signal?.addEventListener("abort", forward, { once: true });
    let idle = false;
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { idle = true; controller.abort(); }, idleTimeoutMs);
    };
    const idleError = () => new LlmError("The model stream stalled.", { retryable: true, kind: "idle" });
    try {
      arm();
      let response;
      try {
        response = await request("/v1/chat/completions", { method: "POST", body, signal: controller.signal });
      } catch (e) {
        if (idle) throw idleError();
        throw e;
      }
      const acc = new CompletionAccumulator();
      let done = false;
      let failure = null;
      const parser = new SseParser((data) => {
        if (done || failure) return;
        if (data === "[DONE]") { done = true; return; }
        let chunk;
        try { chunk = JSON.parse(data); } catch { return; }
        if (chunk.error) {
          const code = Number(chunk.error.code) || 500;
          failure = errorFromResponse(code, JSON.stringify(chunk));
          return;
        }
        const piece = acc.add(chunk);
        if (piece) onText?.(piece);
      });

      const type = response.headers?.get?.("content-type") || "";
      if (type.includes("application/json")) {
        // Proxy ignored stream:true.
        const piece = acc.add(await response.json());
        if (piece) onText?.(piece);
        done = true;
      } else {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const aborted = new Promise((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        });
        aborted.catch(() => {});
        try {
          while (!done && !failure) {
            const { value, done: end } = await Promise.race([reader.read(), aborted]);
            if (end) break;
            arm();
            parser.push(decoder.decode(value, { stream: true }));
          }
          if (!done && !failure) {
            parser.push(decoder.decode());
            parser.end();
          }
        } catch (e) {
          if (signal?.aborted) throw abortError();
          if (idle) throw idleError();
          if (e instanceof LlmError) throw e;
          throw new LlmError(`The model stream was interrupted: ${e.message}`, { retryable: true, kind: "network" });
        } finally {
          reader.cancel().catch(() => {});
        }
      }
      if (failure) throw failure;
      if (!done && !acc.finishReason) {
        throw new LlmError("The model stream ended early.", { retryable: true, kind: "network" });
      }
      return acc.result();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forward);
    }
  }

  return {
    /** Streams one assistant turn. onRetry means any text already shown must be discarded. */
    stream({ model, messages, tools, maxTokens = 10000, signal, onText, onRetry }) {
      const body = {
        model, messages, stream: true, max_tokens: maxTokens,
        stream_options: { include_usage: true },
      };
      if (tools?.length) body.tools = tools;
      return withRetries(() => streamOnce(body, { signal, onText }), { signal, onRetry });
    },

    async complete({ model, messages, maxTokens = 1024, signal, attempts = 4 }) {
      return withRetries(async () => {
        const response = await request("/v1/chat/completions", {
          method: "POST", body: { model, messages, max_tokens: maxTokens }, signal,
        });
        const body = await response.json();
        return String(body?.choices?.[0]?.message?.content ?? "");
      }, { signal, attempts });
    },

    async listModels({ signal } = {}) {
      const body = await (await request("/v1/models", { signal })).json();
      const ids = (body?.data || []).map((m) => m?.id).filter((id) => typeof id === "string");
      return [...new Set(ids)].sort();
    },

    /** JSON helper for the MCP gateway REST routes. */
    async json(path, { method, body, signal } = {}) {
      const extraHeaders = apiKey ? { "x-litellm-api-key": `Bearer ${apiKey}` } : {};
      const response = await request(path, { method, body, signal, extraHeaders });
      return response.json();
    },
  };
}
