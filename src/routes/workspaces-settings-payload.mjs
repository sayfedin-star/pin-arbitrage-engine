/**
 * src/routes/workspaces-settings-payload.mjs
 *
 * Layer-5 Workspace Settings Payload Enricher & Partial-Patch Normalizer (`< 180 LOC`).
 * Unifies Discovery Studio catalogs, schedule evaluation, and strictly non-secret
 * `cookie_status` onto canonical `GET / PATCH /api/workspaces/settings`.
 */

import { createHttpError } from '../http/security-and-response.mjs';
import { workspaceSettingsBootstrapCache } from '../lib/cache-registry.mjs';
import { normalizeWatchlistPinsRelatedLimit } from '../modules/workspaces/settings-helpers.mjs';
import {
  DEFAULT_WORKSPACE_ID, VALID_WATCHLIST_SWEEP_INTERVALS, VALID_NEWBORN_CADENCE_DAYS,
  VALID_TAXONOMY_REFRESH_DAYS, VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS, VALID_TAXONOMY_UNMAPPED_RETRY_DAYS,
  VALID_TAXONOMY_MIN_ANNOTATION_PINS, VALID_RELATED_PIN_ENGINE_MODES, VALID_DEFAULT_CAPSULE_MODES,
  VALID_EMPTY_ANNOTATION_RETRY_DAYS, parsePositiveWorkspaceId, normalizeTaxonomyRefreshDays,
  normalizeTaxonomyAnnotationCooldownDays, normalizeTaxonomyUnmappedRetryDays, normalizeTaxonomyDailyHarvestLimit,
  normalizeTaxonomyInteractiveSyncLimit, normalizeTaxonomyMinAnnotationPins, normalizeTaxonomyScopeIncludeRelated,
  normalizeEmptyAnnotationRetryEnabled, normalizeEmptyAnnotationRetryDays, normalizeDefaultCapsuleMode,
  buildRelatedPinsStatus, getWorkspaceSettingsBundle
} from '../modules/workspaces/context.mjs';
import {
  SURFACES_CATALOG, VALID_UPLOAD_PROVENANCE, OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES, SUPPORTED_TREND_COUNTRIES,
  getNewbornSettings, evaluateAutomationSchedule, getNewbornCookieStatus
} from '../modules/newborn/settings.mjs';

const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const hasOwn = (o, k) => Boolean(o && Object.prototype.hasOwnProperty.call(o, k));
const toIsoOrStr = (v) => (v instanceof Date ? v.toISOString() : (v !== null && v !== undefined && v !== '' ? String(v) : null));

const sqlInstanceTags = new WeakMap();
let nextSqlInstanceTag = 1;
function getSqlInstanceTag(sql) {
  if (!sql || (typeof sql !== 'function' && typeof sql !== 'object')) return 0;
  let tag = sqlInstanceTags.get(sql);
  if (!tag) {
    tag = nextSqlInstanceTag++;
    sqlInstanceTags.set(sql, tag);
  }
  return tag;
}

function sanitizeCookieStatusWire(raw, wsSettings = null) {
  const hasCookie = Boolean(raw?.has_cookie);
  const misconfigured = raw?.misconfigured === true;
  const cookieHealth = misconfigured ? 'decrypt_failed' : String(wsSettings?.cookie_health || (hasCookie ? 'untested' : 'missing'));
  return {
    has_cookie: hasCookie,
    is_configured: Boolean(raw?.is_configured ?? hasCookie),
    guest_only_discovery: typeof raw?.guest_only_discovery === 'boolean' ? raw.guest_only_discovery : Boolean(wsSettings?.guest_only_discovery === true),
    ...(misconfigured ? { misconfigured: true, status: 'misconfigured', error_code: String(raw?.error_code || 'SECRET_DECRYPT_FAILED') } : {}),
    preview: hasCookie && !misconfigured ? '[CONFIGURED]' : '',
    zone_routing_mode: String(raw?.zone_routing_mode || 'guest_zero_cookie_fallback'),
    auth_surfaces_unlocked: Array.isArray(raw?.auth_surfaces_unlocked) ? raw.auth_surfaces_unlocked.map(String) : [],
    zero_cookie_surfaces: Array.isArray(raw?.zero_cookie_surfaces) ? raw.zero_cookie_surfaces.map(String) : [],
    source: String(raw?.source || 'none'),
    cookie_health: cookieHealth,
    cookie_checked_at: toIsoOrStr(wsSettings?.cookie_checked_at),
    cookie_last_error: misconfigured
      ? String(raw?.error_code || wsSettings?.cookie_last_error || 'SECRET_DECRYPT_FAILED')
      : (wsSettings?.cookie_last_error ? String(wsSettings.cookie_last_error) : null)
  };
}

