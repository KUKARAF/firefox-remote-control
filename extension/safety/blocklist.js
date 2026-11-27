// SPDX-License-Identifier: AGPL-3.0-or-later
// Local URL safety categories. Nothing is looked up over the network.

import { domainCovers, parseHostEntry, normalizeNetloc, splitNetloc } from "./hosts.js";

/** User-editable defaults, used while the `blocklist` setting is unset. */
export const DEFAULT_BLOCKLIST = Object.freeze({
  // Password-manager vaults: the agent has no business there.
  blocked: Object.freeze([
    "vault.bitwarden.com", "vault.bitwarden.eu", "my.1password.com", "my.1password.eu",
    "lastpass.com", "app.dashlane.com", "app.keepersecurity.com", "pass.proton.me",
    "passwords.google.com",
  ]),
  // Money and account security: every action asks.
  alwaysAsk: Object.freeze([
    "*.bank",
    "paypal.com", "wise.com", "revolut.com", "venmo.com", "cash.app", "stripe.com",
    "payoneer.com", "westernunion.com", "klarna.com", "pay.google.com", "wallet.google.com",
    "payments.google.com",
    "chase.com", "bankofamerica.com", "wellsfargo.com", "citi.com", "citibankonline.com",
    "capitalone.com", "americanexpress.com", "discover.com", "usbank.com", "ally.com",
    "hsbc.com", "hsbc.co.uk", "barclays.co.uk", "lloydsbank.co.uk", "natwest.com",
    "santander.com", "santander.co.uk", "santander.pl", "monzo.com", "starlingbank.com",
    "n26.com", "deutsche-bank.de", "commerzbank.de", "sparkasse.de", "ing.com", "ing.pl",
    "ing.de", "mbank.pl", "pkobp.pl", "ipko.pl", "pekao24.pl", "bnpparibas.com", "ubs.com",
    "schwab.com", "fidelity.com", "vanguard.com", "etrade.com", "robinhood.com",
    "interactivebrokers.com", "coinbase.com", "binance.com", "kraken.com", "blockchain.com",
    "myaccount.google.com", "account.microsoft.com", "account.apple.com",
  ]),
});

const METADATA_NAMES = new Set([
  "metadata", "metadata.google.internal", "metadata.goog", "instance-data",
  "instance-data.ec2.internal",
]);
const METADATA_V4 = new Set(["100.100.100.200", "168.63.129.16", "192.0.0.192"]);
const METADATA_V6 = new Set(["fd00:ec2::254", "fd20:ce::254"]);

function isMetadataV4(host) {
  return /^169\.254\.\d+\.\d+$/.test(host) || METADATA_V4.has(host);
}

/**
 * Cloud metadata and link-local addresses. Always blocked, not editable.
 * `hostname` must come from the URL parser, which canonicalises IP address spellings.
 */
export function isMetadataHost(netloc) {
  const { host } = splitNetloc(normalizeNetloc(netloc));
  if (METADATA_NAMES.has(host) || isMetadataV4(host)) return true;
  if (!host.startsWith("[")) return false;
  const v6 = host.slice(1, -1);
  if (/^fe[89ab][0-9a-f]:/.test(v6) || METADATA_V6.has(v6)) return true;
  // IPv4-mapped, IPv4-compatible and NAT64 forms of the addresses above.
  const m = /^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (!m) return false;
  const hi = parseInt(m[1], 16);
  const lo = parseInt(m[2], 16);
  return isMetadataV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
}

/** Returns the effective list. Throws on a malformed stored value, so callers fail closed. */
export function resolveBlocklist(stored) {
  if (stored === null || stored === undefined) return DEFAULT_BLOCKLIST;
  const ok = (a) => Array.isArray(a) && a.every((s) => typeof s === "string");
  if (!ok(stored.blocked) || !ok(stored.alwaysAsk)) throw new Error("Malformed block list setting");
  return stored;
}

/** Splits editor text into normalised entries and the lines that could not be understood. */
export function parseEntryList(text) {
  const entries = new Set();
  const invalid = [];
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const p = parseHostEntry(s);
    if (!p) invalid.push(s);
    else entries.add(`${p.wildcard ? "*." : ""}${p.host}${p.port ? `:${p.port}` : ""}`);
  }
  return { entries: [...entries], invalid };
}

/**
 * Category of a host from the built-in rules and the local list:
 * user_blocked (user blocked), always_blocked (always blocked), always_ask (always ask), allowed.
 */
export function categorizeHost(netloc, blocklist) {
  if (isMetadataHost(netloc)) return "always_blocked";
  if (blocklist.blocked.some((e) => domainCovers(e, netloc))) return "user_blocked";
  if (blocklist.alwaysAsk.some((e) => domainCovers(e, netloc))) return "always_ask";
  return "allowed";
}

export const BLOCKING_CATEGORIES = new Set([
  "user_blocked", "always_blocked", "policy_blocked", "check_failed",
]);
