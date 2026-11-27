// SPDX-License-Identifier: AGPL-3.0-or-later
// Host parsing and matching. Pure functions, no browser APIs.

export function stripTrailingDots(host) {
  return host.replace(/\.+$/, "");
}

export function normalizeHost(host) {
  return stripTrailingDots(String(host).toLowerCase()).replace(/^www\./, "");
}

export function splitNetloc(netloc) {
  const m = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(String(netloc));
  return m ? { host: m[1], port: m[2] || "" } : { host: String(netloc), port: "" };
}

export function normalizeNetloc(netloc) {
  const { host, port } = splitNetloc(netloc);
  const h = normalizeHost(host);
  return port ? `${h}:${port}` : h;
}

/** Parses a URL. blob: URLs are resolved to the URL they wrap. Returns null if unparseable. */
export function parseUrl(url) {
  let u;
  try {
    u = new URL(url);
    if (u.protocol === "blob:") u = new URL(u.pathname);
  } catch {
    return null;
  }
  return u;
}

export function isHttpUrl(u) {
  return !!u && (u.protocol === "http:" || u.protocol === "https:");
}

/** Normalised host[:port] of an http(s) URL, otherwise "". */
export function netlocOf(url) {
  const u = parseUrl(url);
  return isHttpUrl(u) ? normalizeNetloc(u.host) : "";
}

/**
 * Parses a user or model supplied host entry ("example.com", "*.example.com",
 * "https://example.com/x", "localhost:3000"). Returns {wildcard, host, port} or null.
 */
export function parseHostEntry(entry) {
  if (typeof entry !== "string") return null;
  let s = entry.trim();
  if (!s || /[\s\\]/.test(s)) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0];
  const wildcard = s.startsWith("*.");
  if (wildcard) s = s.slice(2);
  if (!s || s.includes("*") || s.includes("@")) return null;
  let u;
  try {
    u = new URL(`http://${s}`);
  } catch {
    return null;
  }
  const host = normalizeHost(u.hostname);
  if (!host) return null;
  return { wildcard, host, port: u.port };
}

function isSubdomainOf(host, base) {
  return host.endsWith(`.${base}`);
}

/**
 * Permission-grant matching: same host and port, ignoring "www." and a trailing dot.
 * "*.example.com" also matches the apex.
 */
export function hostMatches(pattern, netloc) {
  const p = parseHostEntry(pattern);
  if (!p) return false;
  const n = splitNetloc(normalizeNetloc(netloc));
  if (p.port !== n.port) return false;
  return n.host === p.host || (p.wildcard && isSubdomainOf(n.host, p.host));
}

/**
 * Block-list matching, deliberately broad: an entry covers its subdomains, and any
 * port unless the entry names one.
 */
export function domainCovers(entry, netloc) {
  const p = parseHostEntry(entry);
  if (!p) return false;
  const n = splitNetloc(normalizeNetloc(netloc));
  if (p.port && p.port !== n.port) return false;
  return n.host === p.host || isSubdomainOf(n.host, p.host);
}
