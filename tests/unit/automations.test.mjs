// SPDX-License-Identifier: AGPL-3.0-or-later
process.env.TZ = "Europe/Warsaw"; // must precede any Date use

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import { computeNextRun, scheduleError } from "../../extension/automations/schedule-time.js";
import * as shortcuts from "../../extension/automations/shortcuts.js";
import { pruneLogs, compactMessages, taskStats, MAX_PER_TASK } from "../../extension/automations/logs.js";
import { buildDraft, describeStep, sanitizeUrl, withInputs } from "../../extension/automations/recorder-draft.js";
import { sanitizeStep } from "../../extension/automations/recorder.js";
import { notificationId, tabIdFromNotification } from "../../extension/automations/notify.js";

const store = {};
globalThis.browser = {
  storage: { local: {
    get: async (key) => (key in store ? { [key]: structuredClone(store[key]) } : {}),
    set: async (patch) => { Object.assign(store, structuredClone(patch)); },
  } },
};
beforeEach(() => { for (const key of Object.keys(store)) delete store[key]; });

const local = (...a) => new Date(a[0], a[1] - 1, a[2], a[3] ?? 0, a[4] ?? 0).getTime();
const next = (schedule, after) => new Date(computeNextRun(schedule, after));
const parts = (d) => [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()];

test("once only runs in the future; none never runs", () => {
  const s = { repeatType: "once", specificDate: "2026-12-01", specificTime: "08:30" };
  assert.deepEqual(parts(next(s, local(2026, 11, 27))), [2026, 12, 1, 8, 30]);
  assert.equal(computeNextRun(s, local(2026, 12, 1, 8, 30)), null);
  assert.equal(computeNextRun({ repeatType: "none" }), null);
});

test("daily and weekly are strictly after the reference time", () => {
  const daily = { repeatType: "daily", specificTime: "09:00" };
  assert.deepEqual(parts(next(daily, local(2026, 11, 27, 8))), [2026, 11, 27, 9, 0]);
  assert.deepEqual(parts(next(daily, local(2026, 11, 27, 9))), [2026, 11, 28, 9, 0]);
  assert.deepEqual(parts(next(daily, local(2026, 12, 31, 10))), [2027, 1, 1, 9, 0]);
  const sunday = { repeatType: "weekly", specificTime: "09:00", dayOfWeek: 0 };
  assert.deepEqual(parts(next(sunday, local(2026, 11, 27))), [2026, 11, 29, 9, 0]);
  assert.deepEqual(parts(next(sunday, local(2026, 11, 29, 9))), [2026, 12, 6, 9, 0]);
});

test("monthly clamps to the end of short months without drifting", () => {
  const s = { repeatType: "monthly", specificTime: "10:00", dayOfMonth: 31 };
  assert.deepEqual(parts(next(s, local(2027, 1, 31, 10))), [2027, 2, 28, 10, 0]);
  assert.deepEqual(parts(next(s, local(2027, 2, 28, 10))), [2027, 3, 31, 10, 0]);
  assert.deepEqual(parts(next(s, local(2028, 2, 1))), [2028, 2, 29, 10, 0]);
  assert.deepEqual(parts(next(s, local(2026, 12, 31, 11))), [2027, 1, 31, 10, 0]);
});

test("annually handles 29 February", () => {
  const s = { repeatType: "annually", specificTime: "12:00", monthAndDay: "2-29" };
  assert.deepEqual(parts(next(s, local(2026, 3, 1))), [2027, 2, 28, 12, 0]);
  assert.deepEqual(parts(next(s, local(2027, 3, 1))), [2028, 2, 29, 12, 0]);
});

test("daily keeps wall-clock time across DST changes", () => {
  const s = { repeatType: "daily", specificTime: "09:00" };
  const before = local(2027, 3, 27, 9);
  const after = computeNextRun(s, before);
  assert.deepEqual(parts(new Date(after)), [2027, 3, 28, 9, 0]);
  assert.equal(after - before, 23 * 3600_000);
});

test("a skipped time moves later and a repeated time runs once", () => {
  const spring = { repeatType: "daily", specificTime: "02:30" };
  assert.deepEqual(parts(next(spring, local(2027, 3, 27, 3))), [2027, 3, 28, 3, 30]);
  assert.deepEqual(parts(next(spring, local(2027, 3, 28, 3, 30))), [2027, 3, 29, 2, 30]);
  // 31 October 2027: 02:30 happens twice in Warsaw.
  const first = computeNextRun(spring, local(2027, 10, 31, 0));
  const following = computeNextRun(spring, first);
  assert.deepEqual(parts(new Date(following)), [2027, 11, 1, 2, 30]);
  assert.deepEqual(parts(next(spring, first + 3600_000)), [2027, 11, 1, 2, 30]);
});

