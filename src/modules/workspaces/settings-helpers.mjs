/**
 * Workspace Settings Constants & Pure Normalizers (`src/modules/workspaces/settings-helpers.mjs`)
 *
 * Layer-3 leaf holding canonical workspace constants, default settings,
 * watchlist sweep mode/interval normalizers, and Pin Graph rules/status builders.
 */

import { parseStrictFiniteNumber } from '../../lib/validators.mjs';

export { parseStrictPositiveInt as parsePositiveWorkspaceId } from '../../lib/validators.mjs';

export const DEFAULT_WORKSPACE_ID = 1;
export const WORKSPACE_COOKIE_NAME = 'pae_workspace_id';
export const VALID_TRACKING_SOURCES = Object.freeze(['search', 'newborn', 'related']);
export const VALID_WATCHLIST_TYPES = Object.freeze(['creator', 'domain', 'pin']);
export const VALID_WATCHLIST_SWEEP_MODES = Object.freeze(['metrics_only', 'full_sweep']);
export const VALID_CREATOR_TRACKING_MODES = VALID_WATCHLIST_SWEEP_MODES;
export const VALID_WATCHLIST_SWEEP_INTERVALS = Object.freeze([7, 14, 21, 30]);
export const VALID_NEWBORN_CADENCE_DAYS = Object.freeze([0, 7, 10, 14, 30]);
export const VALID_TAXONOMY_REFRESH_DAYS = Object.freeze([0, 7, 14, 30]);
export const VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS = Object.freeze([14, 30, 60, 90]);
export const VALID_TAXONOMY_UNMAPPED_RETRY_DAYS = Object.freeze([14, 30, 60, 90]);
export const VALID_TAXONOMY_MIN_ANNOTATION_PINS = Object.freeze([1, 2, 3, 5]);
export const VALID_RELATED_PIN_ENGINE_MODES = Object.freeze(['seo_pure', 'personalized', 'both']);
const VALID_EMPTY_ANNOTATION_RETRY_DAYS = Object.freeze([3, 7, 10, 14]);

export const EXTRACTION_TARGET_BOUNDS = Object.freeze({
  search: Object.freeze({ min: 10, max: 1000 }),
  boards_max_boards: Object.freeze({ min: 1, max: 50 }),
  boards_pins_per_board: Object.freeze({ min: 10, max: 400 }),
  idea_page: Object.freeze({ min: 10, max: 1000 }),
  home_feed: Object.freeze({ min: 10, max: 2000 }),
  related_pins: Object.freeze({ min: 10, max: 2000 })
});

export const DEFAULT_WORKSPACE_SETTINGS = Object.freeze({
  workspace_id: DEFAULT_WORKSPACE_ID,
  max_pin_age_days: 30,
  min_repin_count: 1500,
  min_save_count: 0,
  default_serp_top_n: 25,
  auto_track_serp_creators: true,
  guest_only_discovery: false,
  default_newborn_cadence_days: 10,
  default_taxonomy_refresh_days: 7,
  taxonomy_annotation_cooldown_days: 60,
  taxonomy_unmapped_retry_days: 30,
  taxonomy_daily_harvest_limit: 1500,
  taxonomy_interactive_sync_limit: 5000,
  taxonomy_min_annotation_pins: 1,
  taxonomy_scope_include_related: true,
  empty_annotation_retry_enabled: true,
  empty_annotation_retry_days: 7,
  watchlist_daily_metrics_enabled: true,
  watchlist_full_sweep_enabled: true,
  watchlist_sweep_interval_days: 7,
  watchlist_pins_auto_related_enabled: false,
  watchlist_pins_related_limit: 30,
  execution_mode: 'fleet',
  extraction_targets: {
    search: { enabled: true, target_pins: 500 },
    boards: { enabled: true, max_boards: 10, target_pins_per_board: 100 },
    idea_page: { enabled: true, target_pins: 250 },
    home_feed: { enabled: false, target_pins: 250 },
    related_pins: { enabled: false, target_pins: 300 }
  },
  pin_graph_rules: {
    auto_trigger_enabled: false,
    min_saves: 100,
    min_repins: 1500,
    max_pin_age_days: 30,
    match_mode: 'all',
    linkless_only: false,
    max_pages: 20,
    seed_dedup_days: 14,
    engine_mode: 'seo_pure'
  },
  cookie_health: 'missing',
  cookie_checked_at: null,
  cookie_last_error: null
});

function clampInt(value, fallback, min, max) {
  const parsed = parseStrictFiniteNumber(value);
  if (parsed === null) return fallback;
  const n = Math.round(parsed);
  return Math.min(max, Math.max(min, n));
}

