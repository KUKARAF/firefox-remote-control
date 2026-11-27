// SPDX-License-Identifier: AGPL-3.0-or-later
import { ToolError } from "./errors.js";

/** True for localhost, *.localhost, 127.0.0.0/8 and ::1. Takes a URL hostname. */
export function isLoopbackHost(host) {
  const h = String(host ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && m.slice(1).every((n) => Number(n) <= 255);
}

/** https/wss anywhere; http/ws only on loopback. */
export function isSecureEndpoint(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === "https:" || u.protocol === "wss:") return true;
  return (u.protocol === "http:" || u.protocol === "ws:") && isLoopbackHost(u.hostname);
}

/**
 * Turn the navigate tool's `url` argument into an absolute http(s) URL.
 * https:// is added when no http(s) scheme is present.
 */
export function normalizeNavigationUrl(input) {
  const text = String(input ?? "").trim();
  const bad = () => new ToolError(`Not a usable web address: ${JSON.stringify(text.slice(0, 200))}.`, "url.invalid");
  if (!text) throw bad();
  const hasWebScheme = /^https?:\/\//i.test(text);
  if (!hasWebScheme && (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ||
      /^(about|javascript|data|file|blob|view-source|mailto|moz-extension|chrome|resource):/i.test(text))) {
    throw new ToolError("Only http and https pages can be opened.", "url.invalid");
  }
  let u;
  try {
    u = new URL(hasWebScheme ? text : `https://${text}`);
  } catch {
    throw bad();
  }
  if (!u.hostname) throw bad();
  return u.href;
}
