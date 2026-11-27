// SPDX-License-Identifier: AGPL-3.0-or-later
// Background scheduler and run launcher. Every alarm is one-shot and re-armed from the
// calendar after it fires. Runs only happen while the browser is open.

import { createLock } from "./store.js";
import { computeNextRun } from "./schedule-time.js";
import { STORAGE_KEY, getShortcut, listShortcuts, patchShortcut, recordUsage } from "./shortcuts.js";
import { addLog, compactMessages, failInterrupted, updateLog } from "./logs.js";
import { notify } from "./notify.js";

const TASK_PREFIX = "task:";
const RETRY_PREFIX = "retry:";
const LATE_GRACE_MS = 2 * 60 * 1000;
const LOAD_TIMEOUT_MS = 30_000;
const SETTLE_MS = 3000;
const MAX_REARM_ATTEMPTS = 5;
const LONG_RUN_MS = 60_000;

const lock = createLock();
const running = new Set();
const rearmFailures = new Map();
let runAgentTask = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isScheduled = (r) => r.enabled !== false && r.repeatType && r.repeatType !== "none";

async function arm(id, when) {
  await globalThis.browser.alarms.create(TASK_PREFIX + id, { when: Math.max(when, Date.now() + 1000) });
}

async function reportMissed(record) {
  const error = "Missed: the browser was not running at the scheduled time.";
  await addLog({
    taskId: record.id, taskName: taskName(record), prompt: record.prompt,
    url: record.url ?? "", status: "failed", error,
  });
  await notify({ title: "Scheduled task missed", message: taskName(record) });
}

export function taskName(record) {
  return record.title || (record.command ? `/${record.command}` : record.prompt.slice(0, 60));
}

/** Makes the alarms match storage. Safe to call repeatedly. */
export function syncAlarms() {
  return lock(async () => {
    const alarms = globalThis.browser.alarms;
    const records = await listShortcuts();
    const wanted = new Set();
    const existing = new Map((await alarms.getAll()).map((a) => [a.name, a]));
    for (const record of records.filter(isScheduled)) {
      const name = TASK_PREFIX + record.id;
      const alarm = existing.get(name);
      const now = Date.now();
      let nextRun = record.nextRun;
      if (nextRun && nextRun <= now) {
        // A recently due alarm is about to be (or is being) handled.
        if (alarm || now - nextRun < LATE_GRACE_MS) {
          wanted.add(name);
          if (!alarm) await arm(record.id, now);
          continue;
        }
        await reportMissed(record);
        nextRun = computeNextRun(record, now);
        await patchShortcut(record.id, { nextRun });
      } else if (!nextRun) {
        nextRun = computeNextRun(record, now);
        if (nextRun) await patchShortcut(record.id, { nextRun });
      }
      if (!nextRun) continue;
      wanted.add(name);
      if (!alarm || Math.abs(alarm.scheduledTime - nextRun) > 1000) await arm(record.id, nextRun);
    }
    for (const name of existing.keys()) {
      if (name.startsWith(TASK_PREFIX) && !wanted.has(name)) await alarms.clear(name);
    }
  });
}

async function advanceAndArm(id, retry = false) {
  const record = await getShortcut(id);
  if (!record || !isScheduled(record)) return;
  try {
    const now = Date.now();
    // A retry after a partial failure must not skip the run that is already stored.
    if (retry && record.nextRun > now) {
      await arm(id, record.nextRun);
      rearmFailures.delete(id);
      return;
    }
    // Computing from the later of both prevents a second run if the alarm fired early.
    const nextRun = computeNextRun(record, Math.max(now, record.nextRun ?? 0));
    await patchShortcut(id, { nextRun });
    if (nextRun) await arm(id, nextRun);
    rearmFailures.delete(id);
  } catch (error) {
    const attempts = (rearmFailures.get(id) ?? 0) + 1;
    rearmFailures.set(id, attempts);
    if (attempts < MAX_REARM_ATTEMPTS) {
      await globalThis.browser.alarms.create(RETRY_PREFIX + id, { delayInMinutes: 1 });
    }
    if (attempts > 1) {
      await notify({ title: "Could not reschedule a task", message: taskName(record) });
    }
    console.warn("Re-arming a task failed:", error?.message);
  }
}

export async function handleAlarm(alarm) {
  if (alarm.name.startsWith(RETRY_PREFIX)) {
    await lock(() => advanceAndArm(alarm.name.slice(RETRY_PREFIX.length), true));
    return;
  }
  if (!alarm.name.startsWith(TASK_PREFIX)) return;
  const id = alarm.name.slice(TASK_PREFIX.length);
  const record = await lock(async () => {
    const found = await getShortcut(id);
    if (!found || !isScheduled(found) || !found.nextRun) return null;
    // A stale alarm from before an edit must not run the task early.
    if (found.nextRun > Date.now() + 60_000) {
      await arm(id, found.nextRun);
      return null;
    }
    await advanceAndArm(id);
    return found;
  });
  if (record) await runScheduled(record, { trigger: "schedule" }).catch(() => {});
}

