// SPDX-License-Identifier: AGPL-3.0-or-later
// javascript_tool: run model-supplied code in a tab and return a filtered result.
// The output filter is defence in depth only; the real controls are the permission
// gate and the javascriptToolEnabled setting.

import "../content/sensitive-rules.js";
import { ToolError } from "../lib/errors.js";
import { documentOf } from "./read.js";

// ------------------------------------------------------------------ output limits
// Each number bounds one way a result can flood the model's context or stall the tool.

export const LIMITS = Object.freeze({
  maxOutput: 24000, // about 6k tokens: a few percent of a large context window per call
  maxString: 6000, // one long string inside a structure must not crowd out its siblings
  maxEntries: 150, // enough rows of a list or keys of an object to see its shape
  maxDepth: 5, // deeper nesting is usually framework internals
  maxNodes: 4000, // caps the total work, however wide and deep the value is
  timeoutMs: 40000, // well inside the bridge's 110 s call timeout, so our message wins
});

/** Cuts text to `max` characters, the note about the cut included. */
export function capOutput(text, max = LIMITS.maxOutput) {
  const whole = String(text);
  if (whole.length <= max) return whole;
  const note = (n) => `\n«cut: ${n} more characters; return a smaller value»`;
  const keep = Math.max(0, max - note(whole.length).length);
  return `${whole.slice(0, keep)}${note(whole.length - keep)}`;
}

// ------------------------------------------------------------------ secret filter
//
// What can leak through an evaluation result, and how each is recognised:
//   passwords, PINs, one-time and recovery codes: no shape of their own, so only by the
//     name they are stored under (object key, name/value record, "name=value", JSON text);
//   bearer material (JWTs, Authorization values, vendor API keys): by shape;
//   session cookies: by cookie name, and in cookie strings also by random-looking values;
//   private keys: PEM armour, or by name (JWK private members);
//   URLs: passwords in the authority, credentials in query and fragment parameters;
//   payment and identity data: card numbers and IBANs (with their check digits), US SSNs;
//   a result that is nothing but one long random-looking token.
// Only the secret part is replaced, so that the rest stays useful. This is defence in
// depth: encoding, splitting or renaming a value gets it through.

const { passesLuhn, isIban } = globalThis.__rcRecorderRules;

const hide = (what) => `«hidden: ${what}»`;

// Names are compared as lower-case words: "authToken" and "AUTH_TOKEN" read "auth token".
const wordsOf = (name) => String(name).slice(0, 120)
  .replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
  .toLowerCase().split(/[^a-z\d]+/).filter(Boolean).join(" ");

// Endings that describe the form of a stored secret and do not change what it is.
const FORM_SUFFIX = /(?: (?:value|hash|str|string|raw|enc|encrypted|header|input|b64|base64))+$/;
const SECRET_NAME = new RegExp(
  "(?:^| )(?:password|passwd|pwd|passphrase|secret|secrets|token|cookie|cookies|authorization|" +
  "credential|credentials|apikey|jwt|mnemonic|otp|totp|cvv|cvc|ssn|iban)$|" +
  "(?:^| )(?:api|private|secret|access|signing|encryption|auth|session|master) key$|" +
  "(?:^| )(?:session id|sessionid|seed phrase|(?:recovery|backup) codes?|" +
  "(?:one time|verification|security) code|(?:card|account) number|pin code)$|" +
  "^(?:pass|pw|pin|sid|phpsessid|jsessionid)$",
);
// "nextPageToken" and the like are positions in a list, not credentials.
const HARMLESS_NAME = /(?:^| )(?:page|next|continuation|pagination|cursor|sync|design) token$/;
// Wider net for cookies and URL parameters, where these words nearly always mean a login.
const LOGIN_NAME = /(?:^| )(?:sess|session|auth|csrf|xsrf|remember(?: me)?|sig|signature|sid)$/;
// Secrets that are often plain numbers. Other numbers (a "token" count) are left alone.
const NUMERIC_SECRET = /(?:^| )(?:password|pwd|pin|pin code|otp|totp|cvv|cvc|ssn|(?:card|account) number|code)$/;

