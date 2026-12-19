/**
 * Workspace Settings Constants & Pure Normalizers (`src/modules/workspaces/settings-helpers.mjs`)
 *
 * Layer-3 leaf holding canonical workspace constants, default settings,
 * watchlist sweep mode/interval normalizers, and re-exported Stage-1 / Pin Graph helpers.
 */

import { parseStrictFiniteNumber } from '../../lib/validators.mjs';
import {
  VALID_RELATED_PIN_ENGINE_MODES,
  VALID_EMPTY_ANNOTATION_RETRY_DAYS,
  MAX_DISMISSED_CREATOR_HANDLES,
  DEFAULT_PIN_GRAPH_RULES,
  clampSettingsInt as clampInt,
  normalizeDiscreteInt,
  normalizeStrictBool,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays,
  isStage1AnnotationCheckSatisfied,
  buildStage1DeepDnaMetaPatch,
  normalizeRelatedPinEngineMode,
  normalizePinGraphRules,
  buildRelatedPinsStatus,
  normalizeDismissedCreatorHandles
} from './settings-stage1-helpers.mjs';

export { parseStrictPositiveInt as parsePositiveWorkspaceId } from '../../lib/validators.mjs';
export {
  VALID_RELATED_PIN_ENGINE_MODES,
  VALID_EMPTY_ANNOTATION_RETRY_DAYS,
  MAX_DISMISSED_CREATOR_HANDLES,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays,
  isStage1AnnotationCheckSatisfied,
  buildStage1DeepDnaMetaPatch,
  normalizeRelatedPinEngineMode,
  normalizePinGraphRules,
  buildRelatedPinsStatus,
  normalizeDismissedCreatorHandles
};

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
export const VALID_DEFAULT_CAPSULE_MODES = Object.freeze(['smart_compound', 'raw_capsule']);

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
  default_capsule_mode: 'smart_compound',
  extraction_targets: {
    search: { enabled: true, target_pins: 500 },
    boards: { enabled: true, max_boards: 10, target_pins_per_board: 100 },
    idea_page: { enabled: true, target_pins: 250 },
    home_feed: { enabled: false, target_pins: 250 },
    related_pins: { target_pins: 300 }
  },
  pin_graph_rules: { ...DEFAULT_PIN_GRAPH_RULES },
  cookie_health: 'missing',
  cookie_checked_at: null,
  cookie_last_error: null
});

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

function snapToNearestCandidate(n, candidates) {
  if (candidates.includes(n)) return n;
  let closest = candidates[0];
  let bestDist = Math.abs(n - closest);
  for (const candidate of candidates) {
    const dist = Math.abs(n - candidate);
    if (dist < bestDist) {
      bestDist = dist;
      closest = candidate;
    }
  }
  return closest;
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
  return parsed === null ? safeFallback : snapToNearestCandidate(Math.round(parsed), VALID_WATCHLIST_SWEEP_INTERVALS);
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
  return snapToNearestCandidate(Math.round(parsed), VALID_NEWBORN_CADENCE_DAYS.filter((d) => d > 0));
}

function normalizeBoundedStrictInt(raw, fallback, min, max, fieldName, { strict = false } = {}) {
  const safeFb = clampInt(fallback, min, min, max);
  if (raw === undefined) return safeFb;
  const parsed = (raw === null || raw === '' || typeof raw === 'boolean') ? null : parseStrictFiniteNumber(raw);
  if (parsed === null || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    if (strict) throw Object.assign(new Error(`Invalid ${fieldName}. Expected integer between ${min} and ${max}.`), { status: 400, statusCode: 400 });
    return parsed !== null ? Math.min(max, Math.max(min, Math.round(parsed))) : safeFb;
  }
  return parsed;
}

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

export function normalizeTaxonomyScopeIncludeRelated(raw, fallback = true, opts = {}) {
  return normalizeStrictBool(raw, fallback, 'taxonomy_scope_include_related', opts);
}

export function normalizeDefaultCapsuleMode(raw, fallback = 'smart_compound', { strict = false } = {}) {
  const safeFb = VALID_DEFAULT_CAPSULE_MODES.includes(String(fallback || '').trim().toLowerCase()) ? String(fallback).trim().toLowerCase() : 'smart_compound';
  if (raw === undefined) return safeFb;
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!clean || !VALID_DEFAULT_CAPSULE_MODES.includes(clean)) {
    if (strict) {
      throw Object.assign(new Error(`Invalid default_capsule_mode. Allowed values: ${VALID_DEFAULT_CAPSULE_MODES.join(', ')}`), { status: 400, statusCode: 400 });
    }
    return safeFb;
  }
  return clean;
}

