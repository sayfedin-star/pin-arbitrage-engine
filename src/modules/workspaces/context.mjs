/**
 * Workspace Context, Settings SSOT & Strict `enc:v1:` Cookie Vault (`src/modules/workspaces/context.mjs`)
 *
 * Layer-3 module (zero feature-module imports):
 * - Workspace identity resolution & fail-closed `assertFolderInWorkspace`
 * - Workspace CRUD & unified `workspace_settings` SSOT
 * - Re-exports pure settings helpers & encrypted cookie vault operations
 */

import { randomBytes } from 'node:crypto';
import {
  workspacesListCache,
  bumpWorkspaceScopeEpoch,
  invalidateFolderCache,
  invalidateGlobalPulseCache,
  invalidateWorkspaceCaches
} from '../../lib/cache-registry.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import {
  assertFolderInWorkspace,
  resolveVerifiedFolder,
  deleteWorkspaceWithOrphanReap
} from './entity-lifecycle.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  WORKSPACE_COOKIE_NAME,
  parsePositiveWorkspaceId,
  buildDefaultExtractionTargetsForDb,
  normalizePinGraphRules
} from './settings-helpers.mjs';

export {
  DEFAULT_WORKSPACE_ID,
  WORKSPACE_COOKIE_NAME,
  VALID_TRACKING_SOURCES,
  VALID_WATCHLIST_TYPES,
  VALID_WATCHLIST_SWEEP_MODES,
  VALID_CREATOR_TRACKING_MODES,
  VALID_WATCHLIST_SWEEP_INTERVALS,
  VALID_NEWBORN_CADENCE_DAYS,
  VALID_TAXONOMY_REFRESH_DAYS,
  VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS,
  VALID_TAXONOMY_UNMAPPED_RETRY_DAYS,
  VALID_TAXONOMY_MIN_ANNOTATION_PINS,
  VALID_RELATED_PIN_ENGINE_MODES,
  VALID_DEFAULT_CAPSULE_MODES,
  VALID_EMPTY_ANNOTATION_RETRY_DAYS,
  EXTRACTION_TARGET_BOUNDS,
  DEFAULT_WORKSPACE_SETTINGS,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepMode,
  normalizeNewbornCadenceDays,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyAnnotationCooldownDays,
  normalizeTaxonomyUnmappedRetryDays,
  normalizeTaxonomyDailyHarvestLimit,
  normalizeTaxonomyInteractiveSyncLimit,
  normalizeTaxonomyMinAnnotationPins,
  normalizeTaxonomyScopeIncludeRelated,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays,
  normalizeDefaultCapsuleMode,
  normalizeExtractionTargets,
  normalizeRelatedPinEngineMode,
  normalizePinGraphRules,
  buildRelatedPinsStatus,
  computeWorkspaceZoneRoutingMode
} from './settings-helpers.mjs';

export {
  assertFolderInWorkspace,
  resolveVerifiedFolder
};

export {
  getWorkspaceSettings,
  getWorkspaceSettingsBundle,
  updateWorkspaceSettings
} from './settings-store.mjs';

export {
  getWorkspaceCookieStatus,
  saveWorkspaceCookie,
  clearWorkspaceCookie,
  resolveWorkspaceRawCookie,
  resolveActivePinterestCookie
} from './cookie-vault.mjs';

const DEFAULT_WORKSPACE_ROW = Object.freeze({
  id: DEFAULT_WORKSPACE_ID,
  name: 'Default Workspace',
  slug: 'default',
  icon: 'briefcase',
  is_default: true,
  owner_user_id: null
});