function nameKind(name) {
  const words = wordsOf(name).replace(FORM_SUFFIX, "");
  if (HARMLESS_NAME.test(words)) return null;
  if (SECRET_NAME.test(words)) return "secret";
  return LOGIN_NAME.test(words) ? "login" : null;
}

const isSecretName = (name) => nameKind(name) === "secret";

/** Long, without separators of ordinary text, and switching often between character classes. */
function looksRandom(text) {
  if (!/^[A-Za-z0-9+_=-]{32,512}$/.test(text)) return false;
  if (!/[a-z]/.test(text) || !/[A-Z]/.test(text) || (text.match(/\d/g)?.length ?? 0) < 3) return false;
  const classes = [...text].map((c) => (/[a-z]/.test(c) ? 0 : /[A-Z]/.test(c) ? 1 : /\d/.test(c) ? 2 : 3));
  const switches = classes.filter((kind, i) => i && kind !== classes[i - 1]).length;
  // Random text switches at about two positions in three; CamelCase names far less often.
  return switches / (text.length - 1) > 0.4;
}

const isCardNumber = (run) => {
  // One run of digits, or the printed groupings (fours, or 4-6-5) with one separator.
  if (!/^(?:\d+|\d{4}([ -])\d{4}\1\d{4}\1\d{1,4}(?:\1\d{1,3})?|\d{4}([ -])\d{6}\2\d{4,5})$/.test(run)) return false;
  const digits = run.replace(/\D/g, "");
  // Issuer ranges of the large card networks start with 2 to 6.
  return /^[2-6]/.test(digits) && !/^(\d)\1+$/.test(digits) && passesLuhn(digits);
};

const VENDOR_KEY = new RegExp(
  "(?<![A-Za-z0-9])(?:(?:sk|rk)[-_](?:live_|test_|proj-|ant-)?[\\w-]{16,512}|whsec_[A-Za-z0-9]{16,}|" +
  "gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\\w{20,}|glpat-[\\w-]{16,}|xox[abeoprs]-[\\w-]{10,}|" +
  "(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])|AIza[\\w-]{30,}|ya29\\.[\\w-]{20,}|npm_[A-Za-z0-9]{30,}|" +
  "hf_[A-Za-z0-9]{30,}|SG\\.[\\w-]{16,100}\\.[\\w-]{16,100})", "g");

// Shapes that are secret wherever they appear. Quantifiers are bounded or anchored at
// the start of a run, so that page-chosen text cannot make matching quadratic.
const SHAPES = [
  [/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----|$)/g,
    () => hide("private key")],
  [/(?<![\w-])eyJ[\w-]{6,4096}\.[\w-]{6,8192}(?:\.[\w-]{0,8192}){0,3}/g, () => hide("web token")],
  [/\b(bearer|basic|token|apikey)([ \t]{1,4})([\w.~+/=-]{16,4096})/gi,
    (all, scheme, gap, value) => (/\d|=$/.test(value) ? `${scheme}${gap}${hide("authorization value")}` : all)],
  [VENDOR_KEY, (key) => (/\d/.test(key) || /^(?:AKIA|ASIA)/.test(key) ? hide("API key") : key)],
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,20}:\/\/[^\s/?#@:"']{0,256}:)[^\s/?#@"']{1,256}@/gi,
    (all, before) => `${before}${hide("URL password")}@`],
  [/(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w-])/g, (run) => (isCardNumber(run) ? hide("card number") : run)],
  [/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g,
    (run) => (isIban(run) ? hide("bank account number") : run)],
  [/(?<![\w-])(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-])/g, () => hide("national ID number")],
];