export function normalizeExtractionTargets(raw = {}, base = DEFAULT_WORKSPACE_SETTINGS.extraction_targets) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const fallback = (base && typeof base === 'object') ? base : DEFAULT_WORKSPACE_SETTINGS.extraction_targets;
  const normBool = (v, fb) => (typeof v === 'boolean' ? v : fb);

  const mkTarget = (key, defaultObj, minPins, maxPins, { withEnabled = true } = {}) => {
    const baseSub = (fallback[key] && typeof fallback[key] === 'object') ? fallback[key] : defaultObj;
    const patchSub = (src[key] && typeof src[key] === 'object') ? src[key] : {};
    const targetPins = clampInt(patchSub.target_pins, baseSub.target_pins ?? defaultObj.target_pins, minPins, maxPins);
    return withEnabled
      ? { enabled: normBool(patchSub.enabled, normBool(baseSub.enabled, defaultObj.enabled)), target_pins: targetPins }
      : { target_pins: targetPins };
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
    related_pins: mkTarget('related_pins', DEFAULT_WORKSPACE_SETTINGS.extraction_targets.related_pins, EXTRACTION_TARGET_BOUNDS.related_pins.min, EXTRACTION_TARGET_BOUNDS.related_pins.max, { withEnabled: false })
  };
}

const WORKSPACE_SETTINGS_INT_BOUNDS = Object.freeze({
  default_serp_top_n: Object.freeze([5, 50]),
  watchlist_pins_related_limit: Object.freeze([10, 50]),
  max_pin_age_days: Object.freeze([1, 3650]),
  min_repin_count: Object.freeze([0, 10_000_000]),
  min_save_count: Object.freeze([0, 10_000_000]),
  pin_graph_max_pages: Object.freeze([1, 200])
});
const PIN_GRAPH_INT_BOUNDS = Object.freeze({
  min_saves: [0, 10_000_000], min_repins: [0, 10_000_000], max_pin_age_days: [1, 3650], max_pages: [1, 200], seed_dedup_days: [1, 365]
});
const EXT_SURFACE_BOUNDS = Object.freeze({
  search: { target_pins: EXTRACTION_TARGET_BOUNDS.search },
  boards: { max_boards: EXTRACTION_TARGET_BOUNDS.boards_max_boards, target_pins_per_board: EXTRACTION_TARGET_BOUNDS.boards_pins_per_board },
  idea_page: { target_pins: EXTRACTION_TARGET_BOUNDS.idea_page },
  home_feed: { target_pins: EXTRACTION_TARGET_BOUNDS.home_feed },
  related_pins: { target_pins: EXTRACTION_TARGET_BOUNDS.related_pins }
});
const VALID_EXECUTION_MODES = Object.freeze(['auto', 'direct', 'fleet']);
const VALID_MATCH_MODES = Object.freeze(['all', 'any']);
const STRICT = { strict: true };
const EXT_TAXONOMY_VALIDATORS = Object.freeze([
  ['taxonomy_refresh_days', normalizeTaxonomyRefreshDays], ['taxonomy_annotation_cooldown_days', normalizeTaxonomyAnnotationCooldownDays],
  ['taxonomy_unmapped_retry_days', normalizeTaxonomyUnmappedRetryDays], ['taxonomy_daily_harvest_limit', normalizeTaxonomyDailyHarvestLimit],
  ['taxonomy_interactive_sync_limit', normalizeTaxonomyInteractiveSyncLimit], ['taxonomy_min_annotation_pins', normalizeTaxonomyMinAnnotationPins],
  ['taxonomy_scope_include_related', normalizeTaxonomyScopeIncludeRelated], ['empty_annotation_retry_enabled', normalizeEmptyAnnotationRetryEnabled],
  ['empty_annotation_retry_days', normalizeEmptyAnnotationRetryDays], ['default_capsule_mode', normalizeDefaultCapsuleMode]
]);

function settingsBadRequest(message) {
  return Object.assign(new Error(message), { status: 400, statusCode: 400, code: 'BAD_REQUEST' });
}

function assertBoundedSettingInt(raw, [min, max], field) {
  if (raw === undefined || raw === null) return;
  const n = (raw === '' || typeof raw === 'boolean') ? null : parseStrictFiniteNumber(raw);
  if (n === null || !Number.isInteger(n) || n < min || n > max) {
    throw settingsBadRequest(`Invalid ${field}. Expected integer between ${min} and ${max}.`);
  }
}

function assertSettingEnum(raw, allowed, field) {
  if (raw === undefined || raw === null) return;
  const numeric = typeof allowed[0] === 'number';
  const clean = numeric
    ? ((raw === '' || typeof raw === 'boolean') ? null : parseStrictFiniteNumber(raw))
    : (typeof raw === 'string' ? raw.trim().toLowerCase() : null);
  if (!allowed.includes(clean)) throw settingsBadRequest(`Invalid ${field}. Allowed values: ${allowed.join(', ')}`);
}

function assertSettingBool(raw, field) {
  if (raw !== undefined && raw !== null && typeof raw !== 'boolean') throw settingsBadRequest(`${field} must be a boolean.`);
}

function assertSettingObject(raw, field) {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) throw settingsBadRequest(`${field} must be a plain JSON object.`);
}

/**
 * Canonical strict bounds validator for every `workspace_settings` PATCH (HTTP payload + store).
 * Rejects ANY out-of-range / off-enum / mistyped setting with HTTP 400 `BAD_REQUEST` (zero silent clamping).
 * `undefined`/`null` mean "keep current"; empty strings are rejected.
 */
