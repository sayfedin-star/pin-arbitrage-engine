/**
 * src/modules/newborn/preflight-surfaces.mjs
 *
 * Layer-4b Pre-Flight Guest-Dead Surface Validation (`< 160 LOC`).
 * Extracted from `rehunt-scheduler.mjs` to keep both modules comfortably `< 400 LOC`.
 */

import { normalizeManualShardsPerCookie } from '../../lib/cookie-runtime-policy.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  getWorkspaceSettingsBundle,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import {
  SURFACES_CATALOG,
  resolveEffectiveNewbornSettings,
  resolveNewbornRawCookie
} from './settings.mjs';
import { applyWorkspaceExtractionTargetsToSettings } from './harvester-db.mjs';
import { deepClonePlain } from './fleet-work-units.mjs';

const GUEST_SUPPORTED_BY_SURFACE = new Map(
  SURFACES_CATALOG.map((s) => [s.id, Boolean(s.guest_fallback_supported)])
);

const PRIMARY_DISCOVERY_SURFACES = [
  'pin_serp_capsules',
  'ideas_feeds',
  'fresh_boards',
  'board_feed',
  'board_more_ideas',
  'home_feed'
];

/**
 * Validates that requested Newborn surfaces can execute given the workspace's active Pinterest
 * cookie state BEFORE dispatching a GitHub Actions Fleet runner or direct background job.
 *
 * - Blocks with HTTP 400 (`NO_DISCOVERY_SURFACES_ENABLED`) in BOTH auth & guest modes when 0
 *   primary discovery surfaces are enabled.
 * - Blocks with HTTP 400 (`PREFLIGHT_AUTH_COOKIE_REQUIRED`) when ONLY guest-dead surfaces
 *   (e.g. `home_feed`) are enabled and no valid cookie exists.
 * - When guest-capable surfaces remain, strips guest-dead surfaces (`home_feed`,
 *   `board_more_ideas` -> promotes `board_feed` fallback when `fresh_boards` is enabled) and
 *   returns structured `preflight_warnings`.
 */
