/**
 * src/modules/newborn/settings.mjs
 *
 * First-Class Newborn Configuration & Workspace Settings SSOT (`< 330 LOC`).
 * Persists strictly to `public.workspace_settings.newborn_settings`.
 * Named Rule Profiles are permanently retired in V6.
 */

import { parseJsonObject } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  computeWorkspaceZoneRoutingMode,
  normalizeExtractionTargets,
  normalizePinGraphRules,
  normalizeRelatedPinEngineMode,
  resolveActivePinterestCookie
} from '../workspaces/context.mjs';
import {
  SURFACES_CATALOG,
  VALID_UPLOAD_PROVENANCE,
  OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES,
  SUPPORTED_TREND_COUNTRIES,
  DEFAULT_NEWBORN_SETTINGS,
  cleanNullablePositiveInt,
  cleanIsoOrNull,
  normalizeNewbornSettings,
  evaluateAutomationSchedule
} from './settings-defaults.mjs';

export {
  SURFACES_CATALOG,
  VALID_UPLOAD_PROVENANCE,
  OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES,
  SUPPORTED_TREND_COUNTRIES,
  DEFAULT_NEWBORN_SETTINGS,
  normalizeNewbornSettings,
  evaluateAutomationSchedule
};

async function assertSettingsDestinationFoldersInWorkspace(sql, {
  workspaceId = 1,
  folderId = null,
  rawFolderId = undefined,
  automation = null,
  rawAutomation = null
} = {}) {
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const rawCandidates = [
    rawFolderId,
    rawAutomation?.pin_promotion_rules?.destinations?.promote_to_campaign_folder_id
  ];
  for (const raw of rawCandidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const n = cleanNullablePositiveInt(raw, null);
    if (n === null) {
      const err = new Error('Valid positive integer folder_id is required.');
      err.status = 400;
      throw err;
    }
  }
  const folderIds = new Set();
  const addFid = (v) => {
    const n = cleanNullablePositiveInt(v, null);
    if (n !== null) folderIds.add(n);
  };
  addFid(folderId);
  addFid(automation?.pin_promotion_rules?.destinations?.promote_to_campaign_folder_id);
  for (const fid of folderIds) {
    await assertFolderInWorkspace(sql, fid, wid);
  }
}

function buildSurfacePatchFromWorkspaceExtractionTargets(rawExtTargets) {
  if (!rawExtTargets || typeof rawExtTargets !== 'object' || Array.isArray(rawExtTargets) || Object.keys(rawExtTargets).length === 0) {
    return null;
  }
  const ext = normalizeExtractionTargets(rawExtTargets);
  const searchPins = ext.search.target_pins;
  const maxBoards = ext.boards.max_boards;
  const pinsPerBoard = ext.boards.target_pins_per_board;
  const ideaPins = ext.idea_page.target_pins;
  const homePins = ext.home_feed.target_pins;
  const relPins = ext.related_pins.target_pins;
  return {
    pin_serp_capsules: { enabled: ext.search.enabled, target_pins: searchPins, max_pages: Math.max(1, Math.min(50, Math.ceil(searchPins / 25))) },
    fresh_boards: { enabled: ext.boards.enabled, max_boards: maxBoards, max_boards_to_expand: maxBoards, target_pins_per_board: pinsPerBoard },
    board_feed: { target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 100))) },
    board_more_ideas: { enabled: ext.boards.enabled, page_size: 25, target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 25))) },
    ideas_feeds: { enabled: ext.idea_page.enabled, target_pins: ideaPins, max_pages: Math.max(1, Math.min(50, Math.ceil(ideaPins / 25) + 2)) },
    home_feed: { enabled: ext.home_feed.enabled, target_pins: homePins, max_pages: Math.max(1, Math.min(50, Math.ceil(homePins / 50))) },
    related_pin_snowball: { enabled: ext.related_pins.enabled, target_pins: relPins, max_pages: Math.max(1, Math.min(80, Math.ceil(relPins / 25))) }
  };
}