export function assertWorkspaceSettingsPatchBounds(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw settingsBadRequest('Settings patch must be a JSON object.');
  for (const [field, bounds] of Object.entries(WORKSPACE_SETTINGS_INT_BOUNDS)) assertBoundedSettingInt(patch[field], bounds, field);
  assertSettingObject(patch.keyword_settings, 'keyword_settings');
  assertBoundedSettingInt(patch.keyword_settings?.breakout_max_pin_age_days, WORKSPACE_SETTINGS_INT_BOUNDS.max_pin_age_days, 'keyword_settings.breakout_max_pin_age_days');
  assertSettingEnum(patch.default_newborn_cadence_days, VALID_NEWBORN_CADENCE_DAYS, 'default_newborn_cadence_days');
  assertSettingEnum(patch.watchlist_sweep_interval_days, VALID_WATCHLIST_SWEEP_INTERVALS, 'watchlist_sweep_interval_days');
  assertSettingEnum(patch.execution_mode, VALID_EXECUTION_MODES, 'execution_mode');
  for (const k of ['auto_track_serp_creators', 'guest_only_discovery', 'watchlist_daily_metrics_enabled', 'watchlist_full_sweep_enabled', 'watchlist_pins_auto_related_enabled']) {
    assertSettingBool(patch[k], k);
  }
  assertSettingObject(patch.extraction_targets, 'extraction_targets');
  const ext = patch.extraction_targets || {};
  for (const [surface, numBounds] of Object.entries(EXT_SURFACE_BOUNDS)) {
    if (ext[surface] === undefined) continue;
    assertSettingObject(ext[surface], `extraction_targets.${surface}`);
    if (surface === 'related_pins' && ext[surface].enabled !== undefined) {
      throw settingsBadRequest('extraction_targets.related_pins.enabled is retired. Use pin_graph_rules.auto_trigger_enabled.');
    }
    assertSettingBool(ext[surface].enabled, `extraction_targets.${surface}.enabled`);
    for (const [k, b] of Object.entries(numBounds)) assertBoundedSettingInt(ext[surface][k], [b.min, b.max], `extraction_targets.${surface}.${k}`);
  }
  const taxonomyAliases = { taxonomy_refresh_days: 'default_taxonomy_refresh_days' };
  for (const [extKey, norm] of EXT_TAXONOMY_VALIDATORS) {
    for (const v of [ext[extKey], patch[taxonomyAliases[extKey] || extKey]]) {
      if (v !== undefined) norm(v, undefined, STRICT);
    }
  }
  assertSettingObject(patch.pin_graph_rules, 'pin_graph_rules');
  const pg = patch.pin_graph_rules || {};
  for (const [k, b] of Object.entries(PIN_GRAPH_INT_BOUNDS)) assertBoundedSettingInt(pg[k], b, `pin_graph_rules.${k}`);
  assertSettingBool(pg.auto_trigger_enabled, 'pin_graph_rules.auto_trigger_enabled');
  assertSettingBool(pg.linkless_only, 'pin_graph_rules.linkless_only');
  assertSettingEnum(pg.match_mode, VALID_MATCH_MODES, 'pin_graph_rules.match_mode');
  if (pg.engine_mode !== '') assertSettingEnum(pg.engine_mode, VALID_RELATED_PIN_ENGINE_MODES, 'pin_graph_rules.engine_mode');
}

/**
 * Builds the canonical `workspace_settings.extraction_targets` JSON object for fresh workspace
 * initialization and settings persistence so direct SQL readers immediately observe every default.
 */
export function buildDefaultExtractionTargetsForDb() {
  return {
    ...normalizeExtractionTargets(),
    default_capsule_mode: DEFAULT_WORKSPACE_SETTINGS.default_capsule_mode,
    taxonomy_refresh_days: DEFAULT_WORKSPACE_SETTINGS.default_taxonomy_refresh_days,
    taxonomy_annotation_cooldown_days: DEFAULT_WORKSPACE_SETTINGS.taxonomy_annotation_cooldown_days,
    taxonomy_unmapped_retry_days: DEFAULT_WORKSPACE_SETTINGS.taxonomy_unmapped_retry_days,
    taxonomy_daily_harvest_limit: DEFAULT_WORKSPACE_SETTINGS.taxonomy_daily_harvest_limit,
    taxonomy_interactive_sync_limit: DEFAULT_WORKSPACE_SETTINGS.taxonomy_interactive_sync_limit,
    taxonomy_min_annotation_pins: DEFAULT_WORKSPACE_SETTINGS.taxonomy_min_annotation_pins,
    taxonomy_scope_include_related: DEFAULT_WORKSPACE_SETTINGS.taxonomy_scope_include_related,
    empty_annotation_retry_enabled: DEFAULT_WORKSPACE_SETTINGS.empty_annotation_retry_enabled,
    empty_annotation_retry_days: DEFAULT_WORKSPACE_SETTINGS.empty_annotation_retry_days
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