function readCookieValue(cookieHeader, name) {
  if (!cookieHeader || typeof cookieHeader !== 'string' || !name) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch (_) {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

/**
 * Parses requested workspace ID from HTTP request headers (`x-workspace-id`),
 * query param (`workspace_id`), or `pae_workspace_id` cookie. Falls back to `1`.
 */
export function parseWorkspaceIdFromRequest(request, searchParams = null) {
  const getHeader = (name) => {
    if (!request?.headers) return null;
    if (typeof request.headers.get === 'function') return request.headers.get(name);
    const val = request.headers[name.toLowerCase()] ?? request.headers[name];
    return val !== undefined ? String(val) : null;
  };

  const fromHeader = parsePositiveWorkspaceId(getHeader('x-workspace-id'));
  if (fromHeader) return fromHeader;

  if (searchParams && typeof searchParams.get === 'function') {
    const fromQuery = parsePositiveWorkspaceId(searchParams.get('workspace_id'));
    if (fromQuery) return fromQuery;
  }

  const cookieHeader = getHeader('cookie');
  const fromCookie = parsePositiveWorkspaceId(readCookieValue(cookieHeader, WORKSPACE_COOKIE_NAME));
  if (fromCookie) return fromCookie;

  return DEFAULT_WORKSPACE_ID;
}

/**
 * Builds an HttpOnly SameSite=Lax Set-Cookie header for switching the active workspace.
 */
export function buildWorkspaceCookieHeader(workspaceId, { secure = false } = {}) {
  const safeId = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const attrs = [
    `${WORKSPACE_COOKIE_NAME}=${safeId}`,
    'Path=/',
    'Max-Age=31536000',
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

/**
 * Converts a workspace name into a clean lowercase URL-safe slug.
 */
export function slugifyWorkspaceName(name) {
  const base = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return base || 'workspace';
}

const sqlClientTags = new WeakMap();
let nextSqlClientTag = 1;

function getSqlClientTag(sql) {
  if (!sql || (typeof sql !== 'function' && typeof sql !== 'object')) return 0;
  let tag = sqlClientTags.get(sql);
  if (!tag) {
    tag = nextSqlClientTag++;
    sqlClientTags.set(sql, tag);
  }
  return tag;
}

/**
 * Lists all workspaces ordered with the default workspace first.
 */
export async function listWorkspaces(sql, { ownerUserId = null, bypassCache = false } = {}) {
  if (!sql || typeof sql !== 'function') {
    return [{ ...DEFAULT_WORKSPACE_ROW, campaign_count: 0 }];
  }

  const ownerKey = ownerUserId !== null && ownerUserId !== undefined ? String(Number(ownerUserId)) : 'all';
  const cacheKey = `sql:${getSqlClientTag(sql)}:owner:${ownerKey}`;
  const list = await workspacesListCache.getOrFetch(cacheKey, async () => {
    const rows = ownerUserId !== null && ownerUserId !== undefined
      ? await sql`
          SELECT
            w.id,
            w.name,
            w.slug,
            w.icon,
            w.is_default,
            w.owner_user_id,
            w.created_at,
            w.updated_at,
            COALESCE(fc.cnt, 0)::int AS campaign_count
          FROM workspaces w
          LEFT JOIN (
            SELECT workspace_id, COUNT(*)::int AS cnt
            FROM keyword_folders
            GROUP BY workspace_id
          ) fc ON fc.workspace_id = w.id
          WHERE w.owner_user_id = ${Number(ownerUserId)}
          ORDER BY w.is_default DESC, w.id ASC;
        `
      : await sql`
          SELECT
            w.id,
            w.name,
            w.slug,
            w.icon,
            w.is_default,
            w.owner_user_id,
            w.created_at,
            w.updated_at,
            COALESCE(fc.cnt, 0)::int AS campaign_count
          FROM workspaces w
          LEFT JOIN (
            SELECT workspace_id, COUNT(*)::int AS cnt
            FROM keyword_folders
            GROUP BY workspace_id
          ) fc ON fc.workspace_id = w.id
          ORDER BY w.is_default DESC, w.id ASC;
        `;

    if (!Array.isArray(rows) || rows.length === 0) {
      return [{ ...DEFAULT_WORKSPACE_ROW, campaign_count: 0 }];
    }
    return rows.map((r) => ({
      ...r,
      id: Number(r.id),
      is_default: Boolean(r.is_default),
      campaign_count: Number(r.campaign_count || 0)
    }));
  }, { ttlMs: 30_000, forceRefresh: bypassCache });

  return Array.isArray(list) ? list.map((w) => ({ ...w })) : [{ ...DEFAULT_WORKSPACE_ROW, campaign_count: 0 }];
}

/**
 * Fetches a single workspace by ID (optionally enforcing owner_user_id).
 */
export async function getWorkspaceById(sql, workspaceId, { ownerUserId = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!wid) return null;
  if (!sql || typeof sql !== 'function') {
    return wid === DEFAULT_WORKSPACE_ID ? { ...DEFAULT_WORKSPACE_ROW } : null;
  }

  const rows = ownerUserId !== null && ownerUserId !== undefined
    ? await sql`
        SELECT id, name, slug, icon, is_default, owner_user_id, created_at, updated_at
        FROM workspaces
        WHERE id = ${wid} AND owner_user_id = ${Number(ownerUserId)}
        LIMIT 1;
      `
    : await sql`
        SELECT id, name, slug, icon, is_default, owner_user_id, created_at, updated_at
        FROM workspaces
        WHERE id = ${wid}
        LIMIT 1;
      `;
  const row = rows?.[0];
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    is_default: Boolean(row.is_default)
  };
}

const WORKSPACE_ID_CACHE_TTL_MS = 30_000;
const _validWorkspaceCacheBySql = new WeakMap();
let _workspaceCacheGen = 0;

export function invalidateWorkspaceCache(sql = null) {
  _workspaceCacheGen += 1;
  if (sql && typeof sql === 'function') {
    _validWorkspaceCacheBySql.delete(sql);
  }
  workspacesListCache.invalidate('');
  bumpWorkspaceScopeEpoch(null, ['workspaces']);
}

/**
 * Resolves and validates the active workspace ID against the database (falls back to Default Workspace).
 */
export async function resolveActiveWorkspaceId(sql, request, searchParams = null, { ownerUserId = null, bypassCache = false } = {}) {
  const requestedId = parseWorkspaceIdFromRequest(request, searchParams);
  if (!sql || typeof sql !== 'function') return requestedId;

  const cacheScope = ownerUserId !== null && ownerUserId !== undefined ? `owner:${Number(ownerUserId)}` : 'global';
  const now = Date.now();
  if (!bypassCache) {
    const clientMap = _validWorkspaceCacheBySql.get(sql);
    const cached = clientMap?.get(cacheScope);
    if (cached && cached.gen === _workspaceCacheGen && now < cached.expiresAt) {
      if (cached.ids.has(requestedId)) return requestedId;
      return cached.fallbackId || DEFAULT_WORKSPACE_ID;
    }
  }

  const gen = _workspaceCacheGen;
  const all = await listWorkspaces(sql, { ownerUserId, bypassCache });
  const ids = new Set((Array.isArray(all) ? all : []).map((w) => Number(w.id)).filter((id) => Number.isInteger(id) && id > 0));
  const fallbackId = all?.[0]?.id ? Number(all[0].id) : DEFAULT_WORKSPACE_ID;

  if (gen === _workspaceCacheGen) {
    let clientMap = _validWorkspaceCacheBySql.get(sql);
    if (!clientMap) {
      clientMap = new Map();
      _validWorkspaceCacheBySql.set(sql, clientMap);
    }
    clientMap.set(cacheScope, {
      ids,
      fallbackId,
      gen,
      expiresAt: Date.now() + WORKSPACE_ID_CACHE_TTL_MS
    });
  }

  if (ids.has(requestedId)) return requestedId;
  return fallbackId;
}

function badWorkspaceReq(message) {
  const err = new Error(message);
  err.status = 400;
  err.statusCode = 400;
  return err;
}

/**
 * Creates a new Workspace + initializes its `workspace_settings` row.
 */
export async function createWorkspace(sql, { name, icon = 'briefcase', ownerUserId = null } = {}) {
  const cleanName = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  if (!cleanName) throw badWorkspaceReq('Workspace name is required.');
  if (icon !== undefined && icon !== null && typeof icon !== 'string') throw badWorkspaceReq('Workspace icon must be a string.');
  const cleanIcon = String(icon || 'briefcase').trim().slice(0, 64) || 'briefcase';
  const baseSlug = slugifyWorkspaceName(cleanName);
  const uniqueSlug = `${baseSlug}-${Date.now().toString(36).slice(-4)}${randomBytes(2).toString('hex')}`;
  const defaultExtractionTargets = buildDefaultExtractionTargetsForDb();
  const defaultPinGraphRules = normalizePinGraphRules();

  const created = await runInTx(sql, async (tx) => {
    const [row] = await tx`
      INSERT INTO workspaces (name, slug, icon, is_default, owner_user_id, created_at, updated_at)
      VALUES (${cleanName}, ${uniqueSlug}, ${cleanIcon}, FALSE, ${ownerUserId !== null ? Number(ownerUserId) : null}, NOW(), NOW())
      RETURNING id, name, slug, icon, is_default, owner_user_id, created_at, updated_at;
    `;

    if (row?.id) {
      await tx`
        INSERT INTO workspace_settings (
          workspace_id, max_pin_age_days, min_repin_count, min_save_count, default_serp_top_n,
          auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
          watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled, watchlist_sweep_interval_days,
          watchlist_pins_auto_related_enabled, watchlist_pins_related_limit,
          execution_mode, cookie_health, extraction_targets, pin_graph_rules, updated_at
        ) VALUES (
          ${row.id}, ${DEFAULT_WORKSPACE_SETTINGS.max_pin_age_days}, ${DEFAULT_WORKSPACE_SETTINGS.min_repin_count},
          ${DEFAULT_WORKSPACE_SETTINGS.min_save_count}, ${DEFAULT_WORKSPACE_SETTINGS.default_serp_top_n},
          ${DEFAULT_WORKSPACE_SETTINGS.auto_track_serp_creators}, ${DEFAULT_WORKSPACE_SETTINGS.guest_only_discovery},
          ${DEFAULT_WORKSPACE_SETTINGS.default_newborn_cadence_days},
          ${DEFAULT_WORKSPACE_SETTINGS.watchlist_daily_metrics_enabled}, ${DEFAULT_WORKSPACE_SETTINGS.watchlist_full_sweep_enabled},
          ${DEFAULT_WORKSPACE_SETTINGS.watchlist_sweep_interval_days},
          ${DEFAULT_WORKSPACE_SETTINGS.watchlist_pins_auto_related_enabled}, ${DEFAULT_WORKSPACE_SETTINGS.watchlist_pins_related_limit},
          ${DEFAULT_WORKSPACE_SETTINGS.execution_mode}, ${DEFAULT_WORKSPACE_SETTINGS.cookie_health},
          ${jsonbParam(tx, defaultExtractionTargets)}, ${jsonbParam(tx, defaultPinGraphRules)}, NOW()
        )
        ON CONFLICT (workspace_id) DO NOTHING;
      `;
    }
    return row || null;
  });

  invalidateWorkspaceCache(sql);

  return created
    ? { ...created, id: Number(created.id), is_default: Boolean(created.is_default), campaign_count: 0 }
    : null;
}

/**
 * Updates a workspace's name or icon.
 */
export async function updateWorkspace(sql, workspaceId, { name, icon } = {}, { ownerUserId = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!wid) throw badWorkspaceReq('Valid numeric workspace ID is required.');
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw badWorkspaceReq('Workspace name cannot be empty.');
  const cleanName = name !== undefined ? name.trim().slice(0, 120) : null;
  if (icon !== undefined && icon !== null && typeof icon !== 'string') throw badWorkspaceReq('Workspace icon must be a string.');
  const cleanIcon = (icon !== undefined && icon !== null) ? icon.trim().slice(0, 64) : null;

  const rows = ownerUserId !== null && ownerUserId !== undefined
    ? await sql`
        UPDATE workspaces
        SET
          name = COALESCE(${cleanName}, name),
          icon = COALESCE(${cleanIcon}, icon),
          updated_at = NOW()
        WHERE id = ${wid} AND owner_user_id = ${Number(ownerUserId)}
        RETURNING id, name, slug, icon, is_default, owner_user_id, created_at, updated_at;
      `
    : await sql`
        UPDATE workspaces
        SET
          name = COALESCE(${cleanName}, name),
          icon = COALESCE(${cleanIcon}, icon),
          updated_at = NOW()
        WHERE id = ${wid}
        RETURNING id, name, slug, icon, is_default, owner_user_id, created_at, updated_at;
      `;

  const updated = rows?.[0];
  if (!updated) return null;
  invalidateWorkspaceCache(sql);
  return { ...updated, id: Number(updated.id), is_default: Boolean(updated.is_default) };
}

/**
 * Deletes a non-default workspace (never allows deleting the default or last remaining workspace).
 * Busts workspace, folder, and pulse caches on delete.
 */
export async function deleteWorkspace(sql, workspaceId, { ownerUserId = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!wid) {
    const err = new Error('Valid numeric workspace ID is required.');
    err.status = 400;
    throw err;
  }

  const target = await getWorkspaceById(sql, wid, { ownerUserId });
  if (!target) return null;
  if (target.is_default || target.id === DEFAULT_WORKSPACE_ID) {
    const err = new Error('Cannot delete the default workspace.');
    err.status = 400;
    throw err;
  }

  const remaining = await listWorkspaces(sql, { ownerUserId });
  if (Array.isArray(remaining) && remaining.length <= 1) {
    const err = new Error('Cannot delete the last remaining workspace.');
    err.status = 400;
    throw err;
  }

  const deleted = await deleteWorkspaceWithOrphanReap(sql, wid, { ownerUserId });
  if (deleted) {
    invalidateWorkspaceCache(sql);
    invalidateWorkspaceCaches(wid);
    invalidateFolderCache(null, wid);
    await invalidateGlobalPulseCache(wid).catch(() => {});
    return { ...deleted, id: Number(deleted.id) };
  }
  return null;
}