/**
 * Normalizes a watchlist sweep mode (`metrics_only` | `full_sweep`).
 * Throws a 400 Error on invalid non-empty strings.
 */
export function normalizeWatchlistSweepMode(raw) {
  if (raw === undefined || raw === null) return 'metrics_only';
  if (typeof raw !== 'string') {
    throw Object.assign(new Error(`Invalid sweep_mode. Allowed values: ${VALID_WATCHLIST_SWEEP_MODES.join(', ')}`), { status: 400, statusCode: 400 });
  }
  const clean = raw.trim().toLowerCase();
  if (!clean) return 'metrics_only';
  if (clean === 'full_sweep') return 'full_sweep';
  if (clean === 'metrics_only') return 'metrics_only';
  throw Object.assign(new Error(`Invalid sweep_mode '${clean}'. Allowed values: ${VALID_WATCHLIST_SWEEP_MODES.join(', ')}`), { status: 400, statusCode: 400 });
}

/**
 * Clamps/validates `watchlist_sweep_interval_days` against `[7, 14, 21, 30]` (default `7`).
 */
export function normalizeWatchlistSweepInterval(raw, fallback = 7) {
  const parsedFallback = parseStrictFiniteNumber(fallback);
  const safeFallback = parsedFallback !== null && VALID_WATCHLIST_SWEEP_INTERVALS.includes(Math.round(parsedFallback))
    ? Math.round(parsedFallback)
    : 7;
  const parsed = parseStrictFiniteNumber(raw);
  if (parsed === null) return safeFallback;
  const n = Math.round(parsed);
  if (VALID_WATCHLIST_SWEEP_INTERVALS.includes(n)) return n;
  let closest = VALID_WATCHLIST_SWEEP_INTERVALS[0];
  let bestDist = Math.abs(n - closest);
  for (const candidate of VALID_WATCHLIST_SWEEP_INTERVALS) {
    const dist = Math.abs(n - candidate);
    if (dist < bestDist) {
      bestDist = dist;
      closest = candidate;
    }
  }
  return closest;
}

/**
 * Clamps `watchlist_pins_related_limit` strictly to `[10, 50]` (default `30`), matching migration 004 CHECK.
 */
export function normalizeWatchlistPinsRelatedLimit(raw, fallback = 30) {
  const safeFallback = clampInt(fallback, 30, 10, 50);
  return clampInt(raw, safeFallback, 10, 50);
}

/**
 * Validates/snaps periodic Newborn re-hunt cadence against `[0, 7, 10, 14, 30]` days
 * (`0` = Once Only, default `10`). When `allowNull = true`, preserves `null` (inherit).
 * Booleans, null, undefined, empty strings, and non-numeric inputs never coerce to `0`.
 */
export function normalizeNewbornCadenceDays(raw, fallback = 10, { allowNull = false } = {}) {
  if (raw === null && allowNull) return null;
  const parsedFallback = parseStrictFiniteNumber(fallback);
  const safeFallback = allowNull && fallback === null
    ? null
    : (parsedFallback !== null && VALID_NEWBORN_CADENCE_DAYS.includes(Math.round(parsedFallback))
      ? Math.round(parsedFallback)
      : 10);
  const parsed = parseStrictFiniteNumber(raw);
  if (parsed === null || parsed < 0) return safeFallback;
  if (parsed === 0) return 0;
  const n = Math.round(parsed);
  const periodicCandidates = VALID_NEWBORN_CADENCE_DAYS.filter((d) => d > 0);
  if (periodicCandidates.includes(n)) return n;
  let closest = periodicCandidates[0];
  let bestDist = Math.abs(n - closest);
  for (const candidate of periodicCandidates) {
    const dist = Math.abs(n - candidate);
    if (dist < bestDist) {
      bestDist = dist;
      closest = candidate;
    }
  }
  return closest;
}

function normalizeDiscreteInt(raw, fallback, allowed, fieldName, { strict = false } = {}) {
  const parsedFallback = parseStrictFiniteNumber(fallback);
  const safeFallback = (parsedFallback !== null && Number.isInteger(parsedFallback) && allowed.includes(parsedFallback))
    ? parsedFallback
    : allowed[0];
  if (raw === undefined) return safeFallback;
  if (raw === null || raw === '' || typeof raw === 'boolean') {
    if (strict) {
      throw Object.assign(
        new Error(`Invalid ${fieldName}. Allowed values: ${allowed.join(', ')}`),
        { status: 400, statusCode: 400 }
      );
    }
    return safeFallback;
  }
  const parsed = parseStrictFiniteNumber(raw);
  if (parsed === null || !Number.isInteger(parsed) || !allowed.includes(parsed)) {
    if (strict) {
      throw Object.assign(
        new Error(`Invalid ${fieldName} '${String(raw)}'. Allowed values: ${allowed.join(', ')}`),
        { status: 400, statusCode: 400 }
      );
    }
    return safeFallback;
  }
  return parsed;
}