const EMPTY_WORDS = /^(?:true|false|null|undefined|none|\[object|«)/i;

// "key": "value" inside JSON text; the value may contain spaces.
const JSON_PAIR = /"([^"\\\n]{1,80})"([ \t]{0,4}:[ \t]{0,4})"((?:[^"\\\n]|\\.){1,8192})"/g;
// name=value (query strings, cookies, assignments) and name: value (header dumps).
const PLAIN_PAIR = /(?<![\w.-])([\w.-]{1,80})([ \t]{0,2}[=:][ \t]{0,2}["']?)([^\s"'&;,<>(){}[\]?#]{4,8192})(?![^\s"'&;,<>{}\]?#])/g;

function redactPairs(text) {
  return text
    .replace(JSON_PAIR, (all, name, colon, value) =>
      (isSecretName(name) && !value.startsWith("«") ? `"${name}"${colon}"${hide("named secret")}"` : all))
    .replace(PLAIN_PAIR, (all, name, join, value) => {
      if (EMPTY_WORDS.test(value)) return all;
      const kind = nameKind(name);
      if (!kind) return all;
      // After a colon the "value" may be prose ("Password: required"), and a login word
      // may label anything: then the value must also look like a credential.
      const plausible = /\d/.test(value) || value.length >= 16;
      if ((join.includes(":") || kind === "login") && !plausible) return all;
      return `${name}${join}${hide("named secret")}`;
    });
}

const COOKIE_STRING = /^\s*[^=;,\s]{1,128}=[^;]*(?:;\s*[^=;,\s]{1,128}=[^;]*)+;?\s*$/;

/** In "a=1; b=2" strings, session ids often hide behind arbitrary names. */
function redactCookieValues(text) {
  if (!COOKIE_STRING.test(text)) return text;
  return text.replace(/=([^;]{20,})/g, (all, value) =>
    (/^[\w%+/.=|:-]+$/.test(value) && /\d/.test(value) && /[a-z]/i.test(value) &&
      !/^[a-z]+:\/\/|^[\d.:-]+$/i.test(value) ? `=${hide("cookie value")}` : all));
}

/** The string with every recognised secret replaced; nothing is shortened otherwise. */
export function redactText(value) {
  let text = String(value);
  for (const [pattern, replacement] of SHAPES) text = text.replace(pattern, replacement);
  if (looksRandom(text.trim())) return hide("opaque token");
  return redactCookieValues(redactPairs(text));
}

/** Filters first and cuts afterwards: a cut secret might no longer be recognised. */
export function sanitizeString(value, max = LIMITS.maxOutput) {
  return capOutput(redactText(value), max);
}

/** True when a property stored under `name` must not be shown. */
function withholds(name, value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return false;
  if (!isSecretName(name)) return false;
  return typeof value !== "number" || NUMERIC_SECRET.test(wordsOf(name));
}

/** {name: "sessionid", value: ...} records, as in cookie, header and form field lists. */
function isSecretRecord(record) {
  if (typeof record.type === "string" && record.type.toLowerCase() === "password") return true;
  return [record.name, record.key, record.id].some((label) => typeof label === "string" && !!nameKind(label));
}

/** A filtered, bounded copy of a JSON-like value. */
export function sanitizeValue(input) {
  let nodes = 0;
  const walk = (value, depth) => {
    if (++nodes > LIMITS.maxNodes) return "«cut: result too large»";
    if (typeof value === "string") return sanitizeString(value, LIMITS.maxString);
    if (typeof value === "number") {
      const text = String(value);
      return isCardNumber(text) ? hide("card number") : value;
    }
    if (value === null || typeof value !== "object") return value;
    if (depth >= LIMITS.maxDepth) return "«cut: nested too deeply»";
    if (Array.isArray(value)) {
      // [name, value] pairs, as from Object.entries(localStorage) or a Headers object.
      if (value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string" &&
          value[1].length >= 6 && withholds(value[0], value[1])) {
        return [walk(value[0], depth + 1), hide("named secret")];
      }
      const out = value.slice(0, LIMITS.maxEntries).map((item) => walk(item, depth + 1));
      if (value.length > LIMITS.maxEntries) out.push(`«cut: ${value.length - LIMITS.maxEntries} more items»`);
      return out;
    }
    const out = {};
    const put = (key, item) => Object.defineProperty(out, key,
      { value: item, enumerable: true, configurable: true, writable: true });
    const keys = Object.keys(value);
    const secretRecord = Object.hasOwn(value, "value") && isSecretRecord(value);
    for (const key of keys.slice(0, LIMITS.maxEntries)) {
      const item = value[key];
      const secret = withholds(key, item) || (secretRecord && key === "value" && !!item);
      // A key can itself be a token (caches indexed by it).
      let label = redactText(key).slice(0, 200);
      for (let n = 2; Object.hasOwn(out, label); n++) label = `${redactText(key).slice(0, 200)} (${n})`;
      put(label, secret ? hide("named secret") : walk(item, depth + 1));
    }
    if (keys.length > LIMITS.maxEntries) put("«cut»", `${keys.length - LIMITS.maxEntries} more keys`);
    return out;
  };
  return walk(input, 0);
}

// ------------------------------------------------------------------ result envelope

export function formatEnvelope(env) {
  if (!env || typeof env !== "object") return "undefined";
  let text;
  switch (env.kind) {
    case "undefined":
      text = "undefined";
      break;
    case "null":
      text = "null";
      break;
    case "function": // source text can hold literal credentials too
    case "node":
    case "string":
      text = sanitizeString(String(env.value));
      break;
    default: {
      const clean = sanitizeValue(env.value);
      text = typeof clean === "string" ? clean : String(JSON.stringify(clean, null, 2));
    }
  }
  return capOutput(text);
}

/**
 * Runs inside the page's MAIN world only.
 * It is serialised with Function.prototype.toString, so it must stay self-contained.
 * Returns {cspBlocked} before running anything if eval is not allowed there.
 */
export async function pageRunner(code, expected) {
  // Coarse bounds on what crosses back to the extension. Each is a little above what the
  // filter in the extension shows, so that the filter can report what it left out.
  const MAX_TEXT = 60000; // several times the output cap, so secrets are filtered whole
  const MAX_ITEMS = 151; // one more than is shown
  const MAX_KEYS = 400; // beyond the shown keys only the count matters
  const MAX_LENGTH = 20000; // longest list length reported through padding
  const MAX_LEVEL = 6; // one level below what is shown
  const MAX_SOURCE = 4000; // function source and error text
  const compile = (Ctor, body) => {
    try {
      new Ctor(body);
      return null;
    } catch (e) {
      return e;
    }
  };
  const fail = (e) => {
    let message;
    try {
      message = e && e.name ? `${e.name}: ${e.message}` : String(e);
    } catch {
      message = "unprintable exception";
    }
    return { ok: false, error: String(message).slice(0, MAX_SOURCE) };
  };

  const encode = (v, depth, seen) => {
    const t = typeof v;
    if (v === null) return null;
    if (t === "string") return v.slice(0, MAX_TEXT);
    if (t === "number") return Number.isFinite(v) ? v : String(v);
    if (t === "boolean") return v;
    if (t === "undefined") return "undefined";
    if (t === "bigint" || t === "symbol") return String(v);
    if (t === "function") return `[Function ${v.name || "anonymous"}]`;
    if (typeof v.nodeType === "number" && typeof v.nodeName === "string") {
      let d = v.nodeName.toLowerCase();
      if (v.id) d += `#${v.id}`;
      if (typeof v.className === "string" && v.className.trim()) d += `.${v.className.trim().split(/\s+/).join(".")}`;
      return `<${d}>`;
    }
    if (seen.has(v)) return "[Circular]";
    if (v === globalThis) return "[Window]";
    if (depth > MAX_LEVEL) return "«cut: nested too deeply»";
    const tag = Object.prototype.toString.call(v).slice(8, -1);
    if (tag === "Date") return Number.isNaN(v.getTime()) ? "Invalid Date" : v.toISOString();
    if (tag === "RegExp") return String(v);
    if (tag === "Error" || tag === "DOMException") return { name: String(v.name), message: String(v.message) };
    seen.add(v);
    let out;
    const listLike =
      Array.isArray(v) || tag === "Set" || tag === "NodeList" || tag === "HTMLCollection" || /Array$/.test(tag);
    if (listLike) {
      out = [];
      // The first items plus the total length, so that the cut can be reported.
      const total = tag === "Set" ? v.size : v.length;
      let i = 0;
      for (const item of tag === "Set" ? v : Array.prototype.slice.call(v, 0, MAX_ITEMS)) {
        if (i++ >= MAX_ITEMS) break;
        out.push(encode(item, depth + 1, seen));
      }
      if (total > MAX_ITEMS) out.length = Math.min(total, MAX_LENGTH);
      for (let k = MAX_ITEMS; k < out.length; k++) out[k] = null;
    } else {
      out = {};
      let entries;
      if (tag === "Map") {
        entries = Array.from(v, ([k, x]) => [String(k), () => x]);
      } else {
        let keys = Object.keys(v);
        // Host objects (DOMRect, Location, ...) often keep their data on the prototype.
        if (!keys.length && tag !== "Object") {
          keys = [];
          for (const k in v) keys.push(k);
        }
        entries = keys.map((k) => [k, () => v[k]]);
      }
      for (const [k, get] of entries.slice(0, MAX_KEYS)) {
        let enc;
        try {
          const raw = get();
          if (typeof raw === "function") continue;
          enc = encode(raw, depth + 1, seen);
        } catch {
          enc = "[unreadable]";
        }
        Object.defineProperty(out, k, { value: enc, enumerable: true, configurable: true, writable: true });
      }
    }
    seen.delete(v);
    return out;
  };

  const describe = (v) => {
    if (v === undefined) return { kind: "undefined" };
    if (v === null) return { kind: "null" };
    if (typeof v === "function") return { kind: "function", value: String(v).slice(0, MAX_SOURCE) };
    if (typeof v === "string") return { kind: "string", value: v.slice(0, MAX_TEXT) };
    const value = encode(v, 0, new Set());
    if (typeof v === "object" && typeof v.nodeType === "number") return { kind: "node", value };
    return { kind: "json", value };
  };

  // Do not run in another document than the one the user was asked about. Time origins
  // may be rounded differently in different realms, hence the tolerance.
  if (expected && (location.href !== expected.href ||
      Math.abs(performance.timeOrigin - expected.timeOrigin) > 200)) {
    return { moved: true };
  }

  // Wrapping in a block keeps let/const/class from leaking between calls.
  const block = `{\n${code}\n}`;
  // Parse check with script rules (so a top-level return counts as an error):
  // "if (0)" makes eval parse everything without running it.
  let blockError = compile(Function, block);
  if (blockError && blockError.name !== "SyntaxError") return { cspBlocked: true };
  if (!blockError) {
    try {
      (0, eval)(`if (0) ${block}`);
    } catch (e) {
      if (e?.name !== "SyntaxError") return { cspBlocked: true };
      blockError = e;
    }
  }

  try {
    let value;
    if (!blockError) {
      value = await (0, eval)(block);
    } else {
      // Top-level await or return: compile as an async function body, and try to
      // turn the final expression into its return value.
      const AsyncFunction = (async () => {}).constructor;
      const asyncError = compile(AsyncFunction, code);
      if (asyncError) {
        if (asyncError.name !== "SyntaxError") return { cspBlocked: true };
        return fail(asyncError);
      }
      let trimmed = code.trimEnd();
      for (;;) {
        const next = trimmed.replace(/(;|(^|\n))[ \t]*\/\/[^\n]*$/, "$1").replace(/[\s;]+$/, "");
        if (next === trimmed) break;
        trimmed = next;
      }
      const splits = [0];
      for (let i = 0; i < trimmed.length; i++) {
        if (";\n}".includes(trimmed[i])) splits.push(i + 1);
      }
      let body = code;
      // Earliest first, so the longest trailing expression wins.
      for (const at of splits.length > 400 ? [0, ...splits.slice(-400)] : splits) {
        const head = trimmed.slice(0, at);
        const tail = trimmed.slice(at).trim();
        if (!tail || compile(AsyncFunction, head)) continue;
        const candidate = `${head}return (\n${tail}\n);`;
        // "return (" lands inside a trailing comment if the split was inside one,
        // which leaves unbalanced parentheses and fails to compile.
        if (!compile(AsyncFunction, candidate)) {
          body = candidate;
          break;
        }
      }
      value = await new AsyncFunction(body)();
    }
    return { ok: true, result: describe(value) };
  } catch (e) {
    return fail(e);
  }
}

const NAV_HINT =
  "The tab may have navigated or closed while the code ran. Call tabs_context to refresh the tab list.";

/**
 * Runs the code in the page's own (MAIN) world, and nowhere else. If the page's CSP
 * forbids eval there, the call is refused: caller-supplied code must never be
 * evaluated in a content-script or extension realm, which can reach the extension's
 * storage and messaging.
 */
async function runInTab(tabId, code, expected) {
  let first;
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: pageRunner,
      args: [code, expected],
    });
    first = results?.[0];
  } catch (e) {
    throw new ToolError(`Could not run JavaScript in the tab: ${e.message ?? e}. ${NAV_HINT}`, "script.failed");
  }
  const message = first?.error ? String(first.error.message ?? first.error) : "";
  if (/blocked by CSP/i.test(message) || first?.result?.cspBlocked) {
    throw new ToolError(
      "This page's Content Security Policy does not allow JavaScript evaluation. " +
        "Use read_page, find, form_input and computer instead.",
      "script.csp_blocked",
    );
  }
  if (first?.result?.moved) {
    throw new ToolError(
      "The page changed after permission was given, so the code was not run.", "page.replaced");
  }
  if (message) {
    throw new ToolError(`Could not run JavaScript in the tab: ${message}. ${NAV_HINT}`, "script.failed");
  }
  if (!first?.result) throw new ToolError(`No result came back. ${NAV_HINT}`, "script.failed");
  return first.result;
}

function withTimeout(promise, signal) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(v);
    };
    const onAbort = () => done(reject, new ToolError("JavaScript execution was cancelled.", "call.cancelled"));
    const timer = setTimeout(
      () =>
        done(
          reject,
          new ToolError(
            `JavaScript did not finish within ${LIMITS.timeoutMs / 1000} seconds. It may still be running in the page.`,
            "script.timeout",
          ),
        ),
      LIMITS.timeoutMs,
    );
    signal?.addEventListener("abort", onAbort);
    promise.then((v) => done(resolve, v), (e) => done(reject, e));
  });
}

