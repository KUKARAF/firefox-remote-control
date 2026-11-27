// SPDX-License-Identifier: AGPL-3.0-or-later
// Small helpers over storage.local. Nothing here touches `browser` at import time.

/** Returns a function that runs async callbacks one at a time, in call order. */
export function createLock() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}

export async function readKey(key, fallback) {
  const data = await globalThis.browser.storage.local.get(key);
  return data?.[key] ?? fallback;
}

export async function writeKey(key, value) {
  await globalThis.browser.storage.local.set({ [key]: value });
}
