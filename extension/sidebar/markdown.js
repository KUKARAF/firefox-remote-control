// SPDX-License-Identifier: AGPL-3.0-or-later
// Small Markdown renderer for untrusted model output. It only creates a fixed set
// of elements and text nodes: no HTML parsing, no images, no remote loads.

const MAX_DEPTH = 6;
const LINK_SCAN = 2000;

export function safeUrl(raw) {
  try {
    const url = new URL(String(raw).trim());
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function el(doc, tag, text) {
  const node = doc.createElement(tag);
  if (text !== undefined) node.appendChild(doc.createTextNode(text));
  return node;
}

function link(doc, href) {
  const a = doc.createElement("a");
  a.setAttribute("href", href);
  a.setAttribute("title", href);
  a.setAttribute("target", "_blank");
  a.setAttribute("rel", "noopener noreferrer");
  return a;
}

/** Parses "[label](url)" starting at `start`; bounded so hostile input stays cheap. */
function matchLink(text, start) {
  let depth = 0;
  let close = -1;
  for (let i = start; i < Math.min(text.length, start + LINK_SCAN); i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "[") depth++;
    else if (text[i] === "]" && --depth === 0) { close = i; break; }
  }
  if (close < 0 || text[close + 1] !== "(") return null;
  let parens = 0;
  for (let i = close + 1; i < Math.min(text.length, close + 1 + LINK_SCAN); i++) {
    if (text[i] === "(") parens++;
    else if (text[i] === ")" && --parens === 0) {
      const target = text.slice(close + 2, i).trim().split(/\s/)[0].replace(/^<|>$/g, "");
      return { label: text.slice(start + 1, close), target, end: i + 1 };
    }
  }
  return null;
}

const isSpace = (c) => c === undefined || /\s/.test(c);
const isWord = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const EMPHASIS = [["**", "strong"], ["__", "strong"], ["~~", "del"], ["*", "em"], ["_", "em"]];

export function renderInline(doc, parent, text, depth = 0) {
  let buffer = "";
  const noCloser = new Set();
  const flush = () => {
    if (buffer) parent.appendChild(doc.createTextNode(buffer));
    buffer = "";
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\" && i + 1 < text.length && /[!-/:-@[-`{-~]/.test(text[i + 1])) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }
    if (c === "\n") {
      flush();
      parent.appendChild(doc.createElement("br"));
      i++;
      continue;
    }
    if (c === "`") {
      let n = 1;
      while (text[i + n] === "`") n++;
      const fence = "`".repeat(n);
      const end = noCloser.has(fence) ? -1 : text.indexOf(fence, i + n);
      if (end > 0) {
        flush();
        parent.appendChild(el(doc, "code", text.slice(i + n, end).replace(/^ (.*) $/s, "$1")));
        i = end + n;
      } else {
        noCloser.add(fence);
        buffer += fence;
        i += n;
      }
      continue;
    }
    if (depth < MAX_DEPTH && (c === "[" || (c === "!" && text[i + 1] === "["))) {
      const image = c === "!";
      const found = matchLink(text, image ? i + 1 : i);
      if (found) {
        flush();
        const href = safeUrl(found.target);
        if (href) {
          const a = link(doc, href);
          // Images become plain links: loading them could leak data to a server.
          if (image) a.appendChild(doc.createTextNode(`image: ${found.label || href}`));
          else renderInline(doc, a, found.label || href, MAX_DEPTH);
          parent.appendChild(a);
        } else renderInline(doc, parent, found.label, depth + 1);
        i = found.end;
        continue;
      }
    }
    if (c === "h" && depth < MAX_DEPTH && !isWord(text[i - 1])) {
      const rest = /^https?:\/\/[^\s<>"'`]+/.exec(text.slice(i, i + LINK_SCAN));
      if (rest) {
        const raw = rest[0].replace(/[.,;:!?)\]*_~]+$/, "");
        const href = safeUrl(raw);
        if (href) {
          flush();
          const a = link(doc, href);
          a.appendChild(doc.createTextNode(raw));
          parent.appendChild(a);
          i += raw.length;
          continue;
        }
      }
    }
    if (depth < MAX_DEPTH && (c === "*" || c === "_" || c === "~")) {
      let matched = false;
      for (const [mark, tag] of EMPHASIS) {
        if (!text.startsWith(mark, i) || noCloser.has(mark) || isSpace(text[i + mark.length])) continue;
        if (mark[0] === "_" && isWord(text[i - 1])) continue;
        let end = text.indexOf(mark, i + mark.length + 1);
        if (end < 0) { noCloser.add(mark); continue; }
        let tries = 0;
        while (end >= 0 && tries++ < 20 && (isSpace(text[end - 1]) || (mark[0] === "_" && isWord(text[end + mark.length])))) {
          end = text.indexOf(mark, end + 1);
        }
        if (end < 0 || tries > 20) continue;
        flush();
        const node = doc.createElement(tag);
        renderInline(doc, node, text.slice(i + mark.length, end), depth + 1);
        parent.appendChild(node);
        i = end + mark.length;
        matched = true;
        break;
      }
      if (matched) continue;
    }
    buffer += c;
    i++;
  }
  flush();
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*)$/;
const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(?:\s+|$)(.*)$/;

