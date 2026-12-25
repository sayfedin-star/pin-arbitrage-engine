/**
 * Workspace Settings Constants & Pure Normalizers (`src/modules/workspaces/settings-helpers.mjs`)
 *
 * Layer-3 leaf holding canonical workspace constants, default settings,
 * watchlist sweep mode/interval normalizers, and re-exported Stage-1 / Pin Graph helpers.
 */

import { parseStrictFiniteNumber } from '../../lib/validators.mjs';
import {
  VALID_RELATED_PIN_ENGINE_MODES,
  WORKSPACE_OPERATIONAL_DEFAULTS,
  DEFAULT_WORKSPACE_PIN_GRAPH_RULES,
  normalizeDiscreteInt,
  normalizeStrictBool,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays,
  isStage1AnnotationCheckSatisfied,
  buildStage1DeepDnaMetaPatch,
  normalizeRelatedPinEngineMode,
  normalizeWorkspacePinGraphRules,
  normalizePinGraphRules,
  DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC,
  resolveEffectiveExecutionMode,
  evaluateOvernightTailCutoff
} from './settings-stage1-helpers.mjs';

export { parseStrictPositiveInt as parsePositiveWorkspaceId } from '../../lib/validators.mjs';
export {
  VALID_RELATED_PIN_ENGINE_MODES,
  WORKSPACE_OPERATIONAL_DEFAULTS,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays,
  isStage1AnnotationCheckSatisfied,
  buildStage1DeepDnaMetaPatch,
  normalizeRelatedPinEngineMode,
  normalizeWorkspacePinGraphRules,
  normalizePinGraphRules,
  DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC,
  resolveEffectiveExecutionMode,
  evaluateOvernightTailCutoff
};

export const DEFAULT_WORKSPACE_ID = 1;
export const WORKSPACE_COOKIE_NAME = 'pae_workspace_id';
export const VALID_TRACKING_SOURCES = Object.freeze(['search', 'newborn', 'related']);
export const VALID_WATCHLIST_TYPES = Object.freeze(['creator', 'domain', 'pin']);
export const VALID_WATCHLIST_SWEEP_MODES = Object.freeze(['metrics_only', 'full_sweep']);
export const VALID_CREATOR_TRACKING_MODES = VALID_WATCHLIST_SWEEP_MODES;
const VALID_WATCHLIST_SWEEP_INTERVALS = Object.freeze([7, 14, 21, 30]);
const VALID_NEWBORN_CADENCE_DAYS = Object.freeze([0, 7, 10, 14, 30]);
export const VALID_TAXONOMY_REFRESH_DAYS = Object.freeze([0, 7, 14, 30]);
const VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS = Object.freeze([14, 30, 60, 90]);
export const VALID_DEFAULT_CAPSULE_MODES = Object.freeze(['smart_compound', 'raw_capsule']);
export const AUTH_MAX_SHARDS_PER_COOKIE_BOUNDS = Object.freeze([1, 6]);
export const DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE = 4;

export const EXTRACTION_TARGET_BOUNDS = Object.freeze({
  search: Object.freeze({ min: 10, max: 1000 }),
  boards_max_boards_per_keyword: Object.freeze({ min: 1, max: 50 }),
  boards_pins_per_board: Object.freeze({ min: 10, max: 400 }),
  idea_page: Object.freeze({ min: 10, max: 1000 }),
  home_feed: Object.freeze({ min: 10, max: 2000 })
});

