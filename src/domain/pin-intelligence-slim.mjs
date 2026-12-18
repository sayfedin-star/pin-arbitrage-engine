/**
 * src/domain/pin-intelligence-slim.mjs
 *
 * Pure metadata slimming, word-boundary text capping, and reaction breakdown helpers
 * extracted from `src/domain/pin-intelligence-meta.mjs` (`< 120 LOC`).
 */

import { parseStrictFiniteNumber as toFiniteNumOrNull } from '../lib/validators.mjs';
import { toSafePrimitiveString } from './normalizers.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, MAX_CANONICAL_ANNOTATIONS } from './pin-intelligence-titles.mjs';

const isForbiddenKey = (k) => k === '__proto__' || k === 'constructor' || k === 'prototype';

function isPlainRecord(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

export function normalizeReactionBreakdownObject(raw) {
  if (!isPlainRecord(raw)) return null;
  const clean = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (isForbiddenKey(k)) continue;
    const n = toFiniteNumOrNull(v);
    if (n !== null && n >= 0) {
      clean[k] = Math.round(n);
      count++;
    }
  }
  return count > 0 ? clean : null;
}

export function sumReactionBreakdown(obj) {
  if (!isPlainRecord(obj)) return 0;
  return Object.entries(obj).reduce((acc, [k, v]) => {
    if (k === 'total' || isForbiddenKey(k)) return acc;
    const n = toFiniteNumOrNull(v);
    return acc + (n !== null && n > 0 ? Math.round(n) : 0);
  }, 0);
}

export function slimVisualObjects(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const label = typeof item === 'string'
      ? item.trim()
      : toSafePrimitiveString(item?.label || item?.name || item?.title).trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label: label.slice(0, 80) });
    if (out.length >= MAX_VISUAL_ANNOTATION_TAGS) break;
  }
  return out.length > 0 ? out : null;
}

export function slimAnnotationsWithLinks(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = toSafePrimitiveString(item.name || item.label).trim().slice(0, 80);
    if (!name || name.length < 2 || /^\[object\s+[^\]]+\]$/i.test(name)) continue;
    const lower = name.toLowerCase();
    if (lower === 'not-given' || lower === 'not given' || lower === 'null' || lower === 'undefined' || seen.has(lower)) continue;
    seen.add(lower);
    const entry = { name };
    const ideaId = toSafePrimitiveString(item.idea_id).trim();
    if (ideaId) entry.idea_id = ideaId.slice(0, 64);
    const url = toSafePrimitiveString(item.url).trim();
    if (url) entry.url = url.slice(0, 240);
    out.push(entry);
    if (out.length >= MAX_CANONICAL_ANNOTATIONS) break;
  }
  return out.length > 0 ? out : null;
}

export function slimSeoRelatedInterests(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const name = item.trim().slice(0, 80);
      if (name) out.push({ name });
    } else if (item && typeof item === 'object') {
      const name = toSafePrimitiveString(item.name || item.label).trim().slice(0, 80);
      if (!name) continue;
      const entry = { name };
      const url = toSafePrimitiveString(item.url).trim();
      if (url) entry.url = url.slice(0, 240);
      out.push(entry);
    }
    if (out.length >= MAX_VISUAL_ANNOTATION_TAGS) break;
  }
  return out.length > 0 ? out : null;
}

export function capTextAtWordBoundary(text, maxLen = 1200) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.length <= maxLen) return trimmed;
  const slice = trimmed.slice(0, maxLen);
  const nextChar = trimmed.charAt(maxLen);
  if (!nextChar || /\s/.test(nextChar)) {
    return `${slice.replace(/[\s,;:\-–—]+$/u, '').trimEnd()}…`;
  }
  let lastWs = -1;
  for (let i = slice.length - 1; i >= 0; i--) {
    if (/\s/.test(slice[i])) {
      lastWs = i;
      break;
    }
  }
  const head = lastWs > 0 ? slice.slice(0, lastWs) : slice;
  return `${head.replace(/[\s,;:\-–—]+$/u, '').trimEnd()}…`;
}

/**
 * L0 Non-Self-Root Provenance SSOT: trims both values and returns `null` if
 * `rawRootPinId` is empty, non-numeric, or strictly equals `pinId`.
 */
export function resolveNonSelfRootPinId(rawRootPinId, pinId) {
  const root = (typeof rawRootPinId === 'string' || typeof rawRootPinId === 'number' || typeof rawRootPinId === 'bigint')
    ? String(rawRootPinId).trim()
    : '';
  if (!root || !/^\d+$/.test(root)) return null;
  const self = (typeof pinId === 'string' || typeof pinId === 'number' || typeof pinId === 'bigint')
    ? String(pinId).trim()
    : '';
  if (self && root === self) return null;
  return root;
}