export function normalizeWorkspaceSettingsPatchBody(body) {
  if (!isPlainObj(body)) throw createHttpError(400, 'Request body must be a JSON object.', { code: 'BAD_REQUEST' });
  if (hasOwn(body, 'settings') && body.settings !== undefined && !isPlainObj(body.settings)) {
    throw createHttpError(400, '"settings" must be a JSON object.', { code: 'BAD_REQUEST' });
  }
  const src = isPlainObj(body.settings) ? body.settings : body;
  if (src.default_serp_top_n !== undefined && src.default_serp_top_n !== null && src.default_serp_top_n !== '' && !parsePositiveWorkspaceId(src.default_serp_top_n)) {
    throw createHttpError(400, 'Valid positive integer default_serp_top_n is required.', { code: 'BAD_REQUEST' });
  }
  if (src.watchlist_pins_related_limit !== undefined && src.watchlist_pins_related_limit !== null && src.watchlist_pins_related_limit !== '' && !parsePositiveWorkspaceId(src.watchlist_pins_related_limit)) {
    throw createHttpError(400, 'Valid positive integer watchlist_pins_related_limit (10-50) is required.', { code: 'BAD_REQUEST' });
  }
  const out = { ...src };
  if (src.qualification !== undefined) {
    if (!isPlainObj(src.qualification)) throw createHttpError(400, 'qualification must be a plain JSON object.', { code: 'BAD_REQUEST' });
    const qAge = src.qualification.max_age_days ?? src.qualification.max_pin_age_days;
    const qRepins = src.qualification.min_repin_count ?? src.qualification.min_repins;
    const qSaves = src.qualification.min_save_count ?? src.qualification.min_saves;
    if (out.max_pin_age_days === undefined && qAge !== undefined) out.max_pin_age_days = qAge;
    if (out.min_repin_count === undefined && qRepins !== undefined) out.min_repin_count = qRepins;
    if (out.min_save_count === undefined && qSaves !== undefined) out.min_save_count = qSaves;
  }
  if (src.discovery !== undefined) {
    if (!isPlainObj(src.discovery)) throw createHttpError(400, 'discovery must be a plain JSON object.', { code: 'BAD_REQUEST' });
    if (out.guest_only_discovery === undefined && src.discovery.guest_only_discovery !== undefined) {
      out.guest_only_discovery = src.discovery.guest_only_discovery;
    }
    const rawEngine = src.discovery.related_engine_mode ?? src.discovery.engine_mode;
    if (rawEngine !== undefined && (out.pin_graph_rules === undefined || isPlainObj(out.pin_graph_rules)) && out.pin_graph_rules?.engine_mode === undefined) {
      out.pin_graph_rules = { ...(out.pin_graph_rules || {}), engine_mode: rawEngine };
    }
  }
  return out;
}

