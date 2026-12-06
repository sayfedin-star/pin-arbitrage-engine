/**
 * Workspace Context, Settings SSOT & Strict `enc:v1:` Cookie Vault (`src/modules/workspaces/context.mjs`)
 *
 * Layer-3 module (zero feature-module imports):
 * - Workspace identity resolution & fail-closed `assertFolderInWorkspace`
 * - Workspace CRUD & unified `workspace_settings` SSOT
 * - Re-exports pure settings helpers & encrypted cookie vault operations
 */

import { invalidateFolderCache, invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import { runInTx } from '../../db/client.mjs';
import { deleteWorkspaceWithOrphanReap, parseStrictPositiveInt } from './entity-lifecycle.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  WORKSPACE_COOKIE_NAME,
  VALID_TRACKING_SOURCES,
  VALID_WATCHLIST_TYPES,
  VALID_WATCHLIST_SWEEP_MODES,
  VALID_CREATOR_TRACKING_MODES,
  VALID_WATCHLIST_SWEEP_INTERVALS,
  VALID_NEWBORN_CADENCE_DAYS,
  DEFAULT_WORKSPACE_SETTINGS,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepMode,
  normalizeNewbornCadenceDays,
  normalizePinGraphRules,
  buildRelatedPinsStatus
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
  DEFAULT_WORKSPACE_SETTINGS,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepMode,
  normalizeNewbornCadenceDays,
  normalizePinGraphRules,
  buildRelatedPinsStatus
};

export {
  getWorkspaceSettings,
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

/**
 * Lists all workspaces ordered with the default workspace first.
 */
export async function listWorkspaces(sql, { ownerUserId = null } = {}) {
  if (!sql || typeof sql !== 'function') {
    return [{ ...DEFAULT_WORKSPACE_ROW, campaign_count: 0 }];
  }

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
  if (sql && typeof sql === 'function') {
    _validWorkspaceCacheBySql.delete(sql);
    return;
  }
  _workspaceCacheGen++;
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

  const all = await listWorkspaces(sql, { ownerUserId });
  const ids = new Set((Array.isArray(all) ? all : []).map((w) => Number(w.id)).filter((id) => Number.isInteger(id) && id > 0));
  const fallbackId = all?.[0]?.id ? Number(all[0].id) : DEFAULT_WORKSPACE_ID;

  let clientMap = _validWorkspaceCacheBySql.get(sql);
  if (!clientMap) {
    clientMap = new Map();
    _validWorkspaceCacheBySql.set(sql, clientMap);
  }
  clientMap.set(cacheScope, {
    ids,
    fallbackId,
    gen: _workspaceCacheGen,
    expiresAt: now + WORKSPACE_ID_CACHE_TTL_MS
  });

  if (ids.has(requestedId)) return requestedId;
  return fallbackId;
}

/**
 * Creates a new Workspace + initializes its `workspace_settings` row.
 */
export async function createWorkspace(sql, { name, icon = 'briefcase', ownerUserId = null } = {}) {
  const cleanName = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  if (!cleanName) {
    const err = new Error('Workspace name is required.');
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  if (icon !== undefined && icon !== null && typeof icon !== 'string') {
    const err = new Error('Workspace icon must be a string.');
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  const cleanIcon = String(icon || 'briefcase').trim().slice(0, 64) || 'briefcase';
  const baseSlug = slugifyWorkspaceName(cleanName);
  const uniqueSlug = `${baseSlug}-${Date.now().toString(36).slice(-4)}`;

  const created = await runInTx(sql, async (tx) => {
    const [row] = await tx`
      INSERT INTO workspaces (name, slug, icon, is_default, owner_user_id, created_at, updated_at)
      VALUES (${cleanName}, ${uniqueSlug}, ${cleanIcon}, FALSE, ${ownerUserId !== null ? Number(ownerUserId) : null}, NOW(), NOW())
      RETURNING id, name, slug, icon, is_default, owner_user_id, created_at, updated_at;
    `;

    if (row?.id) {
      await tx`
        INSERT INTO workspace_settings (workspace_id)
        VALUES (${row.id})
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
  if (!wid) {
    const err = new Error('Valid numeric workspace ID is required.');
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }

  if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
    const err = new Error('Workspace name cannot be empty.');
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  const cleanName = name !== undefined ? name.trim().slice(0, 120) : null;
  if (icon !== undefined && icon !== null && typeof icon !== 'string') {
    const err = new Error('Workspace icon must be a string.');
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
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
    invalidateFolderCache(null, wid);
    await invalidateGlobalPulseCache(wid).catch(() => {});
    return { ...deleted, id: Number(deleted.id) };
  }
  return null;
}

/**
 * Fail-closed ownership guard verifying that `folderId` belongs to `workspaceId`.
 * Returns the folder metadata row if owned, or throws a 404 Error if missing/cross-workspace.
 */
export async function assertFolderInWorkspace(sql, folderId, workspaceId) {
  const fid = parseStrictPositiveInt(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!fid) {
    const err = new Error('Valid numeric folder ID is required.');
    err.status = 400;
    throw err;
  }
  if (!sql || typeof sql !== 'function') {
    const err = new Error(`Folder ${fid} not found in workspace ${wid}.`);
    err.status = 404;
    throw err;
  }

  const rows = await sql`
    SELECT
      id,
      name,
      workspace_id,
      serp_top_n,
      serp_crawl_enabled,
      newborn_crawl_enabled,
      velocity_tracking_enabled,
      pin_graph_rules,
      metadata
    FROM keyword_folders
    WHERE id = ${fid} AND workspace_id = ${wid}
    LIMIT 1;
  `;

  const row = rows?.[0];
  if (!row) {
    const notFound = new Error(`Folder ${fid} not found.`);
    notFound.status = 404;
    throw notFound;
  }
  return {
    ...row,
    id: Number(row.id),
    name: row.name,
    workspace_id: Number(row.workspace_id ?? wid),
    serp_top_n: row.serp_top_n === undefined ? null : row.serp_top_n,
    serp_crawl_enabled: row.serp_crawl_enabled ?? true,
    newborn_crawl_enabled: row.newborn_crawl_enabled ?? true,
    velocity_tracking_enabled: row.velocity_tracking_enabled ?? true,
    pin_graph_rules: row.pin_graph_rules && typeof row.pin_graph_rules === 'object' ? row.pin_graph_rules : {},
    metadata: row.metadata && typeof row.metadata === 'object' ? row.metadata : {}
  };
}
