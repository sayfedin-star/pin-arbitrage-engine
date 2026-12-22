/**
 * src/routes/fleet-dispatch-cooldown.mjs
 *
 * Per-Fastify-instance bounded LRU fleet workflow dispatch cooldown guard (`WeakMap`-scoped
 * to `app.server || app` so independent test `buildApp()` instances never share state)
 * plus strict bounded numeric dispatch input parsers (`max_serp_pins`, `max_catalog_inspect`).
 */

import crypto from 'node:crypto';
import { clampSerpTopN, parseStrictPositiveInt } from '../lib/validators.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';

const DEFAULT_FLEET_DISPATCH_COOLDOWN_MS = 5_000;
const MAX_FLEET_DISPATCH_COOLDOWN_MS = 300_000;
const MAX_COOLDOWN_ENTRIES = 2_000;
const MAX_CATALOG_INSPECT_CAP = 100_000;

let appCooldownStores = new WeakMap();

function readEnvCooldownRaw(env) {
  if (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'PAE_FLEET_DISPATCH_COOLDOWN_MS')) {
    return env.PAE_FLEET_DISPATCH_COOLDOWN_MS;
  }
  return typeof process !== 'undefined' ? process.env?.PAE_FLEET_DISPATCH_COOLDOWN_MS : undefined;
}

function resolveFleetDispatchCooldownMs(env) {
  const raw = readEnvCooldownRaw(env);
  if (raw === undefined || raw === null || raw === '') return DEFAULT_FLEET_DISPATCH_COOLDOWN_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_FLEET_DISPATCH_COOLDOWN_MS;
  if (n <= 0) return 0;
  return Math.min(MAX_FLEET_DISPATCH_COOLDOWN_MS, Math.floor(n));
}

function resolveNowMs(nowMs, env) {
  if (Number.isFinite(nowMs)) return nowMs;
  if (typeof env?.PAE_FLEET_DISPATCH_NOW_FN === 'function') {
    const t = Number(env.PAE_FLEET_DISPATCH_NOW_FN());
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

function getAppCooldownStore(app) {
  const keyObj = (app && typeof app === 'object') ? (app.server || app) : null;
  if (!keyObj) return null;
  let store = appCooldownStores.get(keyObj);
  if (!store) {
    store = new Map();
    appCooldownStores.set(keyObj, store);
  }
  return store;
}

function pruneCooldownStore(store, now) {
  if (store.size < MAX_COOLDOWN_ENTRIES) return;
  for (const [k, entry] of store.entries()) {
    if (!entry.inFlight && entry.expiresAt <= now) store.delete(k);
  }
  while (store.size >= MAX_COOLDOWN_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
}

function normalizeScopeKey(rawScopeKey) {
  const cleaned = String(rawScopeKey || 'default').trim() || 'default';
  if (cleaned.length <= 256) return cleaned;
  const hash = crypto.createHash('sha256').update(cleaned).digest('hex');
  return `${cleaned.slice(0, 120)}#sha256:${hash}`;
}

/**
 * Atomically checks and reserves a per-(app, workspaceId, workflow, route, scopeKey) fleet
 * dispatch cooldown slot. Call `commit()` after a successful dispatch or `release()` on failure.
 */
export function acquireFleetDispatchCooldown(app, {
  env = null,
  workspaceId = 1,
  workflow = '',
  route = '',
  scopeKey = 'default',
  nowMs = null
} = {}) {
  const cooldownMs = resolveFleetDispatchCooldownMs(env);
  const store = cooldownMs > 0 ? getAppCooldownStore(app) : null;
  if (!store) {
    return { ok: true, retryAfterSec: 0, remainingMs: 0, commit() {}, release() {}, send: null };
  }

  const now = resolveNowMs(nowMs, env);
  const wsPart = workspaceId === 'all' ? 'all' : String(Number(workspaceId) || 1);
  const wfPart = String(workflow || '').trim();
  const routePart = String(route || '').trim();
  const scopePart = normalizeScopeKey(scopeKey);
  const fullKey = `${wsPart}|${wfPart}|${routePart}|${scopePart}`;

  const existing = store.get(fullKey);
  if (existing && (existing.inFlight || existing.expiresAt > now)) {
    const remainingMs = existing.inFlight ? cooldownMs : Math.max(1, existing.expiresAt - now);
    const retryAfterSec = Math.max(1, Math.ceil(remainingMs / 1000));
    store.delete(fullKey);
    store.set(fullKey, existing);
    return {
      ok: false,
      retryAfterSec,
      remainingMs,
      commit() {},
      release() {},
      send(reply = null) {
        return jsonResponse({
          success: false,
          error: 'FLEET_DISPATCH_COOLDOWN',
          code: 'FLEET_DISPATCH_COOLDOWN',
          workflow: wfPart,
          retry_after_seconds: retryAfterSec,
          message: `Fleet dispatch cooldown active for ${wfPart || 'workflow'}. Please retry in ${retryAfterSec}s.`
        }, 429, -1, { 'Retry-After': String(retryAfterSec) }, reply);
      }
    };
  }

  pruneCooldownStore(store, now);
  const token = { inFlight: true, expiresAt: now + cooldownMs };
  store.delete(fullKey);
  store.set(fullKey, token);
  return {
    ok: true,
    retryAfterSec: 0,
    remainingMs: 0,
    commit(commitNowMs = null) {
      if (store.get(fullKey) !== token) return;
      token.inFlight = false;
      token.expiresAt = resolveNowMs(commitNowMs, env) + cooldownMs;
    },
    release() {
      if (store.get(fullKey) === token) store.delete(fullKey);
    },
    send: null
  };
}

/**
 * Strictly validates and clamps optional `max_serp_pins` to `[5, 50]` (`''` when omitted).
 */
export function parseStrictClampedMaxSerpPins(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: '' };
  const parsed = parseStrictPositiveInt(raw);
  if (parsed === null) {
    return { ok: false, message: 'max_serp_pins must be a positive integer.' };
  }
  return { ok: true, value: String(clampSerpTopN(parsed, 25)) };
}

/**
 * Strictly validates and clamps optional `max_catalog_inspect` (`0` = unlimited, or `[1, 100000]`).
 */
export function parseStrictClampedMaxCatalogInspect(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (raw === 0 || (typeof raw === 'string' && raw.trim() === '0')) return { ok: true, value: '0' };
  const parsed = parseStrictPositiveInt(raw);
  if (parsed === null) {
    return { ok: false, message: 'max_catalog_inspect must be a non-negative integer.' };
  }
  return { ok: true, value: String(Math.min(MAX_CATALOG_INSPECT_CAP, parsed)) };
}

/**
 * Test-only hook invoked by `resetTestRuntimeState()` so pooled Fastify test apps
 * never leak fleet dispatch cooldown timestamps between independent test cases.
 */
export function _resetFleetDispatchCooldownForTest() {
  appCooldownStores = new WeakMap();
}
