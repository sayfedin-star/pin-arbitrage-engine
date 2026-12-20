/**
 * src/routes/workspaces-settings-payload.mjs
 *
 * Layer-5 Workspace Settings Payload Enricher & Partial-Patch Normalizer.
 * Unifies Discovery Studio catalogs, schedule evaluation, and strictly non-secret
 * `cookie_status` onto canonical `GET / PATCH /api/workspaces/settings`.
 */

import { createHttpError } from '../http/security-and-response.mjs';
import { workspaceSettingsBootstrapCache } from '../lib/cache-registry.mjs';
import {
  assertWorkspaceSettingsPatchBounds,
  normalizeWatchlistPinsRelatedLimit
} from '../modules/workspaces/settings-helpers.mjs';
import {
  DEFAULT_WORKSPACE_ID, VALID_WATCHLIST_SWEEP_INTERVALS, VALID_NEWBORN_CADENCE_DAYS,
  VALID_TAXONOMY_REFRESH_DAYS, VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS, VALID_TAXONOMY_UNMAPPED_RETRY_DAYS,
  VALID_TAXONOMY_MIN_ANNOTATION_PINS, VALID_RELATED_PIN_ENGINE_MODES, VALID_DEFAULT_CAPSULE_MODES,
  VALID_EMPTY_ANNOTATION_RETRY_DAYS, parsePositiveWorkspaceId, normalizeTaxonomyRefreshDays,
  normalizeTaxonomyAnnotationCooldownDays, normalizeTaxonomyUnmappedRetryDays,
  normalizeTaxonomyMinAnnotationPins, normalizeTaxonomyScopeIncludeRelated,
  normalizeEmptyAnnotationRetryEnabled, normalizeEmptyAnnotationRetryDays, normalizeDefaultCapsuleMode,
  buildRelatedPinsStatus, getWorkspaceSettingsBundle, buildZoneAGuardTelemetry
} from '../modules/workspaces/context.mjs';
import {
  getNewbornSettings, evaluateAutomationSchedule, getNewbornCookieStatus
} from '../modules/newborn/settings.mjs';
import { getSqlInstanceTag, hasOwn, isPlainObj } from './route-helpers.mjs';

const toIsoOrStr = (v) => (v instanceof Date ? v.toISOString() : (v !== null && v !== undefined && v !== '' ? String(v) : null));

function sanitizeCookieStatusWire(raw, wsSettings = null, poolSummary = null) {
  const hasCookie = Boolean(raw?.has_cookie);
  const misconfigured = raw?.misconfigured === true;
  const cookieHealth = misconfigured
    ? 'decrypt_failed'
    : String(poolSummary?.cookie_health || wsSettings?.cookie_health || (hasCookie ? 'untested' : 'missing'));
  const checkedAt = poolSummary?.cookie_checked_at ?? wsSettings?.cookie_checked_at;
  const lastErr = poolSummary?.cookie_last_error ?? wsSettings?.cookie_last_error;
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
    cookie_checked_at: toIsoOrStr(checkedAt),
    cookie_last_error: misconfigured
      ? String(raw?.error_code || lastErr || 'SECRET_DECRYPT_FAILED')
      : (lastErr ? String(lastErr) : null),
    pool_size: Number(poolSummary?.pool_size ?? wsSettings?.pool_size ?? 0),
    enabled_count: Number(poolSummary?.enabled_count ?? wsSettings?.enabled_count ?? 0),
    healthy_count: Number(poolSummary?.healthy_count ?? wsSettings?.healthy_count ?? 0),
    cooling_count: Number(poolSummary?.cooling_count ?? wsSettings?.cooling_count ?? 0),
    expired_count: Number(poolSummary?.expired_count ?? wsSettings?.expired_count ?? 0)
  };
}

export function normalizeWorkspaceSettingsPatchBody(body) {
  if (!isPlainObj(body)) throw createHttpError(400, 'Request body must be a JSON object.', { code: 'BAD_REQUEST' });
  if (hasOwn(body, 'settings') && body.settings !== undefined && !isPlainObj(body.settings)) {
    throw createHttpError(400, '"settings" must be a JSON object.', { code: 'BAD_REQUEST' });
  }
  const src = isPlainObj(body.settings) ? body.settings : body;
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
  assertWorkspaceSettingsPatchBounds(out);
  return out;
}