export const DEFAULT_WORKSPACE_SETTINGS = Object.freeze({
  workspace_id: DEFAULT_WORKSPACE_ID,
  max_pin_age_days: 30,
  min_repin_count: 1500,
  default_serp_top_n: 25,
  auto_track_serp_creators: true,
  guest_only_discovery: false,
  default_newborn_cadence_days: 10,
  taxonomy_refresh_days: 7,
  taxonomy_scope_include_related: true,
  watchlist_daily_metrics_enabled: true,
  watchlist_full_sweep_enabled: true,
  watchlist_sweep_interval_days: 7,
  watchlist_pins_auto_related_enabled: false,
  pin_graph_rules: DEFAULT_WORKSPACE_PIN_GRAPH_RULES,
  auth_max_concurrent_shards_per_cookie: DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE,
  retention_enabled: false,
  retention_days: 95,
  capture_promoted_ads: false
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

export function normalizeTaxonomyRefreshDays(raw, fallback = 7, opts = {}) {
  return normalizeDiscreteInt(raw, fallback, VALID_TAXONOMY_REFRESH_DAYS, 'taxonomy_refresh_days', opts);
}

export function normalizeTaxonomyAnnotationCooldownDays(raw, fallback = 60, opts = {}) {
  return normalizeDiscreteInt(raw, fallback, VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS, 'taxonomy_annotation_cooldown_days', opts);
}

export function normalizeTaxonomyScopeIncludeRelated(raw, fallback = true, opts = {}) {
  return normalizeStrictBool(raw, fallback, 'taxonomy_scope_include_related', opts);
}

/**
 * Normalizes `auth_max_concurrent_shards_per_cookie` into strict safe bounds `[1..6]` (default `4`).
 * Any invalid, empty, boolean, non-finite, `< 1` (including legacy `0`), or `> 6` (including legacy `7..20`)
 * value maps directly to the validated fallback (`4`), NEVER clamping `0 -> 1` or `20 -> 6`.
 */
export function normalizeAuthMaxShardsPerCookie(raw, fallback = DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE) {
  const [minCap, maxCap] = AUTH_MAX_SHARDS_PER_COOKIE_BOUNDS;
  const parsedFallback = parseStrictFiniteNumber(fallback);
  const roundedFallback = parsedFallback === null ? null : Math.round(parsedFallback);
  const safeFallback = roundedFallback !== null && roundedFallback >= minCap && roundedFallback <= maxCap
    ? roundedFallback
    : DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE;
  const parsed = parseStrictFiniteNumber(raw);
  if (parsed === null) return safeFallback;
  const rounded = Math.round(parsed);
  return rounded >= minCap && rounded <= maxCap ? rounded : safeFallback;
}

const RETIRED_WORKSPACE_SETTING_KEYS = Object.freeze([
  'min_save_count',
  'default_capsule_mode',
  'newborn_max_daily_campaigns',
  'extraction_targets',
  'watchlist_pins_related_limit',
  'taxonomy_annotation_cooldown_days',
  'taxonomy_unmapped_retry_days',
  'taxonomy_min_annotation_pins',
  'empty_annotation_retry_enabled',
  'empty_annotation_retry_days'
]);
const RETIRED_PIN_GRAPH_RULE_KEYS = Object.freeze(['match_mode', 'max_pages', 'seed_dedup_days']);
const WORKSPACE_SETTINGS_INT_BOUNDS = Object.freeze({
  default_serp_top_n: Object.freeze([5, 50]),
  max_pin_age_days: Object.freeze([1, 3650]),
  min_repin_count: Object.freeze([0, 10_000_000]),
  auth_max_concurrent_shards_per_cookie: AUTH_MAX_SHARDS_PER_COOKIE_BOUNDS,
  retention_days: Object.freeze([30, 3650])
});
const PIN_GRAPH_INT_BOUNDS = Object.freeze({
  min_saves: [0, 10_000_000], min_repins: [0, 10_000_000], max_pin_age_days: [1, 3650]
});
const STRICT = { strict: true };
const EXT_TAXONOMY_VALIDATORS = Object.freeze([
  ['taxonomy_refresh_days', normalizeTaxonomyRefreshDays],
  ['taxonomy_scope_include_related', normalizeTaxonomyScopeIncludeRelated]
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
 * Rejects retired operational micro-knobs AND any out-of-range / off-enum / mistyped setting
 * with HTTP 400 `BAD_REQUEST` (zero silent clamping).
 */
export function assertWorkspaceSettingsPatchBounds(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw settingsBadRequest('Settings patch must be a JSON object.');
  for (const retiredKey of RETIRED_WORKSPACE_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, retiredKey) && patch[retiredKey] !== undefined) {
      throw settingsBadRequest(`Setting '${retiredKey}' has been retired and internalized.`);
    }
  }
  for (const [field, bounds] of Object.entries(WORKSPACE_SETTINGS_INT_BOUNDS)) assertBoundedSettingInt(patch[field], bounds, field);
  assertSettingEnum(patch.default_newborn_cadence_days, VALID_NEWBORN_CADENCE_DAYS, 'default_newborn_cadence_days');
  assertSettingEnum(patch.watchlist_sweep_interval_days, VALID_WATCHLIST_SWEEP_INTERVALS, 'watchlist_sweep_interval_days');
  for (const k of ['auto_track_serp_creators', 'guest_only_discovery', 'watchlist_daily_metrics_enabled', 'watchlist_full_sweep_enabled', 'watchlist_pins_auto_related_enabled', 'retention_enabled', 'capture_promoted_ads']) {
    assertSettingBool(patch[k], k);
  }
  for (const [extKey, norm] of EXT_TAXONOMY_VALIDATORS) {
    if (patch[extKey] !== undefined) norm(patch[extKey], undefined, STRICT);
  }
  assertSettingObject(patch.pin_graph_rules, 'pin_graph_rules');
  const pg = patch.pin_graph_rules || {};
  for (const retiredPgKey of RETIRED_PIN_GRAPH_RULE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(pg, retiredPgKey) && pg[retiredPgKey] !== undefined) {
      throw settingsBadRequest(`Setting 'pin_graph_rules.${retiredPgKey}' has been retired and internalized.`);
    }
  }
  for (const [k, b] of Object.entries(PIN_GRAPH_INT_BOUNDS)) assertBoundedSettingInt(pg[k], b, `pin_graph_rules.${k}`);
  assertSettingBool(pg.linkless_only, 'pin_graph_rules.linkless_only');
  if (pg.engine_mode !== '') assertSettingEnum(pg.engine_mode, VALID_RELATED_PIN_ENGINE_MODES, 'pin_graph_rules.engine_mode');
}

/**
 * Builds the canonical `workspace_settings.extraction_targets` JSON object for fresh workspace
 * initialization (storing live taxonomy workspace settings while keeping DB JSONB schema intact).
 */
export function buildDefaultExtractionTargetsForDb() {
  return {
    taxonomy_refresh_days: DEFAULT_WORKSPACE_SETTINGS.taxonomy_refresh_days,
    taxonomy_scope_include_related: DEFAULT_WORKSPACE_SETTINGS.taxonomy_scope_include_related
  };
}

/**
 * Canonical SSOT helper computing `zone_routing_mode` across all `/api/workspaces/cookies*`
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
