/**
 * Stage-1 Annotation Retry & Pin Graph Rule Helpers (`src/modules/workspaces/settings-stage1-helpers.mjs`)
 *
 * Layer-3 leaf extracted from `src/modules/workspaces/settings-helpers.mjs` (`< 230 LOC`).
 * Re-exported via `src/modules/workspaces/settings-helpers.mjs`.
 */

import { parseStrictFiniteNumber } from '../../lib/validators.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';

export const VALID_RELATED_PIN_ENGINE_MODES = Object.freeze(['seo_pure', 'personalized', 'both']);
export const VALID_EMPTY_ANNOTATION_RETRY_DAYS = Object.freeze([3, 7, 10, 14]);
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

export const DEFAULT_PIN_GRAPH_RULES = Object.freeze({
  auto_trigger_enabled: false,
  min_saves: 100,
  min_repins: 1500,
  max_pin_age_days: 30,
  match_mode: 'all',
  linkless_only: false,
  max_pages: 20,
  seed_dedup_days: 14,
  engine_mode: 'seo_pure'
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

export function normalizePinGraphRules(raw = {}, base = DEFAULT_PIN_GRAPH_RULES) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const fallback = (base && typeof base === 'object') ? base : DEFAULT_PIN_GRAPH_RULES;
  const autoTrigger = typeof src.auto_trigger_enabled === 'boolean'
    ? src.auto_trigger_enabled
    : (typeof fallback.auto_trigger_enabled === 'boolean' ? fallback.auto_trigger_enabled : false);
  const linklessOnly = typeof src.linkless_only === 'boolean'
    ? src.linkless_only
    : (typeof fallback.linkless_only === 'boolean' ? fallback.linkless_only : false);
  const rawMatchMode = String(src.match_mode ?? fallback.match_mode ?? 'all').trim().toLowerCase();
  const matchMode = rawMatchMode === 'any' ? 'any' : 'all';
  const engineMode = normalizeRelatedPinEngineMode(src.engine_mode, fallback.engine_mode ?? 'seo_pure');

  return {
    auto_trigger_enabled: autoTrigger,
    min_saves: clampSettingsInt(src.min_saves, fallback.min_saves ?? 100, 0, 10_000_000),
    min_repins: clampSettingsInt(src.min_repins, fallback.min_repins ?? 1500, 0, 10_000_000),
    max_pin_age_days: clampSettingsInt(src.max_pin_age_days, fallback.max_pin_age_days ?? 30, 1, 3650),
    match_mode: matchMode,
    linkless_only: linklessOnly,
    max_pages: clampSettingsInt(src.max_pages, fallback.max_pages ?? 20, 1, 200),
    seed_dedup_days: clampSettingsInt(src.seed_dedup_days, fallback.seed_dedup_days ?? 14, 1, 365),
    engine_mode: engineMode
  };
}

export function buildRelatedPinsStatus(rules, { enabledOverride } = {}) {
  const r = normalizePinGraphRules(rules);
  return {
    enabled: Boolean(enabledOverride ?? r.auto_trigger_enabled),
    auto_trigger_enabled: Boolean(r.auto_trigger_enabled),
    min_saves: r.min_saves,
    min_repins: r.min_repins,
    max_pin_age_days: r.max_pin_age_days,
    match_mode: r.match_mode,
    linkless_only: Boolean(r.linkless_only),
    max_pages: r.max_pages,
    seed_dedup_days: r.seed_dedup_days,
    engine_mode: r.engine_mode
  };
}

function assertPlainSettingsObject(val, fieldName) {
  if (val === undefined) return;
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw Object.assign(new Error(`${fieldName} must be a plain JSON object.`), { status: 400, statusCode: 400 });
  }
}

const KNOWN_EXT_SURFACE_KEYS = new Set(['search', 'boards', 'idea_page', 'home_feed', 'related_pins']);

export function assertWorkspaceSettingsPatchObjects(patch = {}) {
  assertPlainSettingsObject(patch.extraction_targets, 'extraction_targets');
  assertPlainSettingsObject(patch.pin_graph_rules, 'pin_graph_rules');
  if (patch.extraction_targets) {
    for (const k of KNOWN_EXT_SURFACE_KEYS) {
      if (patch.extraction_targets[k] !== undefined) {
        assertPlainSettingsObject(patch.extraction_targets[k], `extraction_targets.${k}`);
      }
    }
  }
}

