// SPDX-License-Identifier: AGPL-3.0-or-later
// Notices when a tab driven by the agent moves to a different site during a run.

export function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.host.toLowerCase().replace(/^www\./, "").replace(/\.(?=:|$)/, "");
  } catch {
    return null;
  }
}

/** Hosts the call itself was (separately) permission-checked to navigate to. */
export function navigationTargets(name, args) {
  if (name === "browser_batch") {
    return (Array.isArray(args?.actions) ? args.actions : [])
      .flatMap((a) => (a?.name === "navigate" ? navigationTargets("navigate", a.input) : []));
  }
  if (name !== "navigate" || typeof args?.url !== "string") return [];
  const raw = args.url.trim();
  if (raw === "back" || raw === "forward") return [];
  const host = hostOf(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  return host ? [host] : [];
}

export function touchedTabs(name, args, fallback) {
  const ids = new Set();
  const add = (value) => {
    const n = Number(value);
    if (value != null && value !== "" && Number.isInteger(n)) ids.add(n);
  };
  if (name === "browser_batch") {
    for (const a of Array.isArray(args?.actions) ? args.actions : []) add(a?.input?.tabId ?? fallback);
  } else add(args?.tabId ?? fallback);
  return [...ids];
}

/**
 * getUrl(tabId) -> Promise<string|null>
 * approve({tabId, fromHost, toHost, url}) -> resolves to allow, throws to stop the run
 */
export function createDomainGuard({ getUrl, approve }) {
  const known = new Map(); // tabId -> host or null (blank/internal page)

  async function check(tabId, expected = []) {
    const url = await getUrl(tabId).catch(() => null);
    if (url == null) return;
    const host = hostOf(url);
    const previous = known.get(tabId);
    if (previous && host && previous !== host && !expected.includes(host)) {
      await approve({ tabId, fromHost: previous, toHost: host, url });
    }
    known.set(tabId, host);
  }

  return { check, reset: () => known.clear() };
}
