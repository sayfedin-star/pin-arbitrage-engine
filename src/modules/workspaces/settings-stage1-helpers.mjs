/**
 * Stage-1 Annotation Retry & Pin Graph Rule Helpers (`src/modules/workspaces/settings-stage1-helpers.mjs`)
 *
 * Layer-3 leaf extracted from `src/modules/workspaces/settings-helpers.mjs` (`< 230 LOC`).
 * Re-exported via `src/modules/workspaces/settings-helpers.mjs`.
 */

import { parseStrictFiniteNumber } from '../../lib/validators.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';

export const VALID_RELATED_PIN_ENGINE_MODES = Object.freeze(['seo_pure', 'personalized', 'both']);
const VALID_EMPTY_ANNOTATION_RETRY_DAYS = Object.freeze([3, 7, 10, 14]);
export const MAX_DISMISSED_CREATOR_HANDLES = 2000;

/**
 * Normalizes a workspace's `extraction_targets.dismissed_creator_handles` array:
 * lowercase valid Pinterest handles, deduplicated preserving recency, capped at `maxItems` (2000).
 */
export function normalizeDismissedCreatorHandles(raw, maxItems = MAX_DISMISSED_CREATOR_HANDLES) {
  let list = raw;
  if (typeof list === 'string' && list.trim()) {
    try { list = JSON.parse(list); } catch (_) { list = []; }
  }
  if (!Array.isArray(list)) return [];
  const cap = Number.isInteger(Number(maxItems)) && Number(maxItems) > 0 ? Number(maxItems) : MAX_DISMISSED_CREATOR_HANDLES;
  const deduped = [];
  const seen = new Set();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const clean = normalizePinterestUsername(list[i]);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    deduped.push(clean);
    if (deduped.length >= cap) break;
  }
  return deduped.reverse();
}

export const WORKSPACE_OPERATIONAL_DEFAULTS = Object.freeze({
  min_save_count: 0,
  default_capsule_mode: 'smart_compound',
  newborn_max_daily_campaigns: 5,
  extraction_targets: Object.freeze({
    search: Object.freeze({ enabled: true, target_pins: 500 }),
    boards: Object.freeze({ enabled: true, max_boards_per_keyword: 5, target_pins_per_board: 100 }),
    idea_page: Object.freeze({ enabled: true, target_pins: 250 }),
    home_feed: Object.freeze({ enabled: false, target_pins: 250 })
  }),
  watchlist_pins_related_limit: 30,
  pin_graph_rules: Object.freeze({
    match_mode: 'all',
    max_pages: 20,
    seed_dedup_days: 14
  }),
  taxonomy_annotation_cooldown_days: 60,
  taxonomy_unmapped_retry_days: 30,
  taxonomy_min_annotation_pins: 1,
  empty_annotation_retry_enabled: true,
  empty_annotation_retry_days: 7
});

export const DEFAULT_WORKSPACE_PIN_GRAPH_RULES = Object.freeze({
  linkless_only: false,
  engine_mode: 'seo_pure',
  min_saves: 100,
  min_repins: 1500,
  max_pin_age_days: 30
});

const DEFAULT_PIN_GRAPH_RULES = Object.freeze({
  ...DEFAULT_WORKSPACE_PIN_GRAPH_RULES,
  ...WORKSPACE_OPERATIONAL_DEFAULTS.pin_graph_rules
});

export function clampSettingsInt(value, fallback, min, max) {
  const parsed = parseStrictFiniteNumber(value);
  if (parsed === null) return fallback;
  const n = Math.round(parsed);
  return Math.min(max, Math.max(min, n));
}

export function normalizeDiscreteInt(raw, fallback, allowed, fieldName, { strict = false } = {}) {
  const pf = parseStrictFiniteNumber(fallback);
  const safeFb = (pf !== null && Number.isInteger(pf) && allowed.includes(pf)) ? pf : allowed[0];
  if (raw === undefined) return safeFb;
  const parsed = (raw === null || raw === '' || typeof raw === 'boolean') ? null : parseStrictFiniteNumber(raw);
  if (parsed === null || !Number.isInteger(parsed) || !allowed.includes(parsed)) {
    if (strict) throw Object.assign(new Error(`Invalid ${fieldName}. Allowed values: ${allowed.join(', ')}`), { status: 400, statusCode: 400 });
    return safeFb;
  }
  return parsed;
}