export async function buildEnrichedWorkspaceSettingsResponse(sql, workspaceId, { env = process.env, savedSettings = null } = {}) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const bundle = await getWorkspaceSettingsBundle(sql, numericWid, { includeNewborn: true, includeCookieEnc: true, env });
  const rawSettings = savedSettings || bundle.wsSettings;
  const preloadedRow = bundle.newbornSettings || (rawSettings ? {
    max_pin_age_days: rawSettings.max_pin_age_days,
    min_repin_count: rawSettings.min_repin_count, min_save_count: rawSettings.min_save_count,
    guest_only_discovery: rawSettings.guest_only_discovery, extraction_targets: rawSettings.extraction_targets,
    pin_graph_rules: rawSettings.pin_graph_rules,
    last_discovery_run_at: rawSettings.last_discovery_run_at ?? null,
    last_watchlist_poll_at: rawSettings.last_watchlist_poll_at ?? null,
    updated_at: rawSettings.updated_at
  } : null);
  const [nbSettings, rawCookieStatus] = await Promise.all([
    getNewbornSettings(sql, { workspaceId: numericWid, preloadedRow }),
    getNewbornCookieStatus(sql, env, { workspaceId: numericWid, resolvedCookie: bundle.resolvedCookie, wsSettings: sql ? rawSettings : null })
  ]);
  const schedule = evaluateAutomationSchedule(nbSettings);
  const cookieStatus = sanitizeCookieStatusWire(rawCookieStatus, sql ? rawSettings : null, bundle.cookiePoolSummary);
  const relatedPinsStatus = rawSettings?.related_pins_status || buildRelatedPinsStatus(rawSettings?.pin_graph_rules);
  const pickBool = (k, d) => (typeof rawSettings?.[k] === 'boolean' ? rawSettings[k] : d);
  const rawMaxShards = Number(rawSettings?.auth_max_concurrent_shards_per_cookie);
  const authMaxConcurrentShardsPerCookie = Number.isInteger(rawMaxShards) && rawMaxShards >= 0 && rawMaxShards <= 20 ? rawMaxShards : 4;
  const projected = {
    guest_only_discovery: pickBool('guest_only_discovery', false),
    default_taxonomy_refresh_days: normalizeTaxonomyRefreshDays(rawSettings?.default_taxonomy_refresh_days, 7),
    taxonomy_annotation_cooldown_days: normalizeTaxonomyAnnotationCooldownDays(rawSettings?.taxonomy_annotation_cooldown_days, 60),
    taxonomy_unmapped_retry_days: normalizeTaxonomyUnmappedRetryDays(rawSettings?.taxonomy_unmapped_retry_days, 30),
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
    auth_max_concurrent_shards_per_cookie: authMaxConcurrentShardsPerCookie,
    related_pins_status: relatedPinsStatus
  };
  const { cookie_enc: _ce, cookie_fingerprint: _cf, rawCookie: _r, cookie: _c, ...safeRaw } = isPlainObj(rawSettings) ? rawSettings : {};
  const settings = {
    ...safeRaw,
    workspace_id: parsePositiveWorkspaceId(safeRaw.workspace_id) || numericWid,
    ...projected,
    pool_size: cookieStatus.pool_size,
    enabled_count: cookieStatus.enabled_count,
    healthy_count: cookieStatus.healthy_count,
    cooling_count: cookieStatus.cooling_count,
    expired_count: cookieStatus.expired_count
  };
  const zoneAGuard = bundle.zoneAGuard || buildZoneAGuardTelemetry([]);
  return {
    success: true, workspace_id: numericWid, ...projected,
    pin_graph_rules: settings.pin_graph_rules || null, schedule, cookie_status: cookieStatus,
    zone_a_guard: zoneAGuard,
    valid_watchlist_sweep_intervals: VALID_WATCHLIST_SWEEP_INTERVALS, valid_newborn_cadence_days: VALID_NEWBORN_CADENCE_DAYS,
    valid_taxonomy_refresh_days: VALID_TAXONOMY_REFRESH_DAYS, valid_taxonomy_annotation_cooldown_days: VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS,
    valid_taxonomy_unmapped_retry_days: VALID_TAXONOMY_UNMAPPED_RETRY_DAYS, valid_taxonomy_min_annotation_pins: VALID_TAXONOMY_MIN_ANNOTATION_PINS,
    valid_related_pin_engine_modes: VALID_RELATED_PIN_ENGINE_MODES, valid_default_capsule_modes: VALID_DEFAULT_CAPSULE_MODES,
    valid_empty_annotation_retry_days: VALID_EMPTY_ANNOTATION_RETRY_DAYS, settings
  };
}

/**
 * Cache-backed SSR bootstrap reader for canonical workspace settings (0 SQL on warm hits).
 */
export async function getCachedWorkspaceSettingsBootstrap(sql, workspaceId, { env = process.env, bypassCache = false } = {}) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') return await buildEnrichedWorkspaceSettingsResponse(null, numericWid, { env });
  return await workspaceSettingsBootstrapCache.getOrFetch(
    `ws:${numericWid}:sql:${getSqlInstanceTag(sql)}:settings`,
    () => buildEnrichedWorkspaceSettingsResponse(sql, numericWid, { env }),
    { ttlMs: 15_000, forceRefresh: bypassCache }
  );
}