function normalizeBoundedStrictInt(raw, fallback, min, max, fieldName, { strict = false } = {}) {
  const safeFallback = clampInt(fallback, min, min, max);
  if (raw === undefined) return safeFallback;
  if (raw === null || raw === '' || typeof raw === 'boolean') {
    if (strict) {
      throw Object.assign(
        new Error(`Invalid ${fieldName}. Expected integer between ${min} and ${max}.`),
        { status: 400, statusCode: 400 }
      );
    }
    return safeFallback;
  }
  const parsed = parseStrictFiniteNumber(raw);
  if (parsed === null || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    if (strict) {
      throw Object.assign(
        new Error(`Invalid ${fieldName} '${String(raw)}'. Expected integer between ${min} and ${max}.`),
        { status: 400, statusCode: 400 }
      );
    }
    return parsed !== null ? Math.min(max, Math.max(min, Math.round(parsed))) : safeFallback;
  }
  return parsed;
}

/**
 * Validates/normalizes workspace default Interest Taxonomy refresh cadence
 * against `[0, 7, 14, 30]` days (`0` = Manual, default `7`).
 */
export function normalizeTaxonomyRefreshDays(raw, fallback = 7, opts = {}) {
  return normalizeDiscreteInt(raw, fallback, VALID_TAXONOMY_REFRESH_DAYS, 'default_taxonomy_refresh_days', opts);
}

export function normalizeTaxonomyAnnotationCooldownDays(raw, fallback = 60, opts = {}) {
  return normalizeDiscreteInt(raw, fallback, VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS, 'taxonomy_annotation_cooldown_days', opts);
}

export function normalizeTaxonomyUnmappedRetryDays(raw, fallback = 30, opts = {}) {
  return normalizeDiscreteInt(raw, fallback, VALID_TAXONOMY_UNMAPPED_RETRY_DAYS, 'taxonomy_unmapped_retry_days', opts);
}

export function normalizeTaxonomyDailyHarvestLimit(raw, fallback = 1500, opts = {}) {
  return normalizeBoundedStrictInt(raw, fallback, 100, 5000, 'taxonomy_daily_harvest_limit', opts);
}

export function normalizeTaxonomyInteractiveSyncLimit(raw, fallback = 5000, opts = {}) {
  return normalizeBoundedStrictInt(raw, fallback, 50, 5000, 'taxonomy_interactive_sync_limit', opts);
}

export function normalizeTaxonomyMinAnnotationPins(raw, fallback = 1, opts = {}) {
  return normalizeDiscreteInt(raw, fallback, VALID_TAXONOMY_MIN_ANNOTATION_PINS, 'taxonomy_min_annotation_pins', opts);
}

export function normalizeTaxonomyScopeIncludeRelated(raw, fallback = true, { strict = false } = {}) {
  const safeFallback = typeof fallback === 'boolean' ? fallback : true;
  if (raw === undefined) return safeFallback;
  if (typeof raw !== 'boolean') {
    if (strict) {
      throw Object.assign(
        new Error('taxonomy_scope_include_related must be a boolean.'),
        { status: 400, statusCode: 400 }
      );
    }
    return safeFallback;
  }
  return raw;
}

export function normalizeEmptyAnnotationRetryEnabled(raw, fallback = true, { strict = false } = {}) {
  const safeFallback = typeof fallback === 'boolean' ? fallback : true;
  if (raw === undefined) return safeFallback;
  if (typeof raw !== 'boolean') {
    if (strict) {
      throw Object.assign(
        new Error('empty_annotation_retry_enabled must be a boolean.'),
        { status: 400, statusCode: 400 }
      );
    }
    return safeFallback;
  }
  return raw;
}

export function normalizeEmptyAnnotationRetryDays(raw, fallback = 7, opts = {}) {
  return normalizeDiscreteInt(raw, fallback, VALID_EMPTY_ANNOTATION_RETRY_DAYS, 'empty_annotation_retry_days', opts);
}

