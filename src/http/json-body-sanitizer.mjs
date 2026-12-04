/**
 * src/http/json-body-sanitizer.mjs
 *
 * Pure zero-dependency leaf sanitizing parsed HTTP JSON request bodies (`< 55 LOC`).
 * Strips own prototype-pollution keys (`__proto__`, `constructor`, `prototype`) and
 * non-function own coercion-shadowing keys (`toString`, `valueOf`, `toLocaleString`)
 * so hostile objects such as `{"toString":1,"valueOf":1}` become harmless `{}` plain
 * objects (still rejected by scalar validators with 400, never throwing `TypeError:
 * Cannot convert object to primitive value` -> HTTP 500).
 */

const FORBIDDEN_OWN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const COERCION_SHADOW_KEYS = new Set(['toString', 'valueOf', 'toLocaleString']);
const MAX_SANITIZE_DEPTH = 16;

function isBlockedJsonBodyKey(key, value) {
  if (FORBIDDEN_OWN_KEYS.has(key)) return true;
  if (COERCION_SHADOW_KEYS.has(key) && typeof value !== 'function') return true;
  return false;
}

/**
 * Recursively rebuilds plain objects/arrays from parsed JSON request payloads
 * without own prototype or non-function coercion-shadowing properties.
 */
export function sanitizeParsedJsonBody(val, depth = 0) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (val instanceof Date) return val;
  if (depth >= MAX_SANITIZE_DEPTH) return Array.isArray(val) ? [] : {};
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeParsedJsonBody(item, depth + 1));
  }
  const out = {};
  for (const key of Object.keys(val)) {
    const propVal = val[key];
    if (isBlockedJsonBodyKey(key, propVal)) continue;
    out[key] = sanitizeParsedJsonBody(propVal, depth + 1);
  }
  return out;
}