test("invalid schedules are reported", () => {
  assert.ok(scheduleError({ repeatType: "daily", specificTime: "25:00" }));
  assert.ok(scheduleError({ repeatType: "once", specificTime: "10:00", specificDate: "2027-02-30" }));
  assert.ok(scheduleError({ repeatType: "weekly", specificTime: "10:00", dayOfWeek: 7 }));
  assert.ok(scheduleError({ repeatType: "annually", specificTime: "10:00", monthAndDay: "4-31" }));
  assert.ok(scheduleError({ repeatType: "hourly" }));
});

test("save validates, keeps permission checks by default and rejects duplicates", async () => {
  const saved = await shortcuts.saveShortcut({ command: "/news", prompt: "Read the news" });
  assert.equal(saved.command, "news");
  assert.equal(saved.skipPermissions, false);
  assert.equal(saved.nextRun, null);
  await assert.rejects(shortcuts.saveShortcut({ command: "NEWS", prompt: "x" }), /already in use/);
  await assert.rejects(shortcuts.saveShortcut({ command: "compact", prompt: "x" }), /reserved/);
  await assert.rejects(shortcuts.saveShortcut({ prompt: "x", url: "javascript:alert(1)" }), /http/);
  await assert.rejects(shortcuts.saveShortcut({ prompt: " " }), /empty/);
  const edited = await shortcuts.saveShortcut({ id: saved.id, repeatType: "daily", specificTime: "07:00" });
  assert.equal(edited.prompt, "Read the news");
  assert.ok(edited.nextRun > Date.now());
  await shortcuts.recordUsage(saved.id);
  assert.equal((await shortcuts.getShortcut("/news")).usageCount, 1);
  assert.equal(await shortcuts.deleteShortcut(saved.id), true);
  assert.equal(await shortcuts.getShortcut("news"), null);
});

test("concurrent saves do not lose records", async () => {
  await Promise.all([1, 2, 3, 4].map((n) => shortcuts.saveShortcut({ prompt: `p${n}` })));
  assert.equal((await shortcuts.listShortcuts()).length, 4);
});

test("export and import: new ids, no permission opt-in, schedules disabled, duplicates rejected", async () => {
  const original = await shortcuts.saveShortcut({
    command: "daily-report", prompt: "Report", skipPermissions: true,
    repeatType: "daily", specificTime: "06:00",
  });
  const json = await shortcuts.exportShortcuts();
  assert.ok(!json.includes("skipPermissions"));
  const again = await shortcuts.importShortcuts(json);
  assert.equal(again.imported, 0);
  assert.match(again.rejected[0].reason, /Duplicate/);

  await shortcuts.deleteShortcut(original.id);
  const crafted = JSON.parse(json);
  crafted.shortcuts[0].skipPermissions = true;
  crafted.shortcuts[0].id = original.id;
  crafted.shortcuts.push({ ...crafted.shortcuts[0] }, { command: "bad command", prompt: "x" }, null);
  const result = await shortcuts.importShortcuts(JSON.stringify(crafted));
  assert.equal(result.imported, 1);
  assert.equal(result.rejected.length, 3);
  const [record] = await shortcuts.listShortcuts();
  assert.notEqual(record.id, original.id);
  assert.equal(record.skipPermissions, false);
  assert.equal(record.enabled, false);
  assert.equal(record.nextRun, null);
  await assert.rejects(shortcuts.importShortcuts("{"), /valid JSON/);
  await assert.rejects(shortcuts.importShortcuts("{}"), /No shortcuts/);
});

test("command expansion", async () => {
  const saved = await shortcuts.saveShortcut({ command: "sum", prompt: "Summarise this page." });
  assert.equal(await shortcuts.expandCommand("/sum"), "Summarise this page.");
  assert.equal(await shortcuts.expandCommand("/SUM in French"), "Summarise this page.\n\nin French");
  assert.equal(await shortcuts.expandCommand(`[[shortcut:${saved.id}:sum]] briefly`), "Summarise this page.\n\nbriefly");
  for (const text of ["/summary", "/sum/x", "say /sum", "/unknown", "/compact", ""]) {
    assert.equal(await shortcuts.expandCommand(text), text);
  }
});

