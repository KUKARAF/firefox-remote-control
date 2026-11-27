// SPDX-License-Identifier: AGPL-3.0-or-later
// Saved shortcuts. A scheduled task is a shortcut with a repeatType other than "none".
// Usable from the background and from extension pages; the background scheduler watches
// storage changes, so no messaging is needed after a save.

import { createLock, readKey, writeKey } from "./store.js";
import { SCHEDULE_FIELDS, computeNextRun, scheduleError } from "./schedule-time.js";

export const STORAGE_KEY = "shortcuts";
export const RESERVED_COMMANDS = ["compact", "share", "record", "schedule"];
export const MAX_PROMPT = 50000;
const MAX_IMPORT_BYTES = 2_000_000;
const MAX_IMPORT_ITEMS = 500;
const EXPORT_FORMAT = "remote-control-shortcuts";

const lock = createLock();

export function normalizeCommand(command) {
  return String(command ?? "").trim().replace(/^\/+/, "");
}

export function suggestCommand(text) {
  const stop = new Set(["the", "a", "an", "to", "and", "of", "my", "on", "in", "for", "me", "please"]);
  const words = String(text ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const picked = words.filter((w) => !stop.has(w)).slice(0, 3);
  while (picked.length > 1 && picked.join("-").length > 20) picked.pop();
  return picked.join("-").slice(0, 20);
}

function newId() {
  const random = globalThis.crypto.randomUUID().slice(0, 8);
  return `prompt_${Date.now()}_${random}`;
}

function isWebUrl(url) {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Validates user input and returns a clean copy of the editable fields. Throws Error. */
export function cleanFields(input) {
  if (!input || typeof input !== "object") throw new Error("A shortcut must be an object.");
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw new Error("The prompt must not be empty.");
  if (prompt.length > MAX_PROMPT) throw new Error("The prompt is too long.");
  const out = { prompt };

  const command = normalizeCommand(input.command);
  if (command) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(command)) {
      throw new Error("A command may only use letters, digits, hyphens and underscores.");
    }
    if (RESERVED_COMMANDS.includes(command.toLowerCase())) {
      throw new Error(`/${command} is a reserved command.`);
    }
    out.command = command;
  }
  const title = String(input.title ?? "").trim().slice(0, 120);
  if (title) out.title = title;
  const url = String(input.url ?? "").trim();
  if (url) {
    if (!isWebUrl(url)) throw new Error("The start URL must be an http or https address.");
    out.url = url;
  }
  const model = String(input.model ?? "").trim().slice(0, 200);
  if (model) out.model = model;
  out.skipPermissions = input.skipPermissions === true;
  out.enabled = input.enabled !== false;

  out.repeatType = input.repeatType || "none";
  const schedule = { repeatType: out.repeatType };
  if (out.repeatType !== "none") {
    schedule.specificTime = input.specificTime;
    if (out.repeatType === "once") schedule.specificDate = input.specificDate;
    if (out.repeatType === "weekly") schedule.dayOfWeek = Number(input.dayOfWeek ?? NaN);
    if (out.repeatType === "monthly") schedule.dayOfMonth = Number(input.dayOfMonth ?? NaN);
    if (out.repeatType === "annually") schedule.monthAndDay = input.monthAndDay;
  }
  const error = scheduleError(schedule);
  if (error) throw new Error(error);
  return Object.assign(out, schedule);
}

function commandTaken(list, command, exceptId) {
  const wanted = command.toLowerCase();
  return list.some((r) => r.id !== exceptId && r.command?.toLowerCase() === wanted);
}

const scheduleChanged = (a, b) =>
  a.enabled !== b.enabled || SCHEDULE_FIELDS.some((k) => a[k] !== b[k]);

export async function listShortcuts() {
  const list = await readKey(STORAGE_KEY, []);
  return [...list].sort(
    (a, b) => (b.usageCount ?? 0) - (a.usageCount ?? 0) || (b.createdAt ?? 0) - (a.createdAt ?? 0),
  );
}

export function findShortcut(list, idOrCommand) {
  const key = String(idOrCommand ?? "");
  const byId = list.find((r) => r.id === key);
  if (byId) return byId;
  const command = normalizeCommand(key).toLowerCase();
  if (!command) return null;
  return list.find((r) => r.command?.toLowerCase() === command) ?? null;
}

export async function getShortcut(idOrCommand) {
  return findShortcut(await readKey(STORAGE_KEY, []), idOrCommand);
}

