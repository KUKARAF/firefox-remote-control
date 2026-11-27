// SPDX-License-Identifier: AGPL-3.0-or-later
// Makes invisible and direction-changing characters visible in untrusted strings.

const HIDDEN = /[\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2028\u2029\u2065\u3164\uFE00-\uFE0F\uFFA0\uFFF0-\uFFF8\u{E0000}-\u{E0FFF}\p{Cs}]/gu;

function marker(ch) {
  return `[U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}]`;
}

/**
 * Returns `value` as text that is safe to show in a security prompt.
 * With `multiline`, newlines and tabs are kept. Truncation is always announced.
 */
export function neutralize(value, { multiline = false, max = Infinity } = {}) {
  let text = String(value ?? "");
  let omitted = 0;
  if (text.length > max) {
    omitted = text.length - max;
    text = text.slice(0, max);
  }
  text = text.replace(HIDDEN, (ch) => {
    if (multiline && (ch === "\n" || ch === "\t")) return ch;
    return marker(ch);
  });
  return omitted ? `${text} […${omitted} more characters not shown]` : text;
}
