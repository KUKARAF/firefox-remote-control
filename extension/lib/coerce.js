// SPDX-License-Identifier: AGPL-3.0-or-later
// Lenient argument coercion against the small JSON Schema subset used in schemas.json.
import { ToolError } from "./errors.js";

const NUMERIC = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function fail(path, expected) {
  throw new ToolError(`Invalid argument "${path}": expected ${expected}.`, "args.invalid");
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function coerceValue(schema, value, path) {
  const type = schema?.type;
  if (type === undefined || Array.isArray(type)) {
    if (Array.isArray(type) && !type.includes(Array.isArray(value) ? "array" : typeof value)) {
      fail(path, type.join(" or "));
    }
    return value;
  }
  let v = value;
  if (type === "number" || type === "integer") {
    if (typeof v === "string" && NUMERIC.test(v)) v = Number(v);
    if (typeof v !== "number" || !Number.isFinite(v)) fail(path, "a number");
    if (type === "integer" && !Number.isInteger(v)) fail(path, "an integer");
  } else if (type === "boolean") {
    if (v === "true") v = true;
    else if (v === "false") v = false;
    if (typeof v !== "boolean") fail(path, "true or false");
  } else if (type === "string") {
    if (typeof v !== "string") fail(path, "a string");
  } else if (type === "array") {
    if (typeof v === "string") v = parseJson(v);
    if (!Array.isArray(v)) fail(path, "an array");
    v = v.map((item, i) => coerceValue(schema.items, item, `${path}[${i}]`));
  } else if (type === "object") {
    if (typeof v === "string") v = parseJson(v);
    if (!isPlainObject(v)) fail(path, "an object");
    if (schema.properties) v = coerceObject(schema, v, `${path}.`);
  }
  if (schema.enum && !schema.enum.includes(v)) fail(path, `one of ${schema.enum.join(", ")}`);
  return v;
}

function coerceObject(schema, input, prefix) {
  const props = schema.properties ?? {};
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === null || value === undefined || key === "__proto__") continue;
    out[key] = Object.hasOwn(props, key) ? coerceValue(props[key], value, prefix + key) : value;
  }
  const missing = (schema.required ?? []).filter((k) => !Object.hasOwn(out, k));
  if (missing.length) {
    throw new ToolError(`Missing required argument(s): ${missing.map((k) => prefix + k).join(", ")}.`, "args.invalid");
  }
  return out;
}

/** Returns a coerced copy of `args`; throws ToolError("args.invalid"). */
export function coerceArgs(schema, args) {
  const input = args ?? {};
  if (!isPlainObject(input)) fail("arguments", "an object");
  return coerceObject(schema, input, "");
}