export async function validateNewbornPreflightSurfaces(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  env = null,
  settingsOverrides = null,
  rawCookieOverride = null,
  wsSettings: preloadedWsSettings = null,
  resolvedCookie: preloadedResolvedCookie = null,
  cookiePoolSummary: preloadedPoolSummary = null,
  preloadedRow = undefined
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const hasCookieOverride = rawCookieOverride !== null && rawCookieOverride !== undefined;
  const needCookieEnc = !hasCookieOverride && !preloadedResolvedCookie;
  const needBundle = Boolean(
    sql && typeof sql === 'function' &&
    (!preloadedWsSettings || needCookieEnc || preloadedRow === undefined)
  );
  const bundle = needBundle
    ? await getWorkspaceSettingsBundle(sql, wid, {
        includeNewborn: preloadedRow === undefined,
        includeCookieEnc: needCookieEnc,
        env: env || {}
      })
    : null;

  const resolvedCookie = hasCookieOverride
    ? { rawCookie: String(rawCookieOverride).trim(), source: 'override' }
    : (preloadedResolvedCookie || bundle?.resolvedCookie || await resolveNewbornRawCookie(sql, env || {}, { workspaceId: wid }));

  const wsSettings = preloadedWsSettings || bundle?.wsSettings || null;
  const poolSummary = preloadedPoolSummary || bundle?.cookiePoolSummary || wsSettings || null;
  const effectivePreloadedRow = preloadedRow !== undefined ? preloadedRow : bundle?.newbornSettings;

  const effectiveGuestOnly = typeof settingsOverrides?.discovery?.guest_only_discovery === 'boolean'
    ? settingsOverrides.discovery.guest_only_discovery
    : Boolean(wsSettings?.guest_only_discovery === true);
  const cookieHealth = String(poolSummary?.cookie_health ?? wsSettings?.cookie_health ?? '').toLowerCase();
  const poolSize = Number(poolSummary?.pool_size ?? wsSettings?.pool_size ?? 0);
  const healthyCount = Number(poolSummary?.healthy_count ?? wsSettings?.healthy_count ?? 0);
  const coolingCount = Number(poolSummary?.cooling_count ?? wsSettings?.cooling_count ?? 0);
  const expiredCount = Number(poolSummary?.expired_count ?? wsSettings?.expired_count ?? 0);
  const enabledCount = Number(poolSummary?.enabled_count ?? wsSettings?.enabled_count ?? 0);
  const hasPoolCap = Boolean(poolSummary && Object.prototype.hasOwnProperty.call(poolSummary, 'auth_max_concurrent_shards_per_cookie') && poolSummary.auth_max_concurrent_shards_per_cookie !== undefined);
  const hasWsCap = Boolean(wsSettings && Object.prototype.hasOwnProperty.call(wsSettings, 'auth_max_concurrent_shards_per_cookie') && wsSettings.auth_max_concurrent_shards_per_cookie !== undefined);
  const rawMaxShardsPerCookie = hasPoolCap
    ? poolSummary.auth_max_concurrent_shards_per_cookie
    : (hasWsCap ? wsSettings.auth_max_concurrent_shards_per_cookie : null);
  const authMaxShardsPerCookie = normalizeManualShardsPerCookie(rawMaxShardsPerCookie, null);
  const poolUnusable = poolSize > 0 && healthyCount <= 0 && coolingCount <= 0;
  const hasUsableCookie = !effectiveGuestOnly
    && !poolUnusable
    && Boolean(resolvedCookie?.rawCookie && cookieHealth !== 'expired' && cookieHealth !== 'decrypt_failed');
  const cookiePoolMeta = {
    pool_size: poolSize,
    enabled_count: enabledCount,
    healthy_count: healthyCount,
    cooling_count: coolingCount,
    expired_count: expiredCount,
    auth_max_concurrent_shards_per_cookie: authMaxShardsPerCookie
  };

  const { settings } = await resolveEffectiveNewbornSettings(sql, {
    overrides: settingsOverrides,
    workspaceId: wid,
    preloadedRow: effectivePreloadedRow
  });
  if (wsSettings && typeof wsSettings === 'object') {
    applyWorkspaceExtractionTargetsToSettings(settings, wsSettings, settingsOverrides, { hasCustomProfile: false });
  }

  const surfaces = settings?.discovery?.surfaces || {};
  const enabledPrimary = [];
  const enabledGuestCapable = [];
  const enabledGuestDead = [];

  for (const key of PRIMARY_DISCOVERY_SURFACES) {
    if (surfaces[key]?.enabled !== true) continue;
    enabledPrimary.push(key);
    if (GUEST_SUPPORTED_BY_SURFACE.get(key) === true) {
      enabledGuestCapable.push(key);
    } else {
      enabledGuestDead.push(key);
    }
  }

  if (enabledPrimary.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'NO_DISCOVERY_SURFACES_ENABLED',
      has_cookie: hasUsableCookie,
      guest_only_discovery: effectiveGuestOnly,
      message: 'At least one Newborn discovery surface must be enabled (Search, Idea Page, Boards, or Home Feed).'
    };
  }

  if (hasUsableCookie) {
    return {
      ok: true,
      has_cookie: true,
      guest_only_discovery: false,
      cookie_source: resolvedCookie.source || 'workspace',
      cookie_pool: cookiePoolMeta,
      stripped_surfaces: [],
      warnings: [],
      sanitized_overrides: settingsOverrides
    };
  }

  if (enabledGuestDead.length > 0 && enabledGuestCapable.length === 0) {
    const deadList = enabledGuestDead.join(', ');
    const guestReasonMsg = effectiveGuestOnly
      ? `Selected Newborn extraction surface(s) [${deadList}] require authenticated session cookies and cannot run while Pure Guest Discovery (Zero-Cookie) mode is enabled. Disable Pure Guest Discovery or enable guest-capable surfaces (Search, Idea Page, Boards).`
      : `Selected Newborn extraction surface(s) [${deadList}] require a valid workspace Pinterest session cookie (guest mode returns HTTP 412). Connect a workspace cookie in Settings or enable guest-capable surfaces (Search, Idea Page, Boards).`;
    return {
      ok: false,
      status: 400,
      error: 'PREFLIGHT_AUTH_COOKIE_REQUIRED',
      has_cookie: false,
      guest_only_discovery: effectiveGuestOnly,
      guest_dead_surfaces: enabledGuestDead,
      message: guestReasonMsg
    };
  }

  if (enabledGuestDead.length === 0) {
    return {
      ok: true,
      has_cookie: false,
      guest_only_discovery: effectiveGuestOnly,
      cookie_source: effectiveGuestOnly ? 'guest_only_mode' : 'guest_zero_cookie',
      cookie_pool: cookiePoolMeta,
      stripped_surfaces: [],
      warnings: [],
      sanitized_overrides: settingsOverrides
    };
  }

  const nextOverrides = settingsOverrides && typeof settingsOverrides === 'object'
    ? deepClonePlain(settingsOverrides)
    : {};
  nextOverrides.discovery = nextOverrides.discovery && typeof nextOverrides.discovery === 'object'
    ? nextOverrides.discovery
    : {};
  nextOverrides.discovery.surfaces = nextOverrides.discovery.surfaces && typeof nextOverrides.discovery.surfaces === 'object'
    ? nextOverrides.discovery.surfaces
    : {};

  const warnings = [];
  for (const deadKey of enabledGuestDead) {
    nextOverrides.discovery.surfaces[deadKey] = {
      ...(nextOverrides.discovery.surfaces[deadKey] || {}),
      enabled: false
    };
    if (deadKey === 'board_more_ideas' && surfaces.fresh_boards?.enabled) {
      nextOverrides.discovery.surfaces.board_feed = {
        ...(nextOverrides.discovery.surfaces.board_feed || {}),
        enabled: true
      };
    }
    warnings.push(
      effectiveGuestOnly
        ? `Skipped auth-only surface "${deadKey}" because Pure Guest Discovery (Zero-Cookie) mode is active.`
        : `Skipped auth-only surface "${deadKey}" because no valid workspace Pinterest cookie is configured.`
    );
  }

  return {
    ok: true,
    has_cookie: false,
    guest_only_discovery: effectiveGuestOnly,
    cookie_source: effectiveGuestOnly ? 'guest_only_mode' : 'guest_zero_cookie',
    cookie_pool: cookiePoolMeta,
    stripped_surfaces: enabledGuestDead,
    warnings,
    sanitized_overrides: nextOverrides
  };
}
