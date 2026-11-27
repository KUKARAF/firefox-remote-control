// SPDX-License-Identifier: AGPL-3.0-or-later
// Permission engine: a pure evaluation function and the stored grants.

import { domainCovers, hostMatches, normalizeNetloc } from "./hosts.js";

export const PERMISSION_TYPES = new Set([
  "site.visit", "page.view", "page.pointer", "page.keys", "page.attach", "page.script",
  "debug.console", "debug.network", "agent.shortcut", "site.cross", "disk.save",
]);

/** Actions the user must confirm every single time. */
const ALWAYS_CONFIRM = new Set(["agent.shortcut", "disk.save"]);
/** Actions a stored per-site "allow" never covers. */
const NO_STANDING_ALLOW = new Set(["page.script", "agent.shortcut", "disk.save"]);
/** Actions an approved plan does not cover when the request comes from the bridge. */
const NOT_IN_BRIDGE_PLAN = new Set(["page.script"]);

/** Waiving prompts comes from the chat's mode, or for any other caller from the user's own opt-in. */
export function promptsWaived({ surface, permissionMode, bridgeSkipPermissions }) {
  if (surface === "chat") return permissionMode === "no_prompts";
  if (surface === "bridge") return bridgeSkipPermissions === true;
  return false;
}

function planHas(domains, netloc) {
  // Exact hosts only: a model-written plan cannot use wildcards.
  const n = normalizeNetloc(netloc);
  for (const d of domains) if (normalizeNetloc(d) === n) return true;
  return false;
}

/** A deny is broad. An allow covers one kind of action over one scheme, nothing else. */
function recordMatches(record, { type, netloc, fromHost, scheme }) {
  const s = record.scope;
  if (record.action === "allow") {
    if (s.scheme !== scheme) return false;
    if (s.type === "netloc" && s.permission !== type) return false;
  }
  if (s.type === "netloc") return hostMatches(s.netloc, netloc);
  return type === "site.cross" && !!fromHost &&
    hostMatches(s.fromDomain, fromHost) && hostMatches(s.toDomain, netloc);
}

/**
 * Decides one request.
 * @returns {{decision: "allow"|"deny"|"prompt", reason: string, allowAlways: boolean}}
 */
export function evaluate({
  type, netloc, scheme = "", fromHost = "", category = "allowed", surface, permissionMode,
  bridgeSkipPermissions = false, plan, deniedDomains = [], records = [],
}) {
  const forcePrompt = category === "always_ask" || ALWAYS_CONFIRM.has(type);
  const allowAlways = !forcePrompt && !NO_STANDING_ALLOW.has(type) && !!netloc &&
    (type !== "site.cross" || !!fromHost);
  const result = (decision, reason) => ({ decision, reason, allowAlways });

  if (netloc && [...deniedDomains].some((d) => domainCovers(d, netloc))) {
    return result("deny", "denied_domain");
  }
  const turn = plan?.approved && plan.domains?.size ? plan.domains : null;
  const inTurn = !!turn && !!netloc && planHas(turn, netloc);
  if (turn && netloc && !inTurn) return result("deny", "outside_plan");

  const skip = promptsWaived({ surface, permissionMode, bridgeSkipPermissions });
  if (skip && !forcePrompt) return result("allow", "no_prompts");
  if (inTurn && !forcePrompt && !(surface === "bridge" && NOT_IN_BRIDGE_PLAN.has(type))) {
    return result("allow", "plan");
  }

  // Stored decisions. A deny applies on every surface, an allow only on its own.
  const matching = netloc
    ? records.filter((r) => recordMatches(r, { type, netloc, fromHost, scheme })) : [];
  if (matching.some((r) => r.action === "deny")) return result("deny", "stored_deny");
  const grants = matching.filter((r) => r.action === "allow" && r.surface === surface);
  if (!forcePrompt && !NO_STANDING_ALLOW.has(type) && grants.length) {
    return { ...result("allow", "stored_allow"), used: grants.map((r) => r.id).filter(Boolean) };
  }
  return result("prompt", forcePrompt ? "force_prompt" : "no_grant");
}

// ---- storage ----

const KEY = "permissions";

export function isValidRecord(r) {
  if (!r || typeof r.id !== "string" || r.duration !== "always") return false;
  if (r.action !== "allow" && r.action !== "deny") return false;
  if (r.surface !== "chat" && r.surface !== "bridge") return false;
  const s = r.scope;
  // Unscoped allows (from earlier versions) are dropped: they covered every kind of action.
  if (r.action === "allow" && (typeof s?.scheme !== "string" || !s.scheme)) return false;
  if (s?.type === "netloc") {
    if (r.action === "allow" && !PERMISSION_TYPES.has(s.permission)) return false;
    return typeof s.netloc === "string" && !!s.netloc;
  }
  return s?.type === "site.cross" && !!s.fromDomain && !!s.toDomain &&
    typeof s.fromDomain === "string" && typeof s.toDomain === "string";
}

export async function listPermissions() {
  const data = await browser.storage.local.get(KEY);
  return Array.isArray(data?.[KEY]) ? data[KEY].filter(isValidRecord) : [];
}

let queue = Promise.resolve();

function mutate(change) {
  const run = queue.then(async () => {
    const next = change(await listPermissions());
    await browser.storage.local.set({ [KEY]: next });
    return next;
  });
  queue = run.catch(() => {});
  return run;
}

export function addPermission({ scope, action, surface }) {
  const record = {
    id: crypto.randomUUID(), scope, action, duration: "always",
    createdAt: Date.now(), surface,
  };
  const same = (r) => r.surface === surface && JSON.stringify(r.scope) === JSON.stringify(scope);
  return mutate((list) => [...list.filter((r) => !same(r)), record]);
}

export function touchPermissions(ids) {
  return mutate((list) => list.map((r) => (ids.includes(r.id) ? { ...r, lastUsed: Date.now() } : r)));
}

export function revokePermission(id) {
  return mutate((list) => list.filter((r) => r.id !== id));
}

export function revokeAllPermissions() {
  return mutate(() => []);
}

/** Drops malformed and leftover records. */
export function migratePermissions() {
  return mutate((list) => list);
}
