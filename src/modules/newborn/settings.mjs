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

function deriveNewbornSettingsFromRow(row) {
  if (!row) return normalizeNewbornSettings({});
  const rawDoc = parseJsonObject(row.newborn_settings, { fallback: {} });
  const hasSavedQual = Boolean(rawDoc.qualification && typeof rawDoc.qualification === 'object' && Object.keys(rawDoc.qualification).length > 0);
  const patch = hasSavedQual
    ? rawDoc
    : {
        ...rawDoc,
        qualification: {
          ...(row.max_pin_age_days != null ? { max_age_days: Number(row.max_pin_age_days) } : {}),
          ...(row.min_repin_count != null ? { min_repin_count: Number(row.min_repin_count) } : {}),
          ...(row.min_save_count != null ? { min_save_count: Number(row.min_save_count) } : {})
        }
      };

  return {
    ...normalizeNewbornSettings(patch, DEFAULT_NEWBORN_SETTINGS),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

/**
 * Fetches persistent Newborn Engine settings from `workspace_settings.newborn_settings`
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
  const rows = await sql`
    SELECT newborn_settings, max_pin_age_days, min_repin_count, min_save_count, updated_at
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  const row = Array.isArray(rows) ? rows[0] : null;
  return deriveNewbornSettingsFromRow(row);
}

/**
 * Replaces / updates workspace-scoped Newborn Engine settings in `workspace_settings.newborn_settings`.
 */
export async function updateNewbornSettings(sql, incomingSettings = {}, { workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to persist Newborn settings.');
  }
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const current = await getNewbornSettings(sql, { workspaceId: wid });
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

  const [saved] = await sql`
    INSERT INTO workspace_settings (workspace_id, newborn_settings, updated_at)
    VALUES (${wid}, ${jsonbParam(sql, normalized)}, NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET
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
 * Partially patches workspace-scoped Newborn Engine settings in `workspace_settings.newborn_settings`.
 */
export async function patchNewbornSettings(sql, patch = {}, { workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to patch Newborn settings.');
  }
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const current = await getNewbornSettings(sql, { workspaceId: wid });
  const merged = normalizeNewbornSettings(patch, current);

  await assertSettingsDestinationFoldersInWorkspace(sql, {
    workspaceId: wid,
    automation: merged.automation,
    rawAutomation: patch?.automation || null
  });

  const [saved] = await sql`
    INSERT INTO workspace_settings (workspace_id, newborn_settings, updated_at)
    VALUES (${wid}, ${jsonbParam(sql, merged)}, NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET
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
    INSERT INTO workspace_settings (workspace_id, newborn_settings, updated_at)
    VALUES (${wid}, ${jsonbParam(sql, initialDoc)}, NOW())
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
