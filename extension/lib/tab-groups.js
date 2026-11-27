// SPDX-License-Identifier: AGPL-3.0-or-later
// Session tab scoping. The registry kept here (persisted in storage.local) decides which
// tabs an agent session may touch; Firefox tab groups mirror it and let the user change
// it by dragging tabs in or out. `browser` is only touched inside functions.
import { ToolError } from "./errors.js";

const STORE_KEY = "tabGroupRegistry";
const LIVE_KEY = "tabGroupRegistryLive";
const COLORS = ["blue", "cyan", "green", "orange", "red", "pink", "purple", "grey"];
const STATUS_PREFIX = { working: "● ", waiting: "? ", done: "✓ ", idle: "" };
const NO_GROUP = -1;

export function createTabGroups(getBrowser = () => globalThis.browser) {
  const sessions = new Map(); // sessionId -> {name, color, status, groupId, tabIds:Set, unmirrored:Set}
  const listeners = new Set();
  let colorCounter = 0;
  let loaded = null;
  let listening = false;
  let queue = Promise.resolve();

  /** All reads of browser state and all mutations run one at a time. */
  function locked(fn) {
    const run = queue.then(() => ready()).then(fn);
    queue = run.catch(() => {});
    return run;
  }

  function ready() {
    loaded ??= load();
    return loaded;
  }

  async function load() {
    const browser = getBrowser();
    // Tab ids are only meaningful within one browser run. storage.session is emptied when
    // the browser (or the extension) restarts, so without the marker stored memberships
    // could point at unrelated tabs and are discarded.
    let live = false;
    try {
      live = !!(await browser.storage.session.get(LIVE_KEY))[LIVE_KEY];
      await browser.storage.session.set({ [LIVE_KEY]: true });
    } catch {
      live = false;
    }
    const stored = (await browser.storage.local.get(STORE_KEY))[STORE_KEY];
    colorCounter = stored?.colorCounter ?? 0;
    if (live) {
      for (const [id, r] of Object.entries(stored?.sessions ?? {})) {
        sessions.set(id, { ...r, tabIds: new Set(r.tabIds), unmirrored: new Set(r.unmirrored) });
      }
    } else if (stored) {
      await persist();
    }
  }

  async function persist() {
    const out = {};
    for (const [id, r] of sessions) {
      out[id] = { ...r, tabIds: [...r.tabIds], unmirrored: [...r.unmirrored] };
    }
    await getBrowser().storage.local.set({ [STORE_KEY]: { sessions: out, colorCounter } });
  }

  function emit(sessionId) {
    const ids = tabIds(sessionId);
    for (const fn of listeners) {
      try {
        fn(sessionId, ids);
      } catch (e) {
        console.error("tab group listener failed", e);
      }
    }
  }

  function newRecord(sessionId, name) {
    const color = sessionId.startsWith("chat-") ? "orange" : COLORS[colorCounter++ % COLORS.length];
    return { name: name || "Agent", color, status: "idle", groupId: null, tabIds: new Set(), unmirrored: new Set() };
  }

  async function getTab(tabId) {
    try {
      return await getBrowser().tabs.get(tabId);
    } catch {
      return null;
    }
  }

  async function decorate(rec) {
    if (rec.groupId === null) return;
    try {
      await getBrowser().tabGroups?.update(rec.groupId, {
        title: (STATUS_PREFIX[rec.status] ?? "") + rec.name,
        color: rec.color,
      });
    } catch {
      // The visual group is cosmetic; the registry stays authoritative.
    }
  }

  /** Put a member tab into the session's browser group, creating the group if needed. */
  async function mirror(rec, tab) {
    const browser = getBrowser();
    if (typeof browser.tabs.group !== "function") {
      rec.unmirrored.add(tab.id);
      return;
    }
    try {
      if (rec.groupId !== null) {
        try {
          await browser.tabs.group({ groupId: rec.groupId, tabIds: [tab.id] });
          rec.unmirrored.delete(tab.id);
          return;
        } catch {
          // Stale group id. Fall through and create a new group, unless other
          // members still sit in the old one.
          const others = await Promise.all([...rec.tabIds].filter((id) => id !== tab.id).map(getTab));
          if (others.some((t) => t && t.groupId === rec.groupId)) throw new Error("cannot join group");
          rec.groupId = null;
        }
      }
      rec.groupId = await browser.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
      rec.unmirrored.delete(tab.id);
      await decorate(rec);
    } catch (e) {
      console.warn("could not group tab", tab.id, e);
      rec.unmirrored.add(tab.id);
    }
  }

  function forgetTab(rec, tabId) {
    rec.unmirrored.delete(tabId);
    return rec.tabIds.delete(tabId);
  }

  function addMember(sessionId, tabId) {
    const touched = [];
    for (const [id, other] of sessions) {
      if (id !== sessionId && forgetTab(other, tabId)) {
        if (!other.tabIds.size) sessions.delete(id);
        touched.push(id);
      }
    }
    sessions.get(sessionId).tabIds.add(tabId);
    return touched;
  }

  /**
   * Bring one tab's membership in line with the browser: closed tabs and tabs dragged
   * out of a group lose access, tabs dragged into a session's group gain it.
   */
  async function syncTab(tabId, known) {
    const tab = known === undefined ? await getTab(tabId) : known;
    const changed = new Set();
    for (const [id, rec] of sessions) {
      if (!rec.tabIds.has(tabId)) continue;
      const inGroup = tab && rec.groupId !== null && tab.groupId === rec.groupId;
      if (inGroup) rec.unmirrored.delete(tabId);
      else if (!tab || !rec.unmirrored.has(tabId)) {
        forgetTab(rec, tabId);
        changed.add(id);
      }
    }
    if (tab && tab.groupId !== undefined && tab.groupId !== NO_GROUP) {
      for (const [id, rec] of sessions) {
        if (rec.groupId === tab.groupId && !rec.tabIds.has(tabId)) {
          for (const other of addMember(id, tabId)) changed.add(other);
          changed.add(id);
        }
      }
    }
    // A session with no tabs left is over.
    for (const id of changed) {
      if (sessions.get(id) && !sessions.get(id).tabIds.size) sessions.delete(id);
    }
    if (changed.size) {
      await persist();
      changed.forEach(emit);
    }
    return tab;
  }

  async function syncSession(sessionId) {
    const rec = sessions.get(sessionId);
    if (!rec) return null;
    const all = await getBrowser().tabs.query({});
    const byId = new Map(all.map((t) => [t.id, t]));
    const candidates = new Set(rec.tabIds);
    if (rec.groupId !== null) {
      for (const t of all) if (t.groupId === rec.groupId) candidates.add(t.id);
    }
    for (const tabId of candidates) await syncTab(tabId, byId.get(tabId) ?? null);
    return sessions.get(sessionId) ?? null;
  }

  const snapshot = (rec) => ({ groupId: rec.groupId, tabIds: [...rec.tabIds] });

  async function adopt(sessionId, tabId, name) {
    const tab = await getTab(tabId);
    if (!tab) throw new ToolError(`Tab ${tabId} no longer exists.`, "tab.gone");
    let rec = sessions.get(sessionId);
    if (!rec) {
      rec = newRecord(sessionId, name);
      sessions.set(sessionId, rec);
    }
    const alreadyThere = rec.tabIds.has(tabId) && rec.groupId !== null && tab.groupId === rec.groupId;
    const touched = addMember(sessionId, tabId);
    if (!alreadyThere) await mirror(rec, tab);
    await persist();
    touched.forEach(emit);
    emit(sessionId);
    return rec;
  }

  /** The window for a new agent tab: the group's own, else a normal non-private one. */
  async function pickWindow(rec) {
    for (const id of rec?.tabIds ?? []) {
      const tab = await getTab(id);
      if (tab) return tab.windowId;
    }
    const browser = getBrowser();
    const usable = (w) => w && w.type === "normal" && !w.incognito;
    try {
      const last = await browser.windows.getLastFocused();
      if (usable(last)) return last.id;
    } catch {
      // no focused window
    }
    return (await browser.windows.getAll()).find(usable)?.id ?? null;
  }

  async function create(sessionId, name, url) {
    const browser = getBrowser();
    const target = url || "about:blank";
    const windowId = await pickWindow(sessions.get(sessionId));
    let tab;
    if (windowId === null) {
      const win = await browser.windows.create({ url: target, focused: false });
      tab = win.tabs[0];
    } else {
      tab = await browser.tabs.create({ windowId, url: target, active: false });
    }
    await adopt(sessionId, tab.id, name);
    return tab.id;
  }

  function ensureGroup(sessionId, { name, createIfEmpty = false, adoptTabId } = {}) {
    return locked(async () => {
      let rec = await syncSession(sessionId);
      if (!rec && adoptTabId !== undefined) rec = await adopt(sessionId, adoptTabId, name);
      if (!rec && createIfEmpty) {
        await create(sessionId, name);
        rec = sessions.get(sessionId);
      }
      return rec ? snapshot(rec) : null;
    });
  }

  /** Only for explicit user gestures: gives the session access to an existing tab. */
  function adoptTab(sessionId, tabId, name) {
    return locked(async () => {
      await syncSession(sessionId);
      return snapshot(await adopt(sessionId, tabId, name));
    });
  }

  function listTabs(sessionId) {
    return locked(async () => {
      const rec = await syncSession(sessionId);
      if (!rec) return [];
      const tabs = (await Promise.all([...rec.tabIds].map(getTab))).filter(Boolean);
      tabs.sort((a, b) => a.windowId - b.windowId || a.index - b.index);
      return tabs.map((t) => ({ tabId: t.id, title: t.title ?? "", url: t.url ?? "" }));
    });
  }

  function createTab(sessionId, url) {
    return locked(async () => {
      await syncSession(sessionId);
      return create(sessionId, sessions.get(sessionId)?.name, url);
    });
  }

  async function requireMember(sessionId, tabId) {
    await syncTab(tabId);
    const rec = sessions.get(sessionId);
    if (rec?.tabIds.has(tabId)) return rec;
    const valid = (await syncSession(sessionId))?.tabIds;
    const hint = valid?.size
      ? `Tab IDs you can use: ${[...valid].join(", ")}.`
      : "You have no tabs yet: open your group with tabs_context and createIfEmpty: true.";
    throw new ToolError(
      `You cannot use tab ${tabId}; only tabs of this session's own group are open to you. ${hint}`,
      "tab.outside_session");
  }

  function assertMember(sessionId, tabId) {
    return locked(async () => {
      await requireMember(sessionId, tabId);
    });
  }

  function closeTab(sessionId, tabId) {
    return locked(async () => {
      await requireMember(sessionId, tabId);
      await getBrowser().tabs.remove(tabId);
      const rec = sessions.get(sessionId);
      if (rec && forgetTab(rec, tabId)) {
        if (!rec.tabIds.size) sessions.delete(sessionId);
        await persist();
        emit(sessionId);
      }
    });
  }

  // Synchronous views of the registry (accurate once ready() has resolved).
  function sessionForTab(tabId) {
    for (const [id, rec] of sessions) if (rec.tabIds.has(tabId)) return id;
    return null;
  }

  function tabIds(sessionId) {
    return [...(sessions.get(sessionId)?.tabIds ?? [])];
  }

  function setStatus(sessionId, status) {
    return locked(async () => {
      const rec = sessions.get(sessionId);
      if (!rec || !Object.hasOwn(STATUS_PREFIX, status) || rec.status === status) return;
      rec.status = status;
      await decorate(rec);
      await persist();
    });
  }

  function release(sessionId) {
    return locked(async () => {
      const rec = sessions.get(sessionId);
      if (!rec) return;
      sessions.delete(sessionId);
      await persist();
      const grouped = [...rec.tabIds].filter((id) => !rec.unmirrored.has(id));
      if (grouped.length) {
        try {
          await getBrowser().tabs.ungroup?.(grouped);
        } catch {
          // tabs may already be gone
        }
      }
      emit(sessionId);
    });
  }

  function onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  /** Register browser listeners and load the stored registry. Safe to call twice. */
  function init() {
    if (!listening) {
      listening = true;
      const browser = getBrowser();
      // Each handler re-reads current tab state, so late or reordered events are harmless.
      const sync = (tabId) => locked(() => syncTab(tabId)).catch((e) => console.error(e));
      browser.tabs.onUpdated.addListener((tabId, changes) => {
        if (changes.groupId !== undefined) sync(tabId);
      });
      browser.tabs.onCreated.addListener((tab) => sync(tab.id));
      browser.tabs.onRemoved.addListener((tabId) => {
        locked(() => syncTab(tabId, null)).catch((e) => console.error(e));
      });
      browser.tabs.onAttached?.addListener((tabId) => sync(tabId));
    }
    return ready();
  }

  return {
    init, ready, ensureGroup, adoptTab, listTabs, createTab, closeTab, assertMember,
    sessionForTab, tabIds, setStatus, release, onChange,
  };
}

export const tabGroups = createTabGroups();