export function normalizeStrictBool(raw, fallback, fieldName, { strict = false } = {}) {
  const safeFb = typeof fallback === 'boolean' ? fallback : true;
  if (raw === undefined) return safeFb;
  if (typeof raw !== 'boolean') {
    if (strict) throw Object.assign(new Error(`${fieldName} must be a boolean.`), { status: 400, statusCode: 400 });
    return safeFb;
  }
  return raw;
}

export function normalizeEmptyAnnotationRetryEnabled(raw, fallback = true, opts = {}) {
  return normalizeStrictBool(raw, fallback, 'empty_annotation_retry_enabled', opts);
}

export function normalizeEmptyAnnotationRetryDays(raw, fallback = 7, opts = {}) {
  return normalizeDiscreteInt(raw, fallback, VALID_EMPTY_ANNOTATION_RETRY_DAYS, 'empty_annotation_retry_days', opts);
}

/**
 * Evaluates whether a numeric pin's Stage-1 zero-cookie `PinResource` annotation check is
 * satisfied under the workspace's 7-Day Empty-Annotation Retry policy (Zero-DDL JSONB settings).
 */
export function isStage1AnnotationCheckSatisfied(metaOrPin, opts) {
  const isUnifiedBag = opts === undefined &&
    metaOrPin &&
    typeof metaOrPin === 'object' &&
    !(metaOrPin instanceof Date) &&
    (
      'visualAnnotations' in metaOrPin ||
      'hasAnnotations' in metaOrPin ||
      'retryEnabled' in metaOrPin ||
      'retryDays' in metaOrPin ||
      'deepDnaCheckedAt' in metaOrPin ||
      'emptyAnnotationRetriedAt' in metaOrPin ||
      'nowMs' in metaOrPin
    );

  const cfg = isUnifiedBag ? metaOrPin : (opts && typeof opts === 'object' ? opts : {});
  const srcObj = isUnifiedBag
    ? (metaOrPin.metadata && typeof metaOrPin.metadata === 'object' ? metaOrPin.metadata : metaOrPin)
    : metaOrPin;
  const meta = (srcObj && typeof srcObj === 'object' && !(srcObj instanceof Date))
    ? (srcObj.metadata && typeof srcObj.metadata === 'object' ? srcObj.metadata : srcObj)
    : null;

  const rawAnnotations = cfg.visualAnnotations ?? (metaOrPin && typeof metaOrPin === 'object' ? metaOrPin.visual_annotations : null);
  const hasAnnotations = cfg.hasAnnotations !== undefined
    ? Boolean(cfg.hasAnnotations)
    : (Array.isArray(rawAnnotations) && rawAnnotations.length > 0);
  if (hasAnnotations) return true;

  const rawChecked = cfg.deepDnaCheckedAt
    ?? (metaOrPin && typeof metaOrPin === 'object' ? metaOrPin.deep_dna_checked_at : null)
    ?? (meta ? meta.deep_dna_checked_at : null)
    ?? (typeof metaOrPin === 'string' || typeof metaOrPin === 'number' || metaOrPin instanceof Date ? metaOrPin : null);
  if (!rawChecked) return false;
  const checkedMs = rawChecked instanceof Date
    ? rawChecked.getTime()
    : (typeof rawChecked === 'number' ? rawChecked : Date.parse(String(rawChecked)));
  if (!Number.isFinite(checkedMs) || checkedMs <= 0) return false;

  const retryEnabled = normalizeEmptyAnnotationRetryEnabled(cfg.retryEnabled ?? cfg.enabled, true);
  if (!retryEnabled) return true;

  const rawRetried = cfg.emptyAnnotationRetriedAt
    ?? (metaOrPin && typeof metaOrPin === 'object' ? metaOrPin.empty_annotation_retried_at : null)
    ?? (meta ? meta.empty_annotation_retried_at : null)
    ?? null;
  if (rawRetried) {
    const retriedMs = rawRetried instanceof Date ? rawRetried.getTime() : Date.parse(String(rawRetried));
    if (Number.isFinite(retriedMs) && retriedMs > 0) return true;
  }

  const nowMs = Number.isFinite(Number(cfg.nowMs)) ? Number(cfg.nowMs) : Date.now();
  const windowMs = normalizeEmptyAnnotationRetryDays(cfg.retryDays, 7) * 86_400_000;
  const elapsed = nowMs - checkedMs;
  return elapsed >= 0 && elapsed < windowMs;
}