function tableCells(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function isTableStart(lines, i) {
  if (!lines[i].includes("|") || i + 1 >= lines.length || !lines[i + 1].includes("-")) return false;
  return tableCells(lines[i + 1]).every((c) => /^:?-+:?$/.test(c));
}

const startsBlock = (lines, i) =>
  FENCE.test(lines[i]) || HEADING.test(lines[i]) || RULE.test(lines[i]) || QUOTE.test(lines[i]) ||
  ITEM.test(lines[i]) || isTableStart(lines, i);

function renderBlocks(doc, parent, lines, depth) {
  if (depth > MAX_DEPTH) {
    parent.appendChild(doc.createTextNode(lines.join("\n")));
    return;
  }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (!line.trim()) { i++; continue; }
    if ((m = FENCE.exec(line))) {
      const fence = m[1];
      const body = [];
      i++;
      while (i < lines.length) {
        const t = lines[i].trim();
        if (t.startsWith(fence) && t === fence[0].repeat(t.length)) { i++; break; }
        body.push(lines[i++]);
      }
      const pre = doc.createElement("pre");
      pre.appendChild(el(doc, "code", body.join("\n")));
      parent.appendChild(pre);
    } else if ((m = HEADING.exec(line))) {
      const h = doc.createElement(`h${m[1].length}`);
      renderInline(doc, h, m[2].trim());
      parent.appendChild(h);
      i++;
    } else if (RULE.test(line)) {
      parent.appendChild(doc.createElement("hr"));
      i++;
    } else if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(/^ {0,3}> ?/, ""));
      const quote = doc.createElement("blockquote");
      renderBlocks(doc, quote, body, depth + 1);
      parent.appendChild(quote);
    } else if (isTableStart(lines, i)) {
      const wrap = doc.createElement("div");
      wrap.setAttribute("class", "table-wrap");
      const table = doc.createElement("table");
      const row = (cells, tag) => {
        const tr = doc.createElement("tr");
        for (const cell of cells) {
          const td = doc.createElement(tag);
          renderInline(doc, td, cell);
          tr.appendChild(td);
        }
        table.appendChild(tr);
      };
      row(tableCells(line), "th");
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) row(tableCells(lines[i++]), "td");
      wrap.appendChild(table);
      parent.appendChild(wrap);
    } else if ((m = ITEM.exec(line))) {
      const indent = m[1].length;
      const ordered = /\d/.test(m[2]);
      const list = doc.createElement(ordered ? "ol" : "ul");
      if (ordered && parseInt(m[2], 10) !== 1) list.setAttribute("start", String(parseInt(m[2], 10)));
      while (i < lines.length) {
        const item = ITEM.exec(lines[i]);
        if (!item || item[1].length !== indent || /\d/.test(item[2]) !== ordered) break;
        const body = [];
        i++;
        while (i < lines.length) {
          const spaces = lines[i].length - lines[i].trimStart().length;
          if (!lines[i].trim()) {
            const next = lines[i + 1];
            if (next === undefined || next.length - next.trimStart().length <= indent) break;
          } else if (spaces <= indent) break;
          body.push(lines[i].slice(Math.min(spaces, indent + 2)));
          i++;
        }
        const li = doc.createElement("li");
        renderInline(doc, li, item[3]);
        if (body.length) renderBlocks(doc, li, body, depth + 1);
        list.appendChild(li);
        if (i < lines.length && !lines[i].trim() && ITEM.exec(lines[i + 1] || "")?.[1].length === indent) i++;
      }
      parent.appendChild(list);
    } else {
      const body = [lines[i++]];
      while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) body.push(lines[i++]);
      const p = doc.createElement("p");
      renderInline(doc, p, body.join("\n"));
      parent.appendChild(p);
    }
  }
}

/** Replaces the children of `target` with the rendering of `source`. */
export function renderMarkdown(source, target, doc = target.ownerDocument) {
  const fragment = doc.createDocumentFragment();
  renderBlocks(doc, fragment, String(source ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), 0);
  target.textContent = "";
  target.appendChild(fragment);
}
