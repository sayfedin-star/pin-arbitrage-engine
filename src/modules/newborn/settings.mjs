/**
 * src/modules/newborn/settings.mjs
 *
 * First-Class Newborn Configuration & Workspace Settings SSOT (`< 330 LOC`).
 * Derived strictly from first-class `public.workspace_settings` columns (zero JSONB shadow doc):
 * qualification/extraction/pin-graph SSOT columns plus `last_discovery_run_at` / `last_watchlist_poll_at`.
 * Named Rule Profiles are permanently retired in V6.
 */

import { parseJsonObject } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  computeWorkspaceZoneRoutingMode,
  getWorkspaceCookieStatus,
  normalizeExtractionTargets,
  normalizePinGraphRules,
  normalizeRelatedPinEngineMode,
  resolveActivePinterestCookie
} from '../workspaces/context.mjs';
import {
  SURFACES_CATALOG,
  OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES,
  SUPPORTED_TREND_COUNTRIES,
  DEFAULT_NEWBORN_SETTINGS,
  cleanNullablePositiveInt,
  cleanIsoOrNull,
  normalizeNewbornSettings
} from './settings-defaults.mjs';
import { evaluateAutomationSchedule } from './settings-schedule.mjs';

export {
  SURFACES_CATALOG,
  OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES,
  SUPPORTED_TREND_COUNTRIES,
  DEFAULT_NEWBORN_SETTINGS,
  normalizeNewbornSettings,
  evaluateAutomationSchedule
};

function buildSurfacePatchFromWorkspaceExtractionTargets(rawExtTargets) {
  if (!rawExtTargets || typeof rawExtTargets !== 'object' || Array.isArray(rawExtTargets) || Object.keys(rawExtTargets).length === 0) {
    return null;
  }
  const ext = normalizeExtractionTargets(rawExtTargets);
  const searchPins = ext.search.target_pins;
  const maxBoards = ext.boards.max_boards_per_keyword;
  const pinsPerBoard = ext.boards.target_pins_per_board;
  const ideaPins = ext.idea_page.target_pins;
  const homePins = ext.home_feed.target_pins;
  return {
    pin_serp_capsules: { enabled: ext.search.enabled, target_pins: searchPins, max_pages: Math.max(1, Math.min(50, Math.ceil(searchPins / 25))) },
    fresh_boards: { enabled: ext.boards.enabled, max_boards_per_keyword: maxBoards, target_pins_per_board: pinsPerBoard },
    board_feed: { target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 100))) },
    board_more_ideas: { enabled: ext.boards.enabled, page_size: 25, target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(40, Math.ceil(pinsPerBoard / 25) + 2)) },
    ideas_feeds: { enabled: ext.idea_page.enabled, target_pins: ideaPins, max_pages: Math.max(1, Math.min(50, Math.ceil(ideaPins / 25) + 2)) },
    home_feed: { enabled: ext.home_feed.enabled, target_pins: homePins, max_pages: Math.max(1, Math.min(50, Math.ceil(homePins / 50))) }
  };
}

