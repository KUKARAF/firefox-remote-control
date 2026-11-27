// SPDX-License-Identifier: AGPL-3.0-or-later
// Run logs for scheduled tasks and test runs.

import { createLock, readKey, writeKey } from "./store.js";

export const LOG_KEY = "taskLogs";
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PER_TASK = 50;
export const MAX_TOTAL = 500;
const MAX_STRING = 4000;
const MAX_MESSAGES = 100;
const MAX_MESSAGE_CHARS = 100_000;

const lock = createLock();

function shrink(value, depth = 0) {
  if (typeof value === "string") {
    if (value.startsWith("data:")) return "[binary data omitted]";
    if (value.length > 512 && /^[A-Za-z0-9+/=]+$/.test(value)) return "[binary data omitted]";
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)} [truncated]` : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth > 6) return "[nested data omitted]";
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => shrink(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrink(v, depth + 1)]));
}

/** Strips images and bounds the size of a transcript, keeping the most recent messages. */
export function compactMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const kept = [];
  let size = 0;
  for (let i = messages.length - 1; i >= 0 && kept.length < MAX_MESSAGES; i--) {
    const message = shrink(messages[i]);
    size += JSON.stringify(message ?? null).length;
    if (size > MAX_MESSAGE_CHARS) break;
    kept.push(message);
  }
  return kept.reverse();
}

export function pruneLogs(logs, now = Date.now()) {
  const perTask = new Map();
  const out = [];
  for (const log of [...logs].sort((a, b) => b.timestamp - a.timestamp)) {
    if (out.length >= MAX_TOTAL) break;
    if (now - log.timestamp > MAX_AGE_MS) continue;
    const count = perTask.get(log.taskId) ?? 0;
    if (count >= MAX_PER_TASK) continue;
    perTask.set(log.taskId, count + 1);
    out.push(log);
  }
  return out;
}

export function taskStats(logs, taskId) {
  const mine = logs.filter((l) => l.taskId === taskId);
  const timed = mine.filter((l) => typeof l.duration === "number");
  return {
    total: mine.length,
    successful: mine.filter((l) => l.status === "completed").length,
    failed: mine.filter((l) => l.status === "failed").length,
    averageDuration: timed.length ? timed.reduce((sum, l) => sum + l.duration, 0) / timed.length : null,
    lastRun: mine.length ? Math.max(...mine.map((l) => l.timestamp)) : null,
  };
}

/** Newest first. */
export async function listLogs(taskId) {
  const logs = pruneLogs(await readKey(LOG_KEY, []));
  return taskId ? logs.filter((l) => l.taskId === taskId) : logs;
}

export async function addLog(entry) {
  return lock(async () => {
    const log = {
      id: `log_${Date.now()}_${globalThis.crypto.randomUUID().slice(0, 8)}`,
      timestamp: Date.now(),
      status: "started",
      messages: [],
      ...entry,
    };
    await writeKey(LOG_KEY, pruneLogs([log, ...(await readKey(LOG_KEY, []))]));
    return log;
  });
}

export async function updateLog(id, patch) {
  return lock(async () => {
    const logs = await readKey(LOG_KEY, []);
    const next = logs.map((l) => (l.id === id ? { ...l, ...patch } : l));
    await writeKey(LOG_KEY, pruneLogs(next));
  });
}

/** Marks runs left unfinished by a browser shutdown or extension reload. */
export async function failInterrupted() {
  return lock(async () => {
    const logs = await readKey(LOG_KEY, []);
    const next = logs.map((l) => (l.status === "started"
      ? { ...l, status: "failed", error: "Interrupted: the browser or extension stopped." }
      : l));
    await writeKey(LOG_KEY, pruneLogs(next));
  });
}

export async function clearLogs(taskId) {
  return lock(async () => {
    const logs = taskId ? (await readKey(LOG_KEY, [])).filter((l) => l.taskId !== taskId) : [];
    await writeKey(LOG_KEY, logs);
  });
}

export async function exportLogs(taskId) {
  return JSON.stringify({ exportedAt: new Date().toISOString(), logs: await listLogs(taskId) }, null, 2);
}
