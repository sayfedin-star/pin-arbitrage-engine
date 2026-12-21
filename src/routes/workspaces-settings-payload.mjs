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
  assertWorkspaceSettingsPatchBounds,
  normalizeWatchlistPinsRelatedLimit
} from '../modules/workspaces/settings-helpers.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyAnnotationCooldownDays,
  normalizeTaxonomyUnmappedRetryDays,
  normalizeTaxonomyMinAnnotationPins,
  normalizeTaxonomyScopeIncludeRelated,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays,
  normalizeDefaultCapsuleMode,
  getWorkspaceSettingsBundle,
  buildZoneAGuardTelemetry
} from '../modules/workspaces/context.mjs';
import { getNewbornCookieStatus } from '../modules/newborn/settings.mjs';
import { getSqlInstanceTag, hasOwn, isPlainObj } from './route-helpers.mjs';

const toIsoOrStr = (v) => (v instanceof Date ? v.toISOString() : (v !== null && v !== undefined && v !== '' ? String(v) : null));

function sanitizeCookieStatusWire(raw, wsSettings = null, poolSummary = null) {
  const hasCookie = Boolean(raw?.has_cookie);
  const misconfigured = raw?.misconfigured === true;
  const cookieHealth = misconfigured
    ? 'decrypt_failed'
    : String(poolSummary?.cookie_health || (hasCookie ? 'untested' : 'missing'));
  const checkedAt = poolSummary?.cookie_checked_at ?? null;
  const lastErr = poolSummary?.cookie_last_error ?? null;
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
    healthy_count: Number(poolSummary?.healthy_count ?? 0),
    cooling_count: Number(poolSummary?.cooling_count ?? 0),
    expired_count: Number(poolSummary?.expired_count ?? 0)
  };
}

export function normalizeWorkspaceSettingsPatchBody(body) {
  if (!isPlainObj(body)) throw createHttpError(400, 'Request body must be a JSON object.', { code: 'BAD_REQUEST' });
  if (hasOwn(body, 'settings') && body.settings !== undefined && !isPlainObj(body.settings)) {
    throw createHttpError(400, '"settings" must be a JSON object.', { code: 'BAD_REQUEST' });
  }
  const src = isPlainObj(body.settings) ? body.settings : body;
  const out = { ...src };
  assertWorkspaceSettingsPatchBounds(out);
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
  const pickBool = (k, d) => (typeof rawSettings?.[k] === 'boolean' ? rawSettings[k] : d);
  const rawMaxShards = Number(rawSettings?.auth_max_concurrent_shards_per_cookie);
  const authMaxConcurrentShardsPerCookie = Number.isInteger(rawMaxShards) && rawMaxShards >= 0 && rawMaxShards <= 20 ? rawMaxShards : 4;
  const {
    cookie_enc: _ce, cookie_fingerprint: _cf, rawCookie: _r, cookie: _c,
    has_cookie: _hc, cookie_health: _ch, cookie_checked_at: _cca, cookie_last_error: _cle,
    pool_size: _ps, enabled_count: _ec, healthy_count: _hlc, cooling_count: _cc, expired_count: _exc,
    execution_mode: _em, related_pins_status: _rps, default_taxonomy_refresh_days: _dtrd,
    ...safeRaw
  } = isPlainObj(rawSettings) ? rawSettings : {};
  const settings = {
    ...safeRaw,
    workspace_id: parsePositiveWorkspaceId(safeRaw.workspace_id) || numericWid,
    guest_only_discovery: pickBool('guest_only_discovery', false),
    taxonomy_refresh_days: normalizeTaxonomyRefreshDays(rawSettings?.taxonomy_refresh_days, 7),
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
    auth_max_concurrent_shards_per_cookie: authMaxConcurrentShardsPerCookie
  };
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
