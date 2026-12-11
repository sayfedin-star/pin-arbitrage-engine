/**
 * src/modules/newborn/preflight-surfaces.mjs
 *
 * Layer-4b Pre-Flight Guest-Dead Surface Validation (`< 160 LOC`).
 * Extracted from `rehunt-scheduler.mjs` to keep both modules comfortably `< 400 LOC`.
 */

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
  'home_feed',
  'related_pin_snowball'
];

/**
 * Validates that requested Newborn surfaces can execute given the workspace's active Pinterest
 * cookie state BEFORE dispatching a GitHub Actions Fleet runner or direct background job.
 *
 * - Blocks with HTTP 400 (`PREFLIGHT_AUTH_COOKIE_REQUIRED`) when ONLY guest-dead surfaces
 *   (e.g. `home_feed` or `related_pin_snowball`) are enabled and no valid cookie exists.
 * - When guest-capable surfaces remain, strips guest-dead surfaces (`home_feed`,
 *   `related_pin_snowball`, `board_more_ideas` -> promotes `board_feed` fallback when `fresh_boards`
 *   is enabled) and returns structured `preflight_warnings`.
 */
export async function validateNewbornPreflightSurfaces(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  env = null,
  settingsOverrides = null,
  isSnowball = false,
  rawCookieOverride = null,
  wsSettings: preloadedWsSettings = null,
  resolvedCookie: preloadedResolvedCookie = null,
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
  const effectivePreloadedRow = preloadedRow !== undefined ? preloadedRow : bundle?.newbornSettings;

  const effectiveGuestOnly = typeof settingsOverrides?.discovery?.guest_only_discovery === 'boolean'
    ? settingsOverrides.discovery.guest_only_discovery
    : Boolean(wsSettings?.guest_only_discovery === true);
  const cookieHealth = String(wsSettings?.cookie_health || '').toLowerCase();
  const hasUsableCookie = !effectiveGuestOnly && Boolean(resolvedCookie?.rawCookie && cookieHealth !== 'expired' && cookieHealth !== 'decrypt_failed');

  if (hasUsableCookie) {
    return {
      ok: true,
      has_cookie: true,
      guest_only_discovery: false,
      cookie_source: resolvedCookie.source || 'workspace',
      stripped_surfaces: [],
      warnings: [],
      sanitized_overrides: settingsOverrides
    };
  }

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
    const isEnabled = key === 'related_pin_snowball'
      ? Boolean(isSnowball || surfaces.related_pin_snowball?.enabled === true)
      : Boolean(surfaces[key]?.enabled === true);
    if (!isEnabled) continue;
    enabledPrimary.push(key);
    if (GUEST_SUPPORTED_BY_SURFACE.get(key) === true) {
      enabledGuestCapable.push(key);
    } else {
      enabledGuestDead.push(key);
    }
  }

  if (isSnowball || (enabledGuestDead.length > 0 && enabledGuestCapable.length === 0)) {
    const deadList = enabledGuestDead.length > 0 ? enabledGuestDead.join(', ') : 'related_pin_snowball';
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
    if (deadKey === 'related_pin_snowball') {
      nextOverrides.discovery.snowball = { enabled: false, max_hops: 0 };
    }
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
    stripped_surfaces: enabledGuestDead,
    warnings,
    sanitized_overrides: nextOverrides
  };
}
