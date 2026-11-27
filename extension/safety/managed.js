// SPDX-License-Identifier: AGPL-3.0-or-later
// Administrator policy: storage.managed `blockedUrlPatterns`.

import { stripTrailingDots, normalizeHost, parseUrl, isHttpUrl } from "./hosts.js";

export function normalizePattern(pattern) {
  let p = String(pattern).trim().toLowerCase();
  p = p.replace(/^[a-z*][a-z0-9+.*-]*:\/\//, "").replace(/^www\./, "");
  const slash = p.indexOf("/");
  const host = stripTrailingDots(slash < 0 ? p : p.slice(0, slash));
  let path = slash < 0 ? "/*" : p.slice(slash);
  if (path.endsWith("/")) path += "*";
  return host + path;
}

/** Anchored glob match where "*" matches any sequence. Linear backtracking only. */
export function globMatch(pattern, text) {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (pattern[p] === "*") {
      star = p++;
      mark = t;
    } else if (p < pattern.length && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

export function matchesManagedPatterns(patterns, url) {
  const u = parseUrl(url);
  if (!isHttpUrl(u)) return false;
  const target = (normalizeHost(u.hostname) + u.pathname).toLowerCase();
  return patterns.some((p) => globMatch(normalizePattern(p), target));
}

let cache = null;
let generation = 0;

export function resetManagedCache() {
  cache = null;
  generation++;
}

/** Resolves to the pattern list ([] without a policy). Rejects if the policy cannot be read. */
export async function getManagedPatterns() {
  if (cache) return cache;
  const started = generation;
  const area = globalThis.browser?.storage?.managed;
  let data;
  try {
    data = area ? await area.get("blockedUrlPatterns") : {};
  } catch (e) {
    // Firefox rejects like this when no policy is installed for the add-on.
    if (!/managed storage manifest not found/i.test(String(e?.message))) throw e;
    data = {};
  }
  const value = data?.blockedUrlPatterns ?? [];
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string")) {
    throw new Error("Invalid blockedUrlPatterns policy");
  }
  if (started === generation) cache = value;
  return value;
}