test("log retention, compaction and stats", () => {
  const now = Date.now();
  const logs = Array.from({ length: 60 }, (_, i) => ({ taskId: "a", timestamp: now - i, status: "completed", duration: 10 }));
  logs.push({ taskId: "b", timestamp: now - 31 * 86400_000, status: "failed" });
  const pruned = pruneLogs(logs, now);
  assert.equal(pruned.length, MAX_PER_TASK);
  assert.equal(taskStats(pruned, "a").successful, MAX_PER_TASK);
  assert.equal(taskStats(pruned, "a").averageDuration, 10);
  const text = JSON.stringify(compactMessages([{ role: "tool", content: [{ data: "A".repeat(5000) }, { url: "data:image/png;base64,AA" }] }]));
  assert.ok(text.length < 200);
});

test("sensitive fields are recognised and their values dropped", () => {
  const rules = globalThis.__rcRecorderRules;
  const sensitive = [
    { type: "password" }, { type: "hidden" }, { type: "text", autocomplete: "one-time-code" },
    { autocomplete: "section-a billing cc-number" }, { name: "cardNumber" }, { id: "cvv2" },
    { placeholder: "Security code" }, { label: "PIN" }, { name: "user_password" },
    { ariaLabel: "Verification code" }, { maxLength: 1, inputMode: "numeric" },
  ];
  for (const d of sensitive) assert.equal(rules.isSensitiveDescriptor(d), true, JSON.stringify(d));
  for (const d of [{ type: "text", name: "search" }, { label: "Shipping address" }, { name: "pinned_filter" }]) {
    assert.equal(rules.isSensitiveDescriptor(d), false, JSON.stringify(d));
  }
  for (const v of ["4111 1111 1111 1111", "123-45-6789", "492817", "PL61 1090 1014 0000 0712 1981 2874"]) {
    assert.equal(rules.looksSensitiveValue(v), true, v);
  }
  assert.equal(rules.looksSensitiveValue("two tickets to Gdansk on 12 May"), false);

  for (const raw of [
    { action: "type", url: "https://x.test/", value: "hunter2", element: { tag: "input", type: "password" } },
    { action: "type", url: "https://x.test/", value: "hunter2", element: { tag: "input", type: "text", sensitive: true } },
    { action: "type", url: "https://x.test/", value: "4111111111111111", element: { tag: "input", name: "q" } },
  ]) {
    const step = sanitizeStep(raw);
    assert.equal(step.value, null);
    assert.equal(step.redacted, true);
    assert.ok(!JSON.stringify(step).includes(raw.value));
    assert.match(describeStep(step), /not recorded/);
  }
  assert.equal(sanitizeStep({ action: "evil" }), null);
});

test("URLs lose secrets", () => {
  const url = sanitizeUrl("https://u:p@x.test/reset/abcdef0123456789abcdef0123456789abcd?q=shoes&token=abc#access_token=zz");
  assert.equal(url, "https://x.test/reset/REDACTED?q=shoes&token=REDACTED");
  assert.equal(sanitizeUrl("about:newtab"), "about:");
});

const steps = [
  { action: "navigate", url: "https://www.shop.test/" },
  { action: "type", value: "socks", element: { tag: "input", label: "Search" }, narration: "any colour" },
  { action: "click", element: { tag: "button", text: "Go" } },
];

test("recording drafts: rules without configuration or on model failure", async () => {
  const plain = await buildDraft(steps, "", { litellmUrl: "" }, () => { throw new Error("must not be called"); });
  assert.equal(plain.source, "rules");
  assert.match(plain.prompt, /2\. Enter "socks" into the field "Search"/);
  assert.match(plain.prompt, /Note: any colour/);
  const settings = { litellmUrl: "https://llm.test/v1/", model: "m", litellmKey: "k" };
  const failed = await buildDraft(steps, "", settings, async () => ({ ok: false, status: 500 }));
  assert.equal(failed.source, "rules");
  assert.match(failed.warning, /500/);
  const insecure = await buildDraft(steps, "", { litellmUrl: "http://llm.test", model: "m" }, () => { throw new Error("no"); });
  assert.equal(insecure.warning, undefined);
});

test("recording drafts: model reply", async () => {
  let requested;
  const reply = { title: "Buy socks", command: "Buy Socks!", prompt: "Search for the item.", inputs: [{ name: "item", description: "what" }] };
  const draft = await buildDraft(steps, "", { litellmUrl: "https://llm.test/v1/", model: "m" }, async (url) => {
    requested = url;
    return { ok: true, json: async () => ({ choices: [{ message: { content: "```json\n" + JSON.stringify(reply) + "\n```" } }] }) };
  });
  assert.equal(requested, "https://llm.test/v1/chat/completions");
  assert.equal(draft.command, "buy-socks");
  assert.equal(draft.prompt, withInputs(reply.prompt, reply.inputs));
});

test("notification ids carry the tab id", () => {
  assert.equal(tabIdFromNotification(notificationId(42)), 42);
  assert.equal(tabIdFromNotification(notificationId(undefined)), null);
});