async function javascriptTool(args, ctx) {
  if (ctx.settings?.javascriptToolEnabled === false) {
    throw new ToolError("The user has disabled javascript_tool in the extension settings.", "script.disabled");
  }
  if (args.action !== "javascript_exec") {
    throw new ToolError("action must be 'javascript_exec'.", "args.invalid");
  }
  if (typeof args.text !== "string" || !args.text.trim()) {
    throw new ToolError("text must contain the code to run.", "args.invalid");
  }
  const tabId = args.tabId ?? ctx.currentTabId;
  await ctx.tabs.assertMember(ctx.sessionId, tabId);
  const seen = await documentOf(tabId, 0, ctx);
  const grant = await ctx.gate.require("page.script", { tabId, actionData: { code: args.text } });
  await grant.verify();
  const now = await documentOf(tabId, 0, ctx);
  if (now.docId !== seen.docId || now.href !== seen.href) {
    throw new ToolError(
      "The page changed after permission was given, so the code was not run.", "page.replaced");
  }
  if (ctx.signal?.aborted) throw new ToolError("JavaScript execution was cancelled.", "call.cancelled");

  const env = await withTimeout(
    runInTab(tabId, args.text, { href: now.href, timeOrigin: now.timeOrigin }), ctx.signal);
  if (!env.ok) {
    throw new ToolError(
      sanitizeString(`JavaScript error: ${env.error}`, LIMITS.maxString),
      "script.failed",
    );
  }
  const output = formatEnvelope(env.result);
  return { output, tabId };
}

export const handlers = { javascript_tool: javascriptTool };