async function waitForLoad(tabId, expectBlank) {
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const tab = await globalThis.browser.tabs.get(tabId);
    // A new tab can report "complete" on about:blank before the real load starts.
    if (tab.status === "complete" && (expectBlank || tab.url !== "about:blank")) return;
    await sleep(250);
  }
  throw new Error("The start page did not finish loading within 30 seconds.");
}

async function openRunWindow(url) {
  const window = await globalThis.browser.windows.create({ url: url || "about:blank" });
  await globalThis.browser.windows.update(window.id, { focused: true }).catch(() => {});
  const tabId = window.tabs[0].id;
  await waitForLoad(tabId, !url);
  if (url) await sleep(SETTLE_MS);
  return tabId;
}

/**
 * Opens a window and starts the agent. Resolves once the agent has been started, with
 * {tabId, done}. Rejects when the window cannot be prepared (the failure is logged).
 */
async function launch(record, { trigger, skipPermissions, url, signal, remote }) {
  if (!runAgentTask) throw new Error("Automations are not initialised.");
  if (running.has(record.id)) throw new Error("A previous run of this task is still in progress.");
  running.add(record.id);
  const startedAt = Date.now();
  const name = taskName(record);
  const startUrl = url ?? record.url ?? "";
  const label = trigger === "schedule" ? "Scheduled task" : trigger === "test" ? "Test run" : "Shortcut";
  const prompt = `[${label}: ${name}]\n\n${record.prompt}`;
  let log = null;
  let tabId;

  const finish = async (status, extra) => {
    const duration = Date.now() - startedAt;
    if (log) await updateLog(log.id, { status, duration, ...extra });
    if (status === "failed") {
      await notify({ title: `${label} failed`, message: `${name}: ${extra.error}`, tabId });
    } else if (duration > LONG_RUN_MS) {
      await notify({ title: `${label} finished`, message: name, tabId });
    }
  };

  try {
    log = await addLog({ taskId: record.id, taskName: name, trigger, prompt, url: startUrl });
    tabId = await openRunWindow(startUrl);
    if (signal?.aborted) throw new Error("Cancelled before the agent started.");
  } catch (error) {
    running.delete(record.id);
    await finish("failed", { error: String(error?.message ?? error) });
    throw error;
  }

  const done = (async () => {
    try {
      const result = await runAgentTask({
        prompt,
        tabId,
        model: record.model || undefined,
        skipPermissions: skipPermissions === true,
        title: name,
        unattended: trigger === "schedule",
        ...(remote && { remote: true }),
      });
      const messages = compactMessages(result?.messages);
      if (result?.status === "completed") await finish("completed", { messages });
      else await finish("failed", { messages, error: result?.error ? String(result.error) : `The run was ${result?.status ?? "not completed"}.` });
    } catch (error) {
      await finish("failed", { error: String(error?.message ?? error) });
    } finally {
      running.delete(record.id);
    }
  })();
  return { tabId, done };
}

export async function runScheduled(record, { trigger }) {
  try {
    await recordUsage(record.id);
    const { done } = await launch(record, { trigger, skipPermissions: record.skipPermissions === true });
    await done;
  } catch (error) {
    if (running.has(record.id)) {
      await addLog({
        taskId: record.id, taskName: taskName(record), trigger, prompt: record.prompt,
        url: record.url ?? "", status: "failed", error: error.message,
      });
      await notify({ title: "Task skipped", message: `${taskName(record)}: ${error.message}` });
    }
    throw error;
  }
}

/** Starts a test run without touching the schedule. Returns immediately. */
export async function testRun(id) {
  const record = await getShortcut(id);
  if (!record) throw new Error("That shortcut no longer exists.");
  if (running.has(id)) throw new Error("This task is already running.");
  launch(record, { trigger: "test", skipPermissions: record.skipPermissions === true }).catch(() => {});
}

/** Used by the shortcuts_execute tool, after the user confirmed. */
export async function startShortcutRun(record, options) {
  const { tabId } = await launch(record, { trigger: "shortcut", ...options });
  await recordUsage(record.id);
  return { tabId };
}

export async function initScheduler(dependencies) {
  runAgentTask = dependencies.runAgentTask;
  const api = globalThis.browser;
  api.alarms.onAlarm.addListener((alarm) => {
    handleAlarm(alarm).catch((error) => console.warn("Alarm handling failed:", error?.message));
  });
  let timer = null;
  const resync = () => {
    clearTimeout(timer);
    timer = setTimeout(() => syncAlarms().catch((e) => console.warn("Alarm sync failed:", e?.message)), 100);
  };
  api.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[STORAGE_KEY]) resync();
  });
  // The persistent background starts with the browser (and after install or update),
  // which is when alarms have to be created again.
  await failInterrupted();
  await syncAlarms();
}