/**
 * Builds the canonical Stage-1 `deep_dna_checked_at` / `empty_annotation_retried_at` metadata
 * patch ONLY when zero-cookie `PinResource` actually executed and returned a valid pin response.
 */
export function buildStage1DeepDnaMetaPatch({
  pinResourceChecked = false,
  hadAnnotations = false,
  prevDeepDnaCheckedAt = null,
  prevEmptyAnnotationRetriedAt = null,
  nowIso = new Date().toISOString()
} = {}) {
  if (!pinResourceChecked) {
    return {
      ...(prevDeepDnaCheckedAt ? { deep_dna_checked_at: prevDeepDnaCheckedAt } : {}),
      ...(prevEmptyAnnotationRetriedAt ? { empty_annotation_retried_at: prevEmptyAnnotationRetriedAt } : {})
    };
  }
  const isOneTimeEmptyRetry = Boolean(!hadAnnotations && prevDeepDnaCheckedAt);
  const retriedAt = isOneTimeEmptyRetry
    ? (prevEmptyAnnotationRetriedAt || nowIso)
    : (prevEmptyAnnotationRetriedAt || null);
  return {
    deep_dna_checked_at: nowIso,
    ...(retriedAt ? { empty_annotation_retried_at: retriedAt } : {})
  };
}

export function normalizeRelatedPinEngineMode(raw, fallback = 'seo_pure') {
  const safeFallback = VALID_RELATED_PIN_ENGINE_MODES.includes(String(fallback || '').trim().toLowerCase())
    ? String(fallback).trim().toLowerCase()
    : 'seo_pure';
  if (raw === undefined || raw === null || raw === '') return safeFallback;
  const clean = String(raw).trim().toLowerCase();
  return VALID_RELATED_PIN_ENGINE_MODES.includes(clean) ? clean : safeFallback;
}

export function normalizeWorkspacePinGraphRules(raw = {}, base = DEFAULT_WORKSPACE_PIN_GRAPH_RULES) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const fallback = (base && typeof base === 'object') ? base : DEFAULT_WORKSPACE_PIN_GRAPH_RULES;
  const linklessOnly = typeof src.linkless_only === 'boolean'
    ? src.linkless_only
    : (typeof fallback.linkless_only === 'boolean' ? fallback.linkless_only : false);
  const engineMode = normalizeRelatedPinEngineMode(src.engine_mode, fallback.engine_mode ?? 'seo_pure');
  return {
    linkless_only: linklessOnly,
    engine_mode: engineMode,
    min_saves: clampSettingsInt(src.min_saves, fallback.min_saves ?? 100, 0, 10_000_000),
    min_repins: clampSettingsInt(src.min_repins, fallback.min_repins ?? 1500, 0, 10_000_000),
    max_pin_age_days: clampSettingsInt(src.max_pin_age_days, fallback.max_pin_age_days ?? 30, 1, 3650)
  };
}

export function normalizePinGraphRules(raw = {}, base = DEFAULT_PIN_GRAPH_RULES) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const fallback = (base && typeof base === 'object') ? base : DEFAULT_PIN_GRAPH_RULES;
  const baseWs = normalizeWorkspacePinGraphRules(src, fallback);
  const rawMatchMode = String(src.match_mode ?? fallback.match_mode ?? 'all').trim().toLowerCase();
  const matchMode = rawMatchMode === 'any' ? 'any' : 'all';

  return {
    ...baseWs,
    match_mode: matchMode,
    max_pages: clampSettingsInt(src.max_pages, fallback.max_pages ?? 20, 1, 200),
    seed_dedup_days: clampSettingsInt(src.seed_dedup_days, fallback.seed_dedup_days ?? 14, 1, 365)
  };
}

function assertPlainSettingsObject(val, fieldName) {
  if (val === undefined) return;
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw Object.assign(new Error(`${fieldName} must be a plain JSON object.`), { status: 400, statusCode: 400 });
  }
}

const KNOWN_EXT_SURFACE_KEYS = new Set(['search', 'boards', 'idea_page', 'home_feed']);
const RETIRED_EXT_SURFACE_KEYS = new Set([
  'related_pins',
  'default_taxonomy_refresh_days',
  'default_capsule_mode',
  'taxonomy_annotation_cooldown_days',
  'taxonomy_unmapped_retry_days',
  'taxonomy_min_annotation_pins',
  'empty_annotation_retry_enabled',
  'empty_annotation_retry_days'
]);

export function assertWorkspaceSettingsPatchObjects(patch = {}) {
  assertPlainSettingsObject(patch.pin_graph_rules, 'pin_graph_rules');
}