export function extractExtraExtractionTargetKeys(rawExistingExt = {}) {
  const extra = {};
  for (const [k, v] of Object.entries(rawExistingExt || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (!KNOWN_EXT_SURFACE_KEYS.has(k)) {
      extra[k] = k === 'dismissed_creator_handles' ? normalizeDismissedCreatorHandles(v) : v;
    }
  }
  return extra;
}

export function syncNewbornSettingsJsonFromWorkspace(rawNewborn, {
  maxPinAgeDays,
  minRepinCount,
  minSaveCount,
  guestOnlyDiscovery,
  extractionTargets,
  engineMode
}) {
  let base = rawNewborn;
  if (typeof base === 'string' && base.trim()) {
    try { base = JSON.parse(base); } catch (_) { base = null; }
  }
  if (!base || typeof base !== 'object' || Array.isArray(base) || Object.keys(base).length === 0) {
    return null;
  }
  const prevDisc = (base.discovery && typeof base.discovery === 'object' && !Array.isArray(base.discovery)) ? base.discovery : {};
  const prevSurf = (prevDisc.surfaces && typeof prevDisc.surfaces === 'object' && !Array.isArray(prevDisc.surfaces)) ? prevDisc.surfaces : {};
  const prevSnow = (prevDisc.snowball && typeof prevDisc.snowball === 'object' && !Array.isArray(prevDisc.snowball)) ? prevDisc.snowball : {};
  const prevQual = (base.qualification && typeof base.qualification === 'object' && !Array.isArray(base.qualification)) ? base.qualification : {};
  const ext = extractionTargets || {};
  const pinsPerBoard = ext.boards?.target_pins_per_board ?? 100;
  const maxBoards = ext.boards?.max_boards ?? 10;
  const searchPins = ext.search?.target_pins ?? 500;
  const ideaPins = ext.idea_page?.target_pins ?? 250;
  const homePins = ext.home_feed?.target_pins ?? 250;
  const relPins = ext.related_pins?.target_pins ?? 300;
  const mergeSub = (k, patch) => ({
    ...(prevSurf[k] && typeof prevSurf[k] === 'object' && !Array.isArray(prevSurf[k]) ? prevSurf[k] : {}),
    ...patch
  });
  return {
    ...base,
    qualification: {
      ...prevQual,
      max_age_days: maxPinAgeDays,
      min_repin_count: minRepinCount,
      min_save_count: minSaveCount
    },
    discovery: {
      ...prevDisc,
      guest_only_discovery: Boolean(guestOnlyDiscovery),
      related_engine_mode: normalizeRelatedPinEngineMode(engineMode, prevDisc.related_engine_mode ?? 'seo_pure'),
      snowball: { ...prevSnow, enabled: Boolean(ext.related_pins?.enabled) },
      surfaces: {
        ...prevSurf,
        pin_serp_capsules: mergeSub('pin_serp_capsules', { enabled: ext.search?.enabled !== false, target_pins: searchPins, max_pages: Math.max(1, Math.min(50, Math.ceil(searchPins / 25))) }),
        fresh_boards: mergeSub('fresh_boards', { enabled: ext.boards?.enabled !== false, max_boards: maxBoards, max_boards_to_expand: maxBoards, target_pins_per_board: pinsPerBoard }),
        board_feed: mergeSub('board_feed', { target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 100))) }),
        board_more_ideas: mergeSub('board_more_ideas', { enabled: ext.boards?.enabled !== false, target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 25))) }),
        ideas_feeds: mergeSub('ideas_feeds', { enabled: ext.idea_page?.enabled !== false, target_pins: ideaPins, max_pages: Math.max(1, Math.min(50, Math.ceil(ideaPins / 25) + 2)) }),
        home_feed: mergeSub('home_feed', { enabled: Boolean(ext.home_feed?.enabled), target_pins: homePins, max_pages: Math.max(1, Math.min(50, Math.ceil(homePins / 50))) }),
        related_pin_snowball: mergeSub('related_pin_snowball', { enabled: Boolean(ext.related_pins?.enabled), target_pins: relPins, max_pages: Math.max(1, Math.min(80, Math.ceil(relPins / 25))) })
      }
    }
  };
}