function buildWorkspaceExtractionTargetsPatchFromNewborn(normalized, existingRawExt = null) {
  const s = normalized?.discovery?.surfaces || {};
  const preservedExtras = {};
  if (existingRawExt && typeof existingRawExt === 'object' && !Array.isArray(existingRawExt)) {
    for (const [k, v] of Object.entries(existingRawExt)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (!['search', 'boards', 'idea_page', 'home_feed', 'related_pins'].includes(k)) {
        preservedExtras[k] = v;
      }
    }
  }
  const canonical = normalizeExtractionTargets({
    search: { enabled: s.pin_serp_capsules?.enabled !== false, target_pins: s.pin_serp_capsules?.target_pins ?? 500 },
    boards: {
      enabled: s.fresh_boards?.enabled !== false,
      max_boards: s.fresh_boards?.max_boards ?? 10,
      target_pins_per_board: s.fresh_boards?.target_pins_per_board ?? s.board_more_ideas?.target_pins_per_board ?? 100
    },
    idea_page: { enabled: s.ideas_feeds?.enabled !== false, target_pins: s.ideas_feeds?.target_pins ?? 250 },
    home_feed: { enabled: s.home_feed?.enabled === true, target_pins: s.home_feed?.target_pins ?? 250 },
    related_pins: { enabled: s.related_pin_snowball?.enabled === true, target_pins: s.related_pin_snowball?.target_pins ?? 300 }
  });
  return { ...preservedExtras, ...canonical };
}