async function selectRawWorkspaceSettingsRow(sql, wid) {
  const rows = await sql`
    SELECT max_pin_age_days, min_repin_count, min_save_count, guest_only_discovery, extraction_targets, pin_graph_rules,
      last_discovery_run_at, last_watchlist_poll_at, updated_at
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  return Array.isArray(rows) ? (rows[0] || null) : null;
}

function deriveNewbornSettingsFromRow(row) {
  if (!row) return normalizeNewbornSettings({});
  const rawExt = parseJsonObject(row.extraction_targets, { fallback: {} });
  const rawPg = parseJsonObject(row.pin_graph_rules, { fallback: {} });
  const wsSurfacesPatch = buildSurfacePatchFromWorkspaceExtractionTargets(rawExt);
  const wsQualPatch = {
    ...(row.max_pin_age_days != null ? { max_age_days: Number(row.max_pin_age_days) } : {}),
    ...(row.min_repin_count != null ? { min_repin_count: Number(row.min_repin_count) } : {}),
    ...(row.min_save_count != null ? { min_save_count: Number(row.min_save_count) } : {})
  };
  const ssotOverlay = {
    ...(Object.keys(wsQualPatch).length > 0 ? { qualification: wsQualPatch } : {}),
    discovery: {
      ...(typeof row.guest_only_discovery === 'boolean' ? { guest_only_discovery: row.guest_only_discovery } : {}),
      ...(rawPg.engine_mode ? { related_engine_mode: normalizeRelatedPinEngineMode(rawPg.engine_mode, 'seo_pure') } : {}),
      ...(wsSurfacesPatch ? { surfaces: wsSurfacesPatch } : {})
    },
    automation: {
      schedule: {
        last_discovery_run_at: cleanIsoOrNull(row.last_discovery_run_at, null),
        last_watchlist_poll_at: cleanIsoOrNull(row.last_watchlist_poll_at, null)
      }
    }
  };
  return {
    ...normalizeNewbornSettings(ssotOverlay, DEFAULT_NEWBORN_SETTINGS),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

/**
 * Fetches persistent Newborn Engine settings derived authoritatively from `workspace_settings` SSOT
 * (strictly scoped by `workspaceId`, falling back cleanly to `DEFAULT_NEWBORN_SETTINGS`).
 * Accepts optional `preloadedRow` from `getWorkspaceSettingsBundle` to skip duplicate PK reads.
 */
export async function getNewbornSettings(sql, { workspaceId = 1, preloadedRow = undefined } = {}) {
  if (preloadedRow !== undefined) {
    return deriveNewbornSettingsFromRow(preloadedRow);
  }
  if (!sql || typeof sql !== 'function') {
    return normalizeNewbornSettings({});
  }
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const row = await selectRawWorkspaceSettingsRow(sql, wid);
  return deriveNewbornSettingsFromRow(row);
}

/**
 * Atomically stamps the first-class `workspace_settings.last_discovery_run_at` or
 * `last_watchlist_poll_at` TIMESTAMPTZ column (single-row upsert, zero read-modify-write race).
 * Returns `{ workspace_id, run_kind, last_discovery_run_at, last_watchlist_poll_at }` (ISO strings | null).
 */
export async function stampAutomationRunTimestamp(sql, runKind = 'discovery', timestampIso = new Date().toISOString(), { workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') return null;
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const isPoll = runKind === 'watchlist_poll';
  const cleanIso = cleanIsoOrNull(timestampIso, new Date().toISOString());
  const pgRules = jsonbParam(sql, normalizePinGraphRules());

  const [saved] = isPoll
    ? await sql`
        INSERT INTO workspace_settings (workspace_id, pin_graph_rules, last_watchlist_poll_at)
        VALUES (${wid}, ${pgRules}, ${cleanIso}::timestamptz)
        ON CONFLICT (workspace_id) DO UPDATE SET last_watchlist_poll_at = EXCLUDED.last_watchlist_poll_at
        RETURNING workspace_id, last_discovery_run_at, last_watchlist_poll_at;
      `
    : await sql`
        INSERT INTO workspace_settings (workspace_id, pin_graph_rules, last_discovery_run_at)
        VALUES (${wid}, ${pgRules}, ${cleanIso}::timestamptz)
        ON CONFLICT (workspace_id) DO UPDATE SET last_discovery_run_at = EXCLUDED.last_discovery_run_at
        RETURNING workspace_id, last_discovery_run_at, last_watchlist_poll_at;
      `;

  return {
    workspace_id: wid,
    run_kind: isPoll ? 'watchlist_poll' : 'discovery',
    last_discovery_run_at: saved ? cleanIsoOrNull(saved.last_discovery_run_at, null) : (isPoll ? null : cleanIso),
    last_watchlist_poll_at: saved ? cleanIsoOrNull(saved.last_watchlist_poll_at, null) : (isPoll ? cleanIso : null)
  };
}

/**
 * Resolves the effective Newborn configuration across:
 *   DEFAULT_NEWBORN_SETTINGS <- workspace_settings SSOT columns <- runtime overrides
 */
export async function resolveEffectiveNewbornSettings(sql, { overrides = null, workspaceId = 1, preloadedRow = undefined } = {}) {
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  let effective = await getNewbornSettings(sql, { workspaceId: wid, preloadedRow });

  if (overrides && typeof overrides === 'object') {
    effective = normalizeNewbornSettings(overrides, effective);
  }

  return { settings: effective, profile: null };
}

/**
 * Internal resolver for the Newborn raw Pinterest session token.
 * Delegates strictly to the symmetric Workspace Cookie Pool SSOT (`public.workspace_cookie_pool`).
 * Accepts optional pre-loaded `resolvedCookie` from `getWorkspaceSettingsBundle` to skip duplicate reads.
 */
export async function resolveNewbornRawCookie(sql, env = {}, { workspaceId = null, resolvedCookie = null } = {}) {
  if (resolvedCookie && typeof resolvedCookie === 'object') {
    return {
      cookieId: resolvedCookie.cookieId ?? resolvedCookie.id ?? null,
      rawCookie: resolvedCookie.rawCookie || '',
      source: resolvedCookie.source || 'none',
      decryptFailed: Boolean(resolvedCookie.decryptFailed),
      errorCode: resolvedCookie.errorCode || null
    };
  }
  const targetWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0
    ? Number(workspaceId)
    : DEFAULT_WORKSPACE_ID;
  const resolved = await resolveActivePinterestCookie(sql, { workspaceId: targetWid, env });
  return {
    cookieId: resolved.cookieId ?? resolved.id ?? null,
    rawCookie: resolved.rawCookie || '',
    source: resolved.source || 'none',
    decryptFailed: Boolean(resolved.decryptFailed),
    errorCode: resolved.errorCode || null
  };
}

const ZERO_COOKIE_SURFACES = [
  'growing_trends', 'fresh_boards', 'board_feed', 'PinResource/get', 'Pidgets', 'UserResource/get', 'InterestResource/get'
];
const AUTH_SURFACES = [
  'pin_serp_capsules', 'board_more_ideas', 'ideas_feeds', 'home_feed', 'zero_query_popular'
];

/**
 * Returns strictly redacted Newborn cookie & multi-cookie pool routing status safe for UI/API responses.
 * When `metadataOnly: true`, derives authentic pool health & zone routing strictly from non-secret
 * pool metadata (`workspace_cookie_pool` health/cooldown counts) with ZERO AES decryption attempts.
 */
export async function getNewbornCookieStatus(
  sql,
  env = {},
  { workspaceId = null, resolvedCookie = null, wsSettings = null, cookiePoolSummary = null, metadataOnly = false } = {}
) {
  let effectivePoolSummary = cookiePoolSummary;
  let rawCookie = '';
  let source = 'none';
  let decryptFailed = false;
  let errorCode = null;

  if (metadataOnly) {
    const hasEmbeddedPoolStats = Boolean(
      wsSettings && typeof wsSettings === 'object' && (
        wsSettings.pool_size !== undefined || wsSettings.cookie_health !== undefined
      )
    );
    if (!effectivePoolSummary && !hasEmbeddedPoolStats && typeof sql === 'function') {
      const targetWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0
        ? Number(workspaceId)
        : DEFAULT_WORKSPACE_ID;
      effectivePoolSummary = await getWorkspaceCookieStatus(sql, targetWid);
    }
    const metaPool = effectivePoolSummary || wsSettings || {};
    const metaHealth = String(metaPool.cookie_health || '').trim().toLowerCase();
    decryptFailed = Boolean(metaPool.misconfigured === true || metaHealth === 'decrypt_failed');
    if (decryptFailed) errorCode = metaPool.cookie_last_error || 'SECRET_DECRYPT_FAILED';
  } else {
    ({ rawCookie, source, decryptFailed, errorCode } = await resolveNewbornRawCookie(sql, env, {
      workspaceId,
      resolvedCookie
    }));
  }

  const poolSrc = effectivePoolSummary || wsSettings || {};
  const poolSize = Number(poolSrc.pool_size ?? 0);
  const enabledCount = Number(poolSrc.enabled_count ?? 0);
  const healthyCount = Number(poolSrc.healthy_count ?? 0);
  const coolingCount = Number(poolSrc.cooling_count ?? 0);
  const expiredCount = Number(poolSrc.expired_count ?? 0);
  const cooldownUntil = poolSrc.zone_a_guard?.cooldown_until ?? poolSrc.cooldown_until ?? null;
  const poolFields = {
    pool_size: poolSize,
    enabled_count: enabledCount,
    healthy_count: healthyCount,
    cooling_count: coolingCount,
    expired_count: expiredCount,
    cookie_checked_at: poolSrc.cookie_checked_at || null,
    cookie_last_error: poolSrc.cookie_last_error || null,
    ...(cooldownUntil ? { cooldown_until: cooldownUntil } : {})
  };

  if (decryptFailed) {
    return {
      has_cookie: false,
      is_configured: false,
      misconfigured: true,
      status: 'misconfigured',
      cookie_health: 'decrypt_failed',
      error_code: errorCode || 'SECRET_DECRYPT_FAILED',
      preview: '',
      zone_routing_mode: 'misconfigured_cookie_vault',
      auth_surfaces_unlocked: [],
      zero_cookie_surfaces: ZERO_COOKIE_SURFACES,
      source: 'decrypt_error',
      ...poolFields
    };
  }
  const hasCookie = metadataOnly
    ? Boolean(poolSrc.has_cookie === true || enabledCount > 0)
    : Boolean(rawCookie && rawCookie.length > 10);
  const guestOnly = Boolean(wsSettings?.guest_only_discovery === true || poolSrc.guest_only_discovery === true);
  const rawHealth = String(poolSrc.cookie_health || (hasCookie ? 'untested' : 'missing')).trim().toLowerCase();
  const hasPoolCounts = poolSize > 0;
  const allPoolUnusable = hasPoolCounts && healthyCount <= 0 && coolingCount <= 0;
  const cookieHealth = allPoolUnusable
    ? (expiredCount > 0 ? 'expired' : (enabledCount <= 0 ? 'missing' : rawHealth))
    : rawHealth;
  const isCoolingOnly = hasCookie && !allPoolUnusable && healthyCount <= 0 && coolingCount > 0;
  const status = !hasCookie
    ? (poolSize > 0 && enabledCount <= 0 ? 'disabled' : 'unconfigured')
    : (allPoolUnusable
      ? (expiredCount > 0 ? 'expired' : 'disabled')
      : (isCoolingOnly ? 'cooling_down' : (cookieHealth === 'valid' ? 'healthy' : 'configured')));
  const authActive = hasCookie && !guestOnly && !allPoolUnusable && cookieHealth !== 'expired' && cookieHealth !== 'decrypt_failed';
  return {
    has_cookie: hasCookie,
    is_configured: hasCookie,
    status,
    guest_only_discovery: guestOnly,
    cookie_health: cookieHealth,
    preview: hasCookie ? '[CONFIGURED]' : '',
    zone_routing_mode: computeWorkspaceZoneRoutingMode({
      hasCookie: hasCookie && !allPoolUnusable,
      cookieHealth,
      guestOnlyDiscovery: guestOnly
    }),
    auth_surfaces_unlocked: authActive ? AUTH_SURFACES : [],
    zero_cookie_surfaces: ZERO_COOKIE_SURFACES,
    source: hasCookie ? (metadataOnly ? 'workspace_pool_metadata' : source) : 'none',
    ...poolFields
  };
}