/** Creates or replaces a shortcut. An existing record is merged with the given fields. */
export async function saveShortcut(record) {
  return lock(async () => {
    const list = await readKey(STORAGE_KEY, []);
    const existing = record?.id ? list.find((r) => r.id === record.id) : null;
    if (record?.id && !existing) throw new Error("That shortcut no longer exists.");
    const fields = cleanFields({ ...existing, ...record });
    if (fields.command && commandTaken(list, fields.command, existing?.id)) {
      throw new Error(`The command /${fields.command} is already in use.`);
    }
    const saved = {
      id: existing?.id ?? newId(),
      createdAt: existing?.createdAt ?? Date.now(),
      usageCount: existing?.usageCount ?? 0,
      ...(existing?.lastUsedAt ? { lastUsedAt: existing.lastUsedAt } : {}),
      ...fields,
    };
    const now = Date.now();
    const keep = existing && !scheduleChanged(existing, saved) && existing.nextRun > now;
    saved.nextRun = keep ? existing.nextRun : saved.enabled ? computeNextRun(saved, now) : null;
    if (saved.repeatType === "once" && saved.enabled && !saved.nextRun &&
        (!existing || scheduleChanged(existing, saved))) {
      throw new Error("A one-time task must be scheduled in the future.");
    }
    const next = existing ? list.map((r) => (r.id === saved.id ? saved : r)) : [...list, saved];
    await writeKey(STORAGE_KEY, next);
    return saved;
  });
}

/** Read-modify-write of one record without validation, for bookkeeping fields. */
export async function patchShortcut(id, patch) {
  return lock(async () => {
    const list = await readKey(STORAGE_KEY, []);
    const index = list.findIndex((r) => r.id === id);
    if (index < 0) return null;
    const changes = typeof patch === "function" ? patch(list[index]) : patch;
    list[index] = { ...list[index], ...changes };
    await writeKey(STORAGE_KEY, list);
    return list[index];
  });
}

export async function deleteShortcut(id) {
  return lock(async () => {
    const list = await readKey(STORAGE_KEY, []);
    const next = list.filter((r) => r.id !== id);
    if (next.length === list.length) return false;
    await writeKey(STORAGE_KEY, next);
    return true;
  });
}

export async function recordUsage(id) {
  return patchShortcut(id, (r) => ({ usageCount: (r.usageCount ?? 0) + 1, lastUsedAt: Date.now() }));
}

const EXPORT_FIELDS = ["command", "title", "prompt", "url", "model", ...SCHEDULE_FIELDS];

/** Returns a JSON string. Permission opt-ins are deliberately not exported. */
export async function exportShortcuts() {
  const list = await readKey(STORAGE_KEY, []);
  const shortcuts = list.map((r) =>
    Object.fromEntries(EXPORT_FIELDS.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])));
  return JSON.stringify({ format: EXPORT_FORMAT, version: 1, shortcuts }, null, 2);
}

/**
 * Imports a JSON string (or parsed value). Entries get new ids. Duplicate commands and
 * invalid entries are rejected. Imported entries never skip permissions, and imported
 * schedules start disabled so that a file cannot make the browser act on its own.
 * -> {imported: number, rejected: [{index, reason}]}
 */
export async function importShortcuts(json) {
  let data = json;
  if (typeof json === "string") {
    if (json.length > MAX_IMPORT_BYTES) throw new Error("The import file is too large.");
    try {
      data = JSON.parse(json);
    } catch {
      throw new Error("The file is not valid JSON.");
    }
  }
  const entries = Array.isArray(data) ? data : data?.shortcuts;
  if (!Array.isArray(entries)) throw new Error("No shortcuts found in the file.");
  if (entries.length > MAX_IMPORT_ITEMS) throw new Error("The file has too many shortcuts.");

  return lock(async () => {
    const list = await readKey(STORAGE_KEY, []);
    const rejected = [];
    let imported = 0;
    entries.forEach((entry, index) => {
      try {
        const scheduled = entry?.repeatType && entry.repeatType !== "none";
        const fields = cleanFields({ ...entry, skipPermissions: false, enabled: !scheduled });
        if (fields.command && commandTaken(list, fields.command)) {
          throw new Error(`Duplicate command /${fields.command}.`);
        }
        list.push({ id: newId(), createdAt: Date.now(), usageCount: 0, ...fields, nextRun: null });
        imported++;
      } catch (error) {
        rejected.push({ index, reason: error.message });
      }
    });
    if (imported) await writeKey(STORAGE_KEY, list);
    return { imported, rejected };
  });
}

/** Pure expansion against a given list. Unknown commands leave the text unchanged. */
export function expandWith(list, text) {
  if (typeof text !== "string") return text;
  // A stored chip: [[shortcut:<id>:<name>]]
  const chip = /^\s*\[\[shortcut:([^:\]]+):[^\]]*\]\]/.exec(text);
  const slash = chip ? null : /^\s*\/([A-Za-z0-9_-]+)(?=\s|$)/.exec(text);
  const match = chip ?? slash;
  if (!match) return text;
  const record = chip
    ? list.find((r) => r.id === match[1])
    : list.find((r) => r.command?.toLowerCase() === match[1].toLowerCase());
  if (!record) return text;
  const rest = text.slice(match[0].length).trim();
  return rest ? `${record.prompt}\n\n${rest}` : record.prompt;
}

export async function expandCommand(text) {
  return expandWith(await readKey(STORAGE_KEY, []), text);
}