/**
 * Evaluates whether a numeric pin's Stage-1 zero-cookie `PinResource` annotation check is
 * satisfied under the workspace's 7-Day Empty-Annotation Retry policy (Zero-DDL JSONB settings).
 * - Pins with >= 1 annotation are always satisfied (never re-fetched).
 * - Never-checked pins (`deep_dna_checked_at` missing) are NOT satisfied -> run Stage 1 once.
 * - 0-annotation pins retry ONCE after `retryDays` when `enabled === true` and
 *   `empty_annotation_retried_at` is absent, and NEVER daily.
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

export function normalizeExtractionTargets(raw = {}, base = DEFAULT_WORKSPACE_SETTINGS.extraction_targets) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const fallback = (base && typeof base === 'object') ? base : DEFAULT_WORKSPACE_SETTINGS.extraction_targets;
  const normBool = (v, fb) => (typeof v === 'boolean' ? v : fb);

  const mkTarget = (key, defaultObj, minPins, maxPins) => {
    const baseSub = (fallback[key] && typeof fallback[key] === 'object') ? fallback[key] : defaultObj;
    const patchSub = (src[key] && typeof src[key] === 'object') ? src[key] : {};
    return {
      enabled: normBool(patchSub.enabled, normBool(baseSub.enabled, defaultObj.enabled)),
      target_pins: clampInt(patchSub.target_pins, baseSub.target_pins ?? defaultObj.target_pins, minPins, maxPins)
    };
  };

  const baseBoards = (fallback.boards && typeof fallback.boards === 'object')
    ? fallback.boards
    : DEFAULT_WORKSPACE_SETTINGS.extraction_targets.boards;
  const patchBoards = (src.boards && typeof src.boards === 'object') ? src.boards : {};

  return {
    search: mkTarget('search', DEFAULT_WORKSPACE_SETTINGS.extraction_targets.search, EXTRACTION_TARGET_BOUNDS.search.min, EXTRACTION_TARGET_BOUNDS.search.max),
    boards: {
      enabled: normBool(patchBoards.enabled, normBool(baseBoards.enabled, true)),
      max_boards: clampInt(patchBoards.max_boards, baseBoards.max_boards ?? 10, EXTRACTION_TARGET_BOUNDS.boards_max_boards.min, EXTRACTION_TARGET_BOUNDS.boards_max_boards.max),
      target_pins_per_board: clampInt(patchBoards.target_pins_per_board, baseBoards.target_pins_per_board ?? 100, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.min, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max)
    },
    idea_page: mkTarget('idea_page', DEFAULT_WORKSPACE_SETTINGS.extraction_targets.idea_page, EXTRACTION_TARGET_BOUNDS.idea_page.min, EXTRACTION_TARGET_BOUNDS.idea_page.max),
    home_feed: mkTarget('home_feed', DEFAULT_WORKSPACE_SETTINGS.extraction_targets.home_feed, EXTRACTION_TARGET_BOUNDS.home_feed.min, EXTRACTION_TARGET_BOUNDS.home_feed.max),
    related_pins: mkTarget('related_pins', DEFAULT_WORKSPACE_SETTINGS.extraction_targets.related_pins, EXTRACTION_TARGET_BOUNDS.related_pins.min, EXTRACTION_TARGET_BOUNDS.related_pins.max)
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

export function normalizePinGraphRules(raw = {}, base = DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const fallback = (base && typeof base === 'object') ? base : DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules;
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
    min_saves: clampInt(src.min_saves, fallback.min_saves ?? 100, 0, 10_000_000),
    min_repins: clampInt(src.min_repins, fallback.min_repins ?? 1500, 0, 10_000_000),
    max_pin_age_days: clampInt(src.max_pin_age_days, fallback.max_pin_age_days ?? 30, 1, 3650),
    match_mode: matchMode,
    linkless_only: linklessOnly,
    max_pages: clampInt(src.max_pages, fallback.max_pages ?? 20, 1, 200),
    seed_dedup_days: clampInt(src.seed_dedup_days, fallback.seed_dedup_days ?? 14, 1, 365),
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

/**
 * Canonical SSOT helper computing `zone_routing_mode` across all `/api/workspaces/cookie*`
 * and Discovery cookie status endpoints.
 */
export function computeWorkspaceZoneRoutingMode({
  hasCookie = false,
  cookieHealth = '',
  decryptFailed = false,
  guestOnlyDiscovery = false
} = {}) {
  if (decryptFailed || String(cookieHealth || '').toLowerCase() === 'decrypt_failed') {
    return 'misconfigured_cookie_vault';
  }
  if (guestOnlyDiscovery === true) {
    return 'pure_guest_discovery_override';
  }
  if (String(cookieHealth || '').toLowerCase() === 'expired') {
    return 'guest_zero_cookie_fallback';
  }
  return hasCookie ? 'two_zone_auth_plus_zero_cookie' : 'guest_zero_cookie_fallback';
}