async function selectRawWorkspaceSettingsRow(sql, wid) {
  const rows = await sql`
    SELECT newborn_settings, max_pin_age_days, min_repin_count, min_save_count, guest_only_discovery, extraction_targets, pin_graph_rules, updated_at
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  return Array.isArray(rows) ? (rows[0] || null) : null;
}

function deriveNewbornSettingsFromRow(row) {
  if (!row) return normalizeNewbornSettings({});
  const rawDoc = parseJsonObject(row.newborn_settings, { fallback: {} });
  const rawExt = parseJsonObject(row.extraction_targets, { fallback: {} });
  const rawPg = parseJsonObject(row.pin_graph_rules, { fallback: {} });
  const wsSurfacesPatch = buildSurfacePatchFromWorkspaceExtractionTargets(rawExt);
  const wsQualPatch = {
    ...(row.max_pin_age_days != null ? { max_age_days: Number(row.max_pin_age_days) } : {}),
    ...(row.min_repin_count != null ? { min_repin_count: Number(row.min_repin_count) } : {}),
    ...(row.min_save_count != null ? { min_save_count: Number(row.min_save_count) } : {})
  };
  const baseNormalized = normalizeNewbornSettings(rawDoc, DEFAULT_NEWBORN_SETTINGS);
  const ssotOverlay = {
    ...(Object.keys(wsQualPatch).length > 0 ? { qualification: wsQualPatch } : {}),
    discovery: {
      ...(typeof row.guest_only_discovery === 'boolean' ? { guest_only_discovery: row.guest_only_discovery } : {}),
      ...(rawPg.engine_mode ? { related_engine_mode: normalizeRelatedPinEngineMode(rawPg.engine_mode, 'seo_pure') } : {}),
      ...(wsSurfacesPatch ? { surfaces: wsSurfacesPatch } : {})
    }
  };
  return {
    ...normalizeNewbornSettings(ssotOverlay, baseNormalized),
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
 * Replaces / updates workspace-scoped Newborn Engine settings, writing through to `workspace_settings` SSOT columns.
 */
export async function updateNewbornSettings(sql, incomingSettings = {}, { workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to persist Newborn settings.');
  }
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const rawRow = await selectRawWorkspaceSettingsRow(sql, wid);
  const current = deriveNewbornSettingsFromRow(rawRow);
  const preserveRunTimestamps = {
    last_discovery_run_at: incomingSettings?.automation?.schedule?.last_discovery_run_at !== undefined
      ? incomingSettings.automation.schedule.last_discovery_run_at
      : current.automation?.schedule?.last_discovery_run_at,
    last_watchlist_poll_at: incomingSettings?.automation?.schedule?.last_watchlist_poll_at !== undefined
      ? incomingSettings.automation.schedule.last_watchlist_poll_at
      : current.automation?.schedule?.last_watchlist_poll_at
  };
  const normalized = normalizeNewbornSettings(
    {
      ...incomingSettings,
      automation: {
        ...(incomingSettings?.automation || {}),
        schedule: {
          ...preserveRunTimestamps,
          ...(incomingSettings?.automation?.schedule || {})
        }
      }
    },
    DEFAULT_NEWBORN_SETTINGS
  );

  await assertSettingsDestinationFoldersInWorkspace(sql, {
    workspaceId: wid,
    automation: normalized.automation,
    rawAutomation: incomingSettings?.automation || null
  });

  const existingRawExt = parseJsonObject(rawRow?.extraction_targets, { fallback: {} });
  const existingRawPg = parseJsonObject(rawRow?.pin_graph_rules, { fallback: {} });
  const syncedExtTargets = buildWorkspaceExtractionTargetsPatchFromNewborn(normalized, existingRawExt);
  const syncedPinGraphRules = normalizePinGraphRules(
    { engine_mode: normalized.discovery.related_engine_mode },
    existingRawPg
  );
  const [saved] = await sql`
    INSERT INTO workspace_settings (
      workspace_id, max_pin_age_days, min_repin_count, min_save_count,
      guest_only_discovery, extraction_targets, pin_graph_rules, newborn_settings, updated_at
    )
    VALUES (
      ${wid}, ${normalized.qualification.max_age_days}, ${normalized.qualification.min_repin_count},
      ${normalized.qualification.min_save_count}, ${Boolean(normalized.discovery.guest_only_discovery)},
      ${jsonbParam(sql, syncedExtTargets)}, ${jsonbParam(sql, syncedPinGraphRules)}, ${jsonbParam(sql, normalized)}, NOW()
    )
    ON CONFLICT (workspace_id) DO UPDATE SET
      max_pin_age_days = EXCLUDED.max_pin_age_days,
      min_repin_count = EXCLUDED.min_repin_count,
      min_save_count = EXCLUDED.min_save_count,
      guest_only_discovery = EXCLUDED.guest_only_discovery,
      extraction_targets = COALESCE(workspace_settings.extraction_targets, '{}'::jsonb) || EXCLUDED.extraction_targets,
      pin_graph_rules = jsonb_set(
        COALESCE(workspace_settings.pin_graph_rules, EXCLUDED.pin_graph_rules),
        '{engine_mode}',
        to_jsonb(${normalized.discovery.related_engine_mode}::text),
        true
      ),
      newborn_settings = EXCLUDED.newborn_settings,
      updated_at = NOW()
    RETURNING updated_at;
  `;

  return {
    ...normalized,
    updated_at: saved?.updated_at ? new Date(saved.updated_at).toISOString() : new Date().toISOString()
  };
}

/**
 * Partially patches workspace-scoped Newborn Engine settings, writing through to `workspace_settings` SSOT columns.
 */
export async function patchNewbornSettings(sql, patch = {}, { workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to patch Newborn settings.');
  }
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const rawRow = await selectRawWorkspaceSettingsRow(sql, wid);
  const current = deriveNewbornSettingsFromRow(rawRow);
  const merged = normalizeNewbornSettings(patch, current);

  await assertSettingsDestinationFoldersInWorkspace(sql, {
    workspaceId: wid,
    automation: merged.automation,
    rawAutomation: patch?.automation || null
  });

  const existingRawExt = parseJsonObject(rawRow?.extraction_targets, { fallback: {} });
  const existingRawPg = parseJsonObject(rawRow?.pin_graph_rules, { fallback: {} });
  const syncedExtTargets = buildWorkspaceExtractionTargetsPatchFromNewborn(merged, existingRawExt);
  const syncedPinGraphRules = normalizePinGraphRules(
    { engine_mode: merged.discovery.related_engine_mode },
    existingRawPg
  );
  const [saved] = await sql`
    INSERT INTO workspace_settings (
      workspace_id, max_pin_age_days, min_repin_count, min_save_count,
      guest_only_discovery, extraction_targets, pin_graph_rules, newborn_settings, updated_at
    )
    VALUES (
      ${wid}, ${merged.qualification.max_age_days}, ${merged.qualification.min_repin_count},
      ${merged.qualification.min_save_count}, ${Boolean(merged.discovery.guest_only_discovery)},
      ${jsonbParam(sql, syncedExtTargets)}, ${jsonbParam(sql, syncedPinGraphRules)}, ${jsonbParam(sql, merged)}, NOW()
    )
    ON CONFLICT (workspace_id) DO UPDATE SET
      max_pin_age_days = EXCLUDED.max_pin_age_days,
      min_repin_count = EXCLUDED.min_repin_count,
      min_save_count = EXCLUDED.min_save_count,
      guest_only_discovery = EXCLUDED.guest_only_discovery,
      extraction_targets = COALESCE(workspace_settings.extraction_targets, '{}'::jsonb) || EXCLUDED.extraction_targets,
      pin_graph_rules = jsonb_set(
        COALESCE(workspace_settings.pin_graph_rules, EXCLUDED.pin_graph_rules),
        '{engine_mode}',
        to_jsonb(${merged.discovery.related_engine_mode}::text),
        true
      ),
      newborn_settings = EXCLUDED.newborn_settings,
      updated_at = NOW()
    RETURNING updated_at;
  `;

  return {
    ...merged,
    updated_at: saved?.updated_at ? new Date(saved.updated_at).toISOString() : new Date().toISOString()
  };
}

/**
 * Atomically stamps `last_discovery_run_at` or `last_watchlist_poll_at` inside
 * `workspace_settings.newborn_settings` via PostgreSQL `jsonb_set` (zero read-modify-write race).
 */
export async function stampAutomationRunTimestamp(sql, runKind = 'discovery', timestampIso = new Date().toISOString(), { workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') return null;
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const field = runKind === 'watchlist_poll' ? 'last_watchlist_poll_at' : 'last_discovery_run_at';
  const cleanIso = cleanIsoOrNull(timestampIso, new Date().toISOString());
  const initialDoc = normalizeNewbornSettings({
    automation: { schedule: { [field]: cleanIso } }
  });
  const jsonPath = ['automation', 'schedule', field];

  const [saved] = await sql`
    INSERT INTO workspace_settings (workspace_id, pin_graph_rules, newborn_settings, updated_at)
    VALUES (${wid}, ${jsonbParam(sql, normalizePinGraphRules())}, ${jsonbParam(sql, initialDoc)}, NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET
      newborn_settings = jsonb_set(
        jsonb_set(
          jsonb_set(
            COALESCE(workspace_settings.newborn_settings, '{}'::jsonb),
            ARRAY['automation']::text[],
            COALESCE(workspace_settings.newborn_settings->'automation', '{}'::jsonb),
            true
          ),
          ARRAY['automation', 'schedule']::text[],
          COALESCE(workspace_settings.newborn_settings->'automation'->'schedule', '{}'::jsonb),
          true
        ),
        ${jsonPath}::text[],
        to_jsonb(${cleanIso}::text),
        true
      ),
      updated_at = NOW()
    RETURNING newborn_settings, updated_at;
  `;

  const parsedVal = saved?.newborn_settings ? parseJsonObject(saved.newborn_settings, { fallback: {} }) : initialDoc;
  return {
    ...normalizeNewbornSettings(parsedVal, DEFAULT_NEWBORN_SETTINGS),
    updated_at: saved?.updated_at ? new Date(saved.updated_at).toISOString() : cleanIso
  };
}

/**
 * Resolves the effective Newborn configuration across:
 *   DEFAULT_NEWBORN_SETTINGS <- workspace_settings.newborn_settings <- runtime overrides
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
 * Delegates strictly to the symmetric Workspace Settings SSOT (`workspace_settings.pinterest_cookie_enc`).
 * Accepts optional pre-loaded `resolvedCookie` from `getWorkspaceSettingsBundle` to skip duplicate PK reads.
 */
export async function resolveNewbornRawCookie(sql, env = {}, { workspaceId = null, resolvedCookie = null } = {}) {
  if (resolvedCookie && typeof resolvedCookie === 'object') {
    return {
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
    rawCookie: resolved.rawCookie || '',
    source: resolved.source || 'none',
    decryptFailed: Boolean(resolved.decryptFailed),
    errorCode: resolved.errorCode || null
  };
}

/**
 * Returns strictly redacted Newborn cookie & routing status safe for UI/API responses.
 */
export async function getNewbornCookieStatus(sql, env = {}, { workspaceId = null, resolvedCookie = null, wsSettings = null } = {}) {
  const { rawCookie, source, decryptFailed, errorCode } = await resolveNewbornRawCookie(sql, env, {
    workspaceId,
    resolvedCookie
  });
  if (decryptFailed) {
    return {
      has_cookie: false,
      is_configured: false,
      misconfigured: true,
      status: 'misconfigured',
      error_code: errorCode || 'SECRET_DECRYPT_FAILED',
      preview: '',
      zone_routing_mode: 'misconfigured_cookie_vault',
      auth_surfaces_unlocked: [],
      zero_cookie_surfaces: ['growing_trends', 'fresh_boards', 'board_feed', 'PinResource/get', 'Pidgets', 'UserResource/get', 'InterestResource/get'],
      source: 'decrypt_error'
    };
  }
  const hasCookie = Boolean(rawCookie && rawCookie.length > 10);
  const guestOnly = Boolean(wsSettings?.guest_only_discovery === true);
  const cookieHealth = String(wsSettings?.cookie_health || '').toLowerCase();
  const authActive = hasCookie && !guestOnly && cookieHealth !== 'expired';
  return {
    has_cookie: hasCookie,
    is_configured: hasCookie,
    guest_only_discovery: guestOnly,
    preview: hasCookie ? '[CONFIGURED]' : '',
    zone_routing_mode: computeWorkspaceZoneRoutingMode({ hasCookie, cookieHealth, guestOnlyDiscovery: guestOnly }),
    auth_surfaces_unlocked: authActive
      ? ['related_pin_snowball', 'pin_serp_capsules', 'board_more_ideas', 'ideas_feeds', 'home_feed', 'zero_query_popular']
      : [],
    zero_cookie_surfaces: ['growing_trends', 'fresh_boards', 'board_feed', 'PinResource/get', 'Pidgets', 'UserResource/get', 'InterestResource/get'],
    source: hasCookie ? source : 'none'
  };
}
