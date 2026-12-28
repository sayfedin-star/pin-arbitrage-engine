/**
 * src/routes/workspaces-settings-payload.mjs
 *
 * Layer-5 Lean SSOT Workspace Settings Payload Enricher & Partial-Patch Normalizer.
 * Serves strictly `{ success, workspace_id, settings, cookie_status, zone_a_guard }` on
 * `GET / PATCH /api/workspaces/settings` (zero top-level duplicated settings, zero `valid_*`,
 * zero legacy PATCH aliases, zero duplicated cookie counters on `settings`).
 */

import { createHttpError } from '../http/security-and-response.mjs';
import { workspaceSettingsBootstrapCache } from '../lib/cache-registry.mjs';
import {
  AUTO_ADAPTIVE_SHARDS_PER_COOKIE,
  MANUAL_SHARDS_PER_COOKIE_MIN,
  MANUAL_SHARDS_PER_COOKIE_MAX,
  normalizeManualShardsPerCookie,
  computeAutoAdaptiveShardsPerCookie,
  shouldWarnManualShardCapAntiBan
} from '../lib/cookie-runtime-policy.mjs';
import {
  assertWorkspaceSettingsPatchBounds,
  normalizeWatchlistSweepInterval
} from '../modules/workspaces/settings-helpers.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  parsePositiveWorkspaceId,
  normalizeNewbornCadenceDays,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyScopeIncludeRelated,
  normalizeWorkspacePinGraphRules,
  getWorkspaceSettingsBundle,
  buildZoneAGuardTelemetry
} from '../modules/workspaces/context.mjs';
import { getNewbornCookieStatus } from '../modules/newborn/settings.mjs';
import { getSqlInstanceTag, hasOwn, isPlainObj } from './route-helpers.mjs';

const toIsoOrStr = (v) => (v instanceof Date ? v.toISOString() : (v !== null && v !== undefined && v !== '' ? String(v) : null));

function assertValidManualShardsPerCookiePatchValue(raw) {
  if (raw === undefined || raw === null) return;
  const isStrictIntString = typeof raw === 'string' && /^\s*-?\d+\s*$/.test(raw);
  const isNumeric = typeof raw === 'number';
  const normalized = (isNumeric || isStrictIntString) ? normalizeManualShardsPerCookie(raw, null) : null;
  if (normalized === null || normalized < MANUAL_SHARDS_PER_COOKIE_MIN || normalized > MANUAL_SHARDS_PER_COOKIE_MAX) {
    throw createHttpError(
      400,
      `Invalid auth_max_concurrent_shards_per_cookie. Expected null (Auto Adaptive) or integer between ${MANUAL_SHARDS_PER_COOKIE_MIN} and ${MANUAL_SHARDS_PER_COOKIE_MAX}.`,
      { code: 'BAD_REQUEST' }
    );
  }
}

function sanitizeCookieStatusWire(raw, wsSettings = null, poolSummary = null) {
  const hasCookie = Boolean(raw?.has_cookie);
  const misconfigured = raw?.misconfigured === true;
  const cookieHealth = misconfigured
    ? 'decrypt_failed'
    : String(poolSummary?.cookie_health || (hasCookie ? 'untested' : 'missing'));
  const checkedAt = poolSummary?.cookie_checked_at ?? null;
  const lastErr = poolSummary?.cookie_last_error ?? null;
  const healthyCount = Number(poolSummary?.healthy_count ?? 0);
  const wsHasManualKey = isPlainObj(wsSettings) && hasOwn(wsSettings, 'auth_max_concurrent_shards_per_cookie');
  const poolHasManualKey = isPlainObj(poolSummary) && hasOwn(poolSummary, 'auth_max_concurrent_shards_per_cookie');
  const rawManualShards = wsHasManualKey
    ? wsSettings.auth_max_concurrent_shards_per_cookie
    : (poolHasManualKey ? poolSummary.auth_max_concurrent_shards_per_cookie : AUTO_ADAPTIVE_SHARDS_PER_COOKIE);
  const manualShards = normalizeManualShardsPerCookie(rawManualShards, AUTO_ADAPTIVE_SHARDS_PER_COOKIE);
  const poolManualShards = poolHasManualKey
    ? normalizeManualShardsPerCookie(poolSummary.auth_max_concurrent_shards_per_cookie, AUTO_ADAPTIVE_SHARDS_PER_COOKIE)
    : AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
  const autoAdaptiveShards = manualShards === null;
  const hasMatchingPoolEffective = (
    autoAdaptiveShards
    && poolManualShards === null
    && Number.isInteger(Number(poolSummary?.effective_shards_per_cookie))
    && Number(poolSummary?.effective_shards_per_cookie) >= 1
  );
  const effectiveShards = manualShards !== null
    ? manualShards
    : (hasMatchingPoolEffective
        ? Number(poolSummary.effective_shards_per_cookie)
        : computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: healthyCount }));
  const antiBanWarning = shouldWarnManualShardCapAntiBan({
    healthyCookieCount: healthyCount,
    manualShardsPerCookie: manualShards
  });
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
    pool_size: Number(poolSummary?.pool_size ?? 0),
    enabled_count: Number(poolSummary?.enabled_count ?? 0),
    healthy_count: healthyCount,
    cooling_count: Number(poolSummary?.cooling_count ?? 0),
    expired_count: Number(poolSummary?.expired_count ?? 0),
    auth_max_concurrent_shards_per_cookie: manualShards,
    auto_adaptive_shards: autoAdaptiveShards,
    effective_shards_per_cookie: effectiveShards,
    anti_ban_warning: antiBanWarning
  };
}