export function extractExtraExtractionTargetKeys(rawExistingExt = {}) {
  const extra = {};
  for (const [k, v] of Object.entries(rawExistingExt || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (!KNOWN_EXT_SURFACE_KEYS.has(k) && !RETIRED_EXT_SURFACE_KEYS.has(k)) {
      extra[k] = k === 'dismissed_creator_handles' ? normalizeDismissedCreatorHandles(v) : v;
    }
  }
  return extra;
}

export const DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC = '08:00';

/**
 * Canonical Zero-VPS-Egress SSOT execution-mode resolver.
 * Production ALWAYS resolves `'fleet'` (except bounded zero-cookie `allowBoundedDirect`).
 * Test suites (`NODE_ENV === 'test'`) and explicit opt-in (`PAE_ALLOW_DIRECT_EXECUTION === '1'`)
 * honor explicit per-request `requestedMode === 'direct'`.
 */
export function resolveEffectiveExecutionMode({
  requestedMode = null,
  allowBoundedDirect = false,
  env = process.env
} = {}) {
  let clean = '';
  if (requestedMode !== undefined && requestedMode !== null) {
    if (typeof requestedMode !== 'string') {
      throw Object.assign(new Error('Invalid execution_mode. Expected fleet, direct, or auto.'), { status: 400, statusCode: 400, code: 'BAD_REQUEST' });
    }
    clean = requestedMode.trim().toLowerCase();
    if (clean && clean !== 'fleet' && clean !== 'direct' && clean !== 'auto') {
      throw Object.assign(new Error(`Invalid execution_mode "${requestedMode}". Expected fleet, direct, or auto.`), { status: 400, statusCode: 400, code: 'BAD_REQUEST' });
    }
  }
  if (clean === 'fleet') return 'fleet';
  if (allowBoundedDirect === true) return 'direct';
  const effEnv = (env && typeof env === 'object') ? env : process.env;
  const nodeEnv = Object.prototype.hasOwnProperty.call(effEnv, 'NODE_ENV') ? effEnv.NODE_ENV : process.env.NODE_ENV;
  const directFlag = Object.prototype.hasOwnProperty.call(effEnv, 'PAE_ALLOW_DIRECT_EXECUTION')
    ? effEnv.PAE_ALLOW_DIRECT_EXECUTION
    : process.env.PAE_ALLOW_DIRECT_EXECUTION;
  const directAllowed = String(nodeEnv || '').trim().toLowerCase() === 'test'
    || String(directFlag || '').trim() === '1';
  return (directAllowed && clean === 'direct') ? 'direct' : 'fleet';
}

function parseOvernightTailCutoffUtc(raw, fallback = DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC) {
  const tryParse = (val) => {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(val ?? '').trim());
    if (!m) return null;
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    return {
      hour,
      minute,
      minutesOfDay: hour * 60 + minute,
      label: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    };
  };
  return tryParse(raw) || tryParse(fallback) || { hour: 8, minute: 0, minutesOfDay: 480, label: '08:00' };
}

/**
 * Evaluates whether the current UTC clock has reached or passed the configurable Morning Cutoff
 * (`env.OVERNIGHT_TAIL_CUTOFF_UTC`, default `'08:00'`).
 */
export function evaluateOvernightTailCutoff({ env = process.env, nowMs = Date.now(), cutoffUtc = null } = {}) {
  const effEnv = (env && typeof env === 'object') ? env : process.env;
  const raw = cutoffUtc
    ?? (Object.prototype.hasOwnProperty.call(effEnv, 'OVERNIGHT_TAIL_CUTOFF_UTC')
      ? effEnv.OVERNIGHT_TAIL_CUTOFF_UTC
      : process.env.OVERNIGHT_TAIL_CUTOFF_UTC)
    ?? DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC;
  const parsed = parseOvernightTailCutoffUtc(raw, DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC);
  const dt = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const utcHour = dt.getUTCHours();
  const utcMinute = dt.getUTCMinutes();
  const currentMinutes = utcHour * 60 + utcMinute;
  return {
    past_cutoff: currentMinutes >= parsed.minutesOfDay,
    cutoff_utc: parsed.label,
    cutoff_minutes: parsed.minutesOfDay,
    current_utc: `${String(utcHour).padStart(2, '0')}:${String(utcMinute).padStart(2, '0')}`,
    current_minutes: currentMinutes
  };
}