export async function buildEnrichedWorkspaceSettingsResponse(sql, workspaceId, { env = process.env, savedSettings = null } = {}) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const bundle = await getWorkspaceSettingsBundle(sql, numericWid, { includeNewborn: true, includeCookieEnc: true, env });
  const rawSettings = savedSettings || bundle.wsSettings;
  const preloadedRow = bundle.newbornSettings || (rawSettings ? {
    newborn_settings: null, max_pin_age_days: rawSettings.max_pin_age_days,
    min_repin_count: rawSettings.min_repin_count, min_save_count: rawSettings.min_save_count,
    guest_only_discovery: rawSettings.guest_only_discovery, extraction_targets: rawSettings.extraction_targets,
    pin_graph_rules: rawSettings.pin_graph_rules, updated_at: rawSettings.updated_at
  } : null);
  const [nbSettings, rawCookieStatus] = await Promise.all([
    getNewbornSettings(sql, { workspaceId: numericWid, preloadedRow }),
    getNewbornCookieStatus(sql, env, { workspaceId: numericWid, resolvedCookie: bundle.resolvedCookie, wsSettings: sql ? rawSettings : null })
  ]);
  const schedule = evaluateAutomationSchedule(nbSettings);
  const cookieStatus = sanitizeCookieStatusWire(rawCookieStatus, sql ? rawSettings : null);
  const relatedPinsStatus = rawSettings?.related_pins_status || buildRelatedPinsStatus(rawSettings?.pin_graph_rules);
  const pickBool = (k, d) => (typeof rawSettings?.[k] === 'boolean' ? rawSettings[k] : d);
  const projected = {
    guest_only_discovery: pickBool('guest_only_discovery', false),
    default_taxonomy_refresh_days: normalizeTaxonomyRefreshDays(rawSettings?.default_taxonomy_refresh_days, 7),
    taxonomy_annotation_cooldown_days: normalizeTaxonomyAnnotationCooldownDays(rawSettings?.taxonomy_annotation_cooldown_days, 60),
    taxonomy_unmapped_retry_days: normalizeTaxonomyUnmappedRetryDays(rawSettings?.taxonomy_unmapped_retry_days, 30),
    taxonomy_daily_harvest_limit: normalizeTaxonomyDailyHarvestLimit(rawSettings?.taxonomy_daily_harvest_limit, 1500),
    taxonomy_interactive_sync_limit: normalizeTaxonomyInteractiveSyncLimit(rawSettings?.taxonomy_interactive_sync_limit, 5000),
    taxonomy_min_annotation_pins: normalizeTaxonomyMinAnnotationPins(rawSettings?.taxonomy_min_annotation_pins, 1),
    taxonomy_scope_include_related: normalizeTaxonomyScopeIncludeRelated(rawSettings?.taxonomy_scope_include_related, true),
    empty_annotation_retry_enabled: normalizeEmptyAnnotationRetryEnabled(rawSettings?.empty_annotation_retry_enabled, true),
    empty_annotation_retry_days: normalizeEmptyAnnotationRetryDays(rawSettings?.empty_annotation_retry_days, 7),
    default_capsule_mode: normalizeDefaultCapsuleMode(rawSettings?.default_capsule_mode, 'smart_compound'),
    watchlist_daily_metrics_enabled: pickBool('watchlist_daily_metrics_enabled', true),
    watchlist_full_sweep_enabled: pickBool('watchlist_full_sweep_enabled', true),
    watchlist_sweep_interval_days: Number(rawSettings?.watchlist_sweep_interval_days ?? 7),
    watchlist_pins_auto_related_enabled: pickBool('watchlist_pins_auto_related_enabled', false),
    watchlist_pins_related_limit: normalizeWatchlistPinsRelatedLimit(rawSettings?.watchlist_pins_related_limit, 30),
    related_pins_status: relatedPinsStatus
  };
  const { pinterest_cookie_enc: _e, newborn_settings: _n, rawCookie: _r, cookie: _c, ...safeRaw } = isPlainObj(rawSettings) ? rawSettings : {};
  const settings = { ...safeRaw, workspace_id: parsePositiveWorkspaceId(safeRaw.workspace_id) || numericWid, ...projected };
  return {
    success: true, workspace_id: numericWid, ...projected,
    pin_graph_rules: settings.pin_graph_rules || null, schedule, cookie_status: cookieStatus,
    surfaces_catalog: SURFACES_CATALOG, valid_upload_provenance: VALID_UPLOAD_PROVENANCE,
    l1_interests_catalog: OFFICIAL_L1_INTERESTS, supported_trend_types: SUPPORTED_TREND_TYPES,
    supported_countries: SUPPORTED_TREND_COUNTRIES,
    valid_watchlist_sweep_intervals: VALID_WATCHLIST_SWEEP_INTERVALS, valid_newborn_cadence_days: VALID_NEWBORN_CADENCE_DAYS,
    valid_taxonomy_refresh_days: VALID_TAXONOMY_REFRESH_DAYS, valid_taxonomy_annotation_cooldown_days: VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS,
    valid_taxonomy_unmapped_retry_days: VALID_TAXONOMY_UNMAPPED_RETRY_DAYS, valid_taxonomy_min_annotation_pins: VALID_TAXONOMY_MIN_ANNOTATION_PINS,
    valid_related_pin_engine_modes: VALID_RELATED_PIN_ENGINE_MODES, valid_default_capsule_modes: VALID_DEFAULT_CAPSULE_MODES,
    valid_empty_annotation_retry_days: VALID_EMPTY_ANNOTATION_RETRY_DAYS, settings
  };
}

/**
 * Cache-backed SSR bootstrap reader for canonical workspace settings (0 SQL on warm hits).
 * Evicted deterministically on settings/cookie/workspace mutations via `workspaceSettingsBootstrapCache`.
 */
export async function getCachedWorkspaceSettingsBootstrap(
  sql,
  workspaceId,
  { env = process.env, bypassCache = false } = {}
) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    return await buildEnrichedWorkspaceSettingsResponse(null, numericWid, { env });
  }
  const cacheKey = `ws:${numericWid}:sql:${getSqlInstanceTag(sql)}:settings`;
  return await workspaceSettingsBootstrapCache.getOrFetch(
    cacheKey,
    () => buildEnrichedWorkspaceSettingsResponse(sql, numericWid, { env }),
    { ttlMs: 15_000, forceRefresh: bypassCache }
  );
}