export function normalizeWorkspaceSettingsPatchBody(body) {
  if (!isPlainObj(body)) throw createHttpError(400, 'Request body must be a JSON object.', { code: 'BAD_REQUEST' });
  if (hasOwn(body, 'settings') && body.settings !== undefined && !isPlainObj(body.settings)) {
    throw createHttpError(400, '"settings" must be a JSON object.', { code: 'BAD_REQUEST' });
  }
  const src = isPlainObj(body.settings) ? body.settings : body;
  const out = { ...src };
  if (hasOwn(out, 'auth_max_concurrent_shards_per_cookie')) {
    assertValidManualShardsPerCookiePatchValue(out.auth_max_concurrent_shards_per_cookie);
  }
  assertWorkspaceSettingsPatchBounds(out);
  return out;
}

function clampSettingInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function projectWorkspaceSettingsScalars(
  rawSettings,
  fallbackWorkspaceId = DEFAULT_WORKSPACE_ID,
  { includePinGraphRules = false, includeUpdatedAt = false } = {}
) {
  const src = isPlainObj(rawSettings) ? rawSettings : {};
  const numericWid = parsePositiveWorkspaceId(src.workspace_id) || parsePositiveWorkspaceId(fallbackWorkspaceId) || DEFAULT_WORKSPACE_ID;
  const pickBool = (k, d) => (typeof src[k] === 'boolean' ? src[k] : d);
  const out = {
    workspace_id: numericWid,
    max_pin_age_days: clampSettingInt(src.max_pin_age_days, DEFAULT_WORKSPACE_SETTINGS.max_pin_age_days, 1, 3650),
    min_repin_count: clampSettingInt(src.min_repin_count, DEFAULT_WORKSPACE_SETTINGS.min_repin_count, 0, 10_000_000),
    default_serp_top_n: clampSettingInt(src.default_serp_top_n, DEFAULT_WORKSPACE_SETTINGS.default_serp_top_n, 5, 50),
    auto_track_serp_creators: pickBool('auto_track_serp_creators', true),
    guest_only_discovery: pickBool('guest_only_discovery', false),
    default_newborn_cadence_days: normalizeNewbornCadenceDays(src.default_newborn_cadence_days, DEFAULT_WORKSPACE_SETTINGS.default_newborn_cadence_days),
    taxonomy_refresh_days: normalizeTaxonomyRefreshDays(src.taxonomy_refresh_days, DEFAULT_WORKSPACE_SETTINGS.taxonomy_refresh_days),
    taxonomy_scope_include_related: normalizeTaxonomyScopeIncludeRelated(src.taxonomy_scope_include_related, true),
    watchlist_daily_metrics_enabled: pickBool('watchlist_daily_metrics_enabled', true),
    watchlist_full_sweep_enabled: pickBool('watchlist_full_sweep_enabled', true),
    watchlist_sweep_interval_days: normalizeWatchlistSweepInterval(
      src.watchlist_sweep_interval_days,
      DEFAULT_WORKSPACE_SETTINGS.watchlist_sweep_interval_days
    ),
    watchlist_pins_auto_related_enabled: pickBool('watchlist_pins_auto_related_enabled', false),
    auth_max_concurrent_shards_per_cookie: normalizeManualShardsPerCookie(
      src.auth_max_concurrent_shards_per_cookie,
      AUTO_ADAPTIVE_SHARDS_PER_COOKIE
    ),
    retention_enabled: pickBool('retention_enabled', false),
    retention_days: clampSettingInt(src.retention_days, DEFAULT_WORKSPACE_SETTINGS.retention_days, 30, 3650),
    capture_promoted_ads: pickBool('capture_promoted_ads', false)
  };
  if (includePinGraphRules) {
    out.pin_graph_rules = normalizeWorkspacePinGraphRules(src.pin_graph_rules);
  }
  if (includeUpdatedAt && src.updated_at !== undefined) {
    out.updated_at = src.updated_at;
  }
  return out;
}

export async function buildEnrichedWorkspaceSettingsResponse(sql, workspaceId, { env = process.env, savedSettings = null } = {}) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const bundle = await getWorkspaceSettingsBundle(sql, numericWid, { includeNewborn: false, includeCookieEnc: true, env });
  const rawSettings = savedSettings || bundle.wsSettings;
  const rawCookieStatus = await getNewbornCookieStatus(sql, env, {
    workspaceId: numericWid,
    resolvedCookie: bundle.resolvedCookie,
    wsSettings: sql ? rawSettings : null,
    cookiePoolSummary: bundle.cookiePoolSummary
  });
  const cookieStatus = sanitizeCookieStatusWire(rawCookieStatus, sql ? rawSettings : null, bundle.cookiePoolSummary);
  const settings = projectWorkspaceSettingsScalars(rawSettings, numericWid, {
    includePinGraphRules: true,
    includeUpdatedAt: true
  });
  const zoneAGuard = bundle.zoneAGuard || buildZoneAGuardTelemetry([]);
  return {
    success: true,
    workspace_id: numericWid,
    settings,
    cookie_status: cookieStatus,
    zone_a_guard: zoneAGuard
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
