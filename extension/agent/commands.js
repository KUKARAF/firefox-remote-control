// SPDX-License-Identifier: AGPL-3.0-or-later
// Slash-command expansion and the permission mode that goes with a run.

const COMMAND = /^\/([A-Za-z0-9_-]+)(?=\s|$)/;

/**
 * Expands a leading /command. `shortcut` is only returned when that shortcut's
 * prompt really replaced the command, so its overrides (model, skipPermissions)
 * can never apply to text that was sent as typed.
 */
export async function resolveCommand(input, { getShortcut, expandCommand }) {
  const text = String(input ?? "").trim();
  const match = COMMAND.exec(text);
  let expanded = text;
  try {
    expanded = (await expandCommand(text)) ?? text;
  } catch {
    return { text, shortcut: null };
  }
  if (!match || expanded === text) return { text: expanded, shortcut: null };
  const record = await Promise.resolve(getShortcut(match[1])).catch(() => null);
  const used = record?.prompt &&
    record.command?.toLowerCase() === match[1].toLowerCase() &&
    (expanded === record.prompt || expanded.startsWith(`${record.prompt}\n\n`));
  return { text: expanded, shortcut: used ? record : null };
}

/** A one-off override for a command typed in the chat. */
export function commandMode(shortcut) {
  return shortcut?.skipPermissions === true ? "no_prompts" : undefined;
}

/** Tasks ask unless that task explicitly opted in; the chat's mode is never inherited. */
export function taskMode(skipPermissions) {
  return skipPermissions === true ? "no_prompts" : "confirm_each";
}
