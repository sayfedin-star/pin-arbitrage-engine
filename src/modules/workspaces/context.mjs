/**
 * Workspace Context, Settings SSOT & Strict `enc:v1:` Cookie Vault (`src/modules/workspaces/context.mjs`)
 *
 * Layer-2 leaf split from `workspaces/service.mjs` (zero feature-module imports):
 * - Workspace identity resolution & fail-closed `assertFolderInWorkspace`
 * - Workspace CRUD & unified `workspace_settings` SSOT
 * - Strict `enc:v1:` AES-256-GCM AAD-bound Pinterest session cookie vault
 *   (zero plaintext write/read fallbacks; WS 2+ never inherits WS 1 or env cookies)
 */

import { formatPinterestCookie } from '../../utils.mjs';
import {
  assertNoHeaderInjection,
  buildWorkspaceCookieAad,
  encryptSecret,
  decryptSecret
} from '../../lib/secret-crypto.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import { jsonbParam } from '../../db/client.mjs';

export const DEFAULT_WORKSPACE_ID = 1;
export const WORKSPACE_COOKIE_NAME = 'pae_workspace_id';
export const VALID_TRACKING_SOURCES = Object.freeze(['search', 'newborn', 'creator', 'related']);
export const VALID_WATCHLIST_TYPES = Object.freeze(['creator', 'domain', 'pin']);
export const VALID_CREATOR_TRACKING_MODES = Object.freeze(['metrics_only', 'metrics_full_catalog']);

const DEFAULT_WORKSPACE_ROW = Object.freeze({
  id: DEFAULT_WORKSPACE_ID,
  name: 'Default Workspace',
  slug: 'default',
  icon: 'briefcase',
  is_default: true,
  owner_user_id: null
});

export const DEFAULT_WORKSPACE_SETTINGS = Object.freeze({
  workspace_id: DEFAULT_WORKSPACE_ID,
  max_pin_age_days: 30,
  min_repin_count: 20,
  min_save_count: 0,
  default_serp_top_n: 20,
  execution_mode: 'fleet',
  extraction_targets: {
    search: { enabled: true, target_pins: 500 },
    boards: { enabled: true, max_boards: 10, target_pins_per_board: 100 },
    idea_page: { enabled: true, target_pins: 250 },
    home_feed: { enabled: false, target_pins: 250 },
    related_pins: { enabled: false, target_pins: 300 }
  },
  pin_graph_rules: {
    auto_trigger_enabled: false,
    min_repins: 500,
    linkless_only: false,
    max_pages: 20
  },
  cookie_health: 'missing',
  cookie_checked_at: null,
  cookie_last_error: null,
  rule_profiles: []
});

/**
 * Parses a positive integer workspace ID or returns null.
 */
export function parsePositiveWorkspaceId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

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
  const cleanName = String(name || '').trim().slice(0, 120);
  if (!cleanName) {
    const err = new Error('Workspace name is required.');
    err.status = 400;
    throw err;
  }

  const cleanIcon = String(icon || 'briefcase').trim().slice(0, 64) || 'briefcase';
  const baseSlug = slugifyWorkspaceName(cleanName);
  const uniqueSlug = `${baseSlug}-${Date.now().toString(36).slice(-4)}`;

  const [created] = await sql`
    INSERT INTO workspaces (name, slug, icon, is_default, owner_user_id, created_at, updated_at)
    VALUES (${cleanName}, ${uniqueSlug}, ${cleanIcon}, FALSE, ${ownerUserId !== null ? Number(ownerUserId) : null}, NOW(), NOW())
    RETURNING id, name, slug, icon, is_default, owner_user_id, created_at, updated_at;
  `;

  if (created?.id) {
    await sql`
      INSERT INTO workspace_settings (workspace_id)
      VALUES (${created.id})
      ON CONFLICT (workspace_id) DO NOTHING;
    `;
  }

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
    throw err;
  }

  const cleanName = name !== undefined ? String(name).trim().slice(0, 120) : null;
  if (name !== undefined && !cleanName) {
    const err = new Error('Workspace name cannot be empty.');
    err.status = 400;
    throw err;
  }
  const cleanIcon = icon !== undefined ? String(icon).trim().slice(0, 64) : null;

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

  const rows = ownerUserId !== null && ownerUserId !== undefined
    ? await sql`
        DELETE FROM workspaces
        WHERE id = ${wid}
          AND is_default = FALSE
          AND owner_user_id = ${Number(ownerUserId)}
          AND (SELECT COUNT(*) FROM workspaces WHERE owner_user_id = ${Number(ownerUserId)}) > 1
        RETURNING id, name, slug;
      `
    : await sql`
        DELETE FROM workspaces
        WHERE id = ${wid}
          AND is_default = FALSE
          AND (SELECT COUNT(*) FROM workspaces) > 1
        RETURNING id, name, slug;
      `;

  if (rows?.[0]) {
    const wsSettingsKeys = [
      `keyword_crawl_settings_ws_${wid}`,
      `newborn_engine_settings_ws_${wid}`,
      `newborn_launchpad_cache_ws_${wid}`,
      `creator_hub_settings_ws_${wid}`
    ];
    await sql`
      DELETE FROM app_settings
      WHERE key = ANY(${wsSettingsKeys}::text[]);
    `;
    invalidateWorkspaceCache(sql);
    invalidateFolderCache(null, wid);
    await invalidateGlobalPulseCache(wid).catch(() => {});
    return { ...rows[0], id: Number(rows[0].id) };
  }
  return null;
}

/**
 * Fail-closed ownership guard verifying that `folderId` belongs to `workspaceId`.
 * Returns the folder metadata row if owned, or throws a 404 Error if missing/cross-workspace.
 */
export async function assertFolderInWorkspace(sql, folderId, workspaceId) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!Number.isInteger(fid) || fid <= 0) {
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
    SELECT id, name, workspace_id, serp_top_n, metadata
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
  return row;
}

function normalizeExtractionTargets(raw = {}, base = DEFAULT_WORKSPACE_SETTINGS.extraction_targets) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const fallback = (base && typeof base === 'object') ? base : DEFAULT_WORKSPACE_SETTINGS.extraction_targets;
  const clampInt = (v, fb, min, max) => {
    if (v === undefined || v === null || v === '') return fb;
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fb;
  };
  const normBool = (v, fb) => (typeof v === 'boolean' ? v : fb);

  const mkTarget = (key, defaultObj, minPins, maxPins) => {
    const baseSub = (fallback[key] && typeof fallback[key] === 'object') ? fallback[key] : defaultObj;
    const patchSub = (src[key] && typeof src[key] === 'object') ? src[key] : {};
    return {
      enabled: normBool(patchSub.enabled, normBool(baseSub.enabled, defaultObj.enabled)),
      target_pins: clampInt(patchSub.target_pins, baseSub.target_pins ?? defaultObj.target_pins, minPins, maxPins)
    };
  };

  const baseBoards = (fallback.boards && typeof fallback.boards === 'object')
    ? fallback.boards
    : DEFAULT_WORKSPACE_SETTINGS.extraction_targets.boards;
  const patchBoards = (src.boards && typeof src.boards === 'object') ? src.boards : {};

  return {
    search: mkTarget('search', DEFAULT_WORKSPACE_SETTINGS.extraction_targets.search, 10, 5000),
    boards: {
      enabled: normBool(patchBoards.enabled, normBool(baseBoards.enabled, true)),
      max_boards: clampInt(patchBoards.max_boards, baseBoards.max_boards ?? 10, 1, 100),
      target_pins_per_board: clampInt(patchBoards.target_pins_per_board, baseBoards.target_pins_per_board ?? 100, 10, 2000)
    },
    idea_page: mkTarget('idea_page', DEFAULT_WORKSPACE_SETTINGS.extraction_targets.idea_page, 10, 5000),
    home_feed: mkTarget('home_feed', DEFAULT_WORKSPACE_SETTINGS.extraction_targets.home_feed, 10, 5000),
    related_pins: mkTarget('related_pins', DEFAULT_WORKSPACE_SETTINGS.extraction_targets.related_pins, 10, 5000)
  };
}

function normalizePinGraphRules(raw = {}, base = DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const fallback = (base && typeof base === 'object') ? base : DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules;
  const clampInt = (v, fb, min, max) => {
    if (v === undefined || v === null || v === '') return fb;
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fb;
  };
  const autoTrigger = typeof src.auto_trigger_enabled === 'boolean'
    ? src.auto_trigger_enabled
    : (typeof fallback.auto_trigger_enabled === 'boolean' ? fallback.auto_trigger_enabled : false);
  const linklessOnly = typeof src.linkless_only === 'boolean'
    ? src.linkless_only
    : (typeof fallback.linkless_only === 'boolean' ? fallback.linkless_only : false);
  return {
    auto_trigger_enabled: autoTrigger,
    min_repins: clampInt(src.min_repins, fallback.min_repins ?? 500, 0, 10_000_000),
    linkless_only: linklessOnly,
    max_pages: clampInt(src.max_pages, fallback.max_pages ?? 20, 1, 200)
  };
}

/**
 * Reads unified workspace settings (falling back cleanly to V4 defaults when offline or uninitialized).
 */
export async function getWorkspaceSettings(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    return {
      ...DEFAULT_WORKSPACE_SETTINGS,
      extraction_targets: normalizeExtractionTargets(),
      pin_graph_rules: normalizePinGraphRules(),
      workspace_id: wid
    };
  }

  const [row] = await sql`
    SELECT
      workspace_id,
      max_pin_age_days,
      min_repin_count,
      min_save_count,
      default_serp_top_n,
      execution_mode,
      extraction_targets,
      pin_graph_rules,
      (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
      rule_profiles,
      updated_at
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  if (!row) {
    return {
      ...DEFAULT_WORKSPACE_SETTINGS,
      extraction_targets: normalizeExtractionTargets(),
      pin_graph_rules: normalizePinGraphRules(),
      workspace_id: wid,
      has_cookie: false,
      cookie_health: 'missing',
      cookie_checked_at: null,
      cookie_last_error: null
    };
  }
  const hasCookie = Boolean(row.has_cookie);
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    ...row,
    workspace_id: Number(row.workspace_id),
    max_pin_age_days: Number(row.max_pin_age_days ?? 30),
    min_repin_count: Number(row.min_repin_count ?? 20),
    min_save_count: Number(row.min_save_count ?? 0),
    default_serp_top_n: Number(row.default_serp_top_n ?? 20),
    extraction_targets: normalizeExtractionTargets(row.extraction_targets),
    pin_graph_rules: normalizePinGraphRules(row.pin_graph_rules),
    has_cookie: hasCookie,
    cookie_health: row.cookie_health || (hasCookie ? 'untested' : 'missing'),
    cookie_checked_at: row.cookie_checked_at || null,
    cookie_last_error: row.cookie_last_error || null
  };
}

/**
 * Updates unified workspace settings with strict bounds validation.
 */
export async function updateWorkspaceSettings(sql, workspaceId, patch = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const current = await getWorkspaceSettings(sql, wid);

  const clamp = (val, fallback, min, max) => {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Math.round(Number(val));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };

  const maxPinAgeDays = clamp(patch.max_pin_age_days, current.max_pin_age_days, 1, 3650);
  const minRepinCount = clamp(patch.min_repin_count, current.min_repin_count, 0, 10_000_000);
  const minSaveCount = clamp(patch.min_save_count, current.min_save_count, 0, 10_000_000);
  const defaultSerpTopN = clamp(patch.default_serp_top_n, current.default_serp_top_n, 5, 100);
  const rawMode = String(patch.execution_mode ?? current.execution_mode ?? 'auto').trim().toLowerCase();
  const executionMode = ['auto', 'direct', 'fleet'].includes(rawMode) ? rawMode : 'auto';
  const extractionTargets = normalizeExtractionTargets(patch.extraction_targets, current.extraction_targets);
  const pinGraphRules = normalizePinGraphRules(patch.pin_graph_rules, current.pin_graph_rules);
  const ruleProfiles = Array.isArray(patch.rule_profiles)
    ? patch.rule_profiles
    : (Array.isArray(current.rule_profiles) ? current.rule_profiles : []);

  const [saved] = await sql`
    INSERT INTO workspace_settings (
      workspace_id,
      max_pin_age_days,
      min_repin_count,
      min_save_count,
      default_serp_top_n,
      execution_mode,
      extraction_targets,
      pin_graph_rules,
      rule_profiles,
      updated_at
    ) VALUES (
      ${wid},
      ${maxPinAgeDays},
      ${minRepinCount},
      ${minSaveCount},
      ${defaultSerpTopN},
      ${executionMode},
      ${jsonbParam(sql, extractionTargets)},
      ${jsonbParam(sql, pinGraphRules)},
      ${jsonbParam(sql, ruleProfiles)},
      NOW()
    )
    ON CONFLICT (workspace_id) DO UPDATE SET
      max_pin_age_days = EXCLUDED.max_pin_age_days,
      min_repin_count = EXCLUDED.min_repin_count,
      min_save_count = EXCLUDED.min_save_count,
      default_serp_top_n = EXCLUDED.default_serp_top_n,
      execution_mode = EXCLUDED.execution_mode,
      extraction_targets = EXCLUDED.extraction_targets,
      pin_graph_rules = EXCLUDED.pin_graph_rules,
      rule_profiles = EXCLUDED.rule_profiles,
      updated_at = NOW()
    RETURNING
      workspace_id,
      max_pin_age_days,
      min_repin_count,
      min_save_count,
      default_serp_top_n,
      execution_mode,
      extraction_targets,
      pin_graph_rules,
      (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
      rule_profiles,
      updated_at;
  `;

  const hasCookie = Boolean(saved?.has_cookie);
  return {
    ...saved,
    has_cookie: hasCookie,
    cookie_health: saved?.cookie_health || (hasCookie ? 'untested' : 'missing'),
    cookie_checked_at: saved?.cookie_checked_at || null,
    cookie_last_error: saved?.cookie_last_error || null,
    extraction_targets: normalizeExtractionTargets(saved?.extraction_targets, extractionTargets),
    pin_graph_rules: normalizePinGraphRules(saved?.pin_graph_rules, pinGraphRules)
  };
}

/**
 * Returns strictly redacted Zone-A cookie status for a workspace.
 * [INVARIANT: ZERO-SECRET-LEAK] NEVER returns raw cookie value or token prefixes.
 */
export async function getWorkspaceCookieStatus(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    return {
      workspace_id: wid,
      has_cookie: false,
      is_configured: false,
      preview: '',
      cookie_health: 'missing',
      cookie_checked_at: null,
      cookie_last_error: null
    };
  }
  const [row] = await sql`
    SELECT
      (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
      updated_at
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  const hasCookie = Boolean(row?.has_cookie);
  return {
    workspace_id: wid,
    has_cookie: hasCookie,
    is_configured: hasCookie,
    preview: hasCookie ? '[CONFIGURED]' : '',
    cookie_health: row?.cookie_health || (hasCookie ? 'untested' : 'missing'),
    cookie_checked_at: row?.cookie_checked_at || null,
    cookie_last_error: row?.cookie_last_error || null,
    updated_at: row?.updated_at || null
  };
}

/**
 * Write-only Zone-A Pinterest Session Cookie persistence per workspace.
 * Strictly encrypts using AES-256-GCM (`enc:v1:...`) with `COOKIE_ENCRYPTION_KEY` and workspace AAD.
 * NEVER falls back to plaintext writes and NEVER returns raw cookie text.
 */
export async function saveWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, rawCookie = '', options = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof rawCookie !== 'string') {
    const err = new Error('A valid Pinterest session cookie string (> 10 characters) is required.');
    err.status = 400;
    throw err;
  }
  assertNoHeaderInjection(rawCookie);
  const cleanRaw = rawCookie.trim();
  if (cleanRaw.length <= 10) {
    const err = new Error('A valid Pinterest session cookie string (> 10 characters) is required.');
    err.status = 400;
    throw err;
  }
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to save workspace cookie.');
  }

  const aad = buildWorkspaceCookieAad(wid);
  const storedValue = encryptSecret(cleanRaw, {
    aad,
    env: options?.env || null
  });

  await sql`
    INSERT INTO workspace_settings (
      workspace_id,
      pinterest_cookie_enc,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
      updated_at
    )
    VALUES (${wid}, ${storedValue}, 'untested', NULL, NULL, NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET
      pinterest_cookie_enc = EXCLUDED.pinterest_cookie_enc,
      cookie_health = 'untested',
      cookie_checked_at = NULL,
      cookie_last_error = NULL,
      updated_at = NOW();
  `;

  return {
    workspace_id: wid,
    has_cookie: true,
    is_configured: true,
    preview: '[CONFIGURED]',
    cookie_health: 'untested',
    cookie_checked_at: null,
    cookie_last_error: null
  };
}

/**
 * Clears the Zone-A Pinterest Session Cookie for a workspace.
 */
export async function clearWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to clear workspace cookie.');
  }

  await sql`
    UPDATE workspace_settings
    SET
      pinterest_cookie_enc = NULL,
      cookie_health = 'missing',
      cookie_checked_at = NULL,
      cookie_last_error = NULL,
      updated_at = NOW()
    WHERE workspace_id = ${wid};
  `;

  return {
    workspace_id: wid,
    has_cookie: false,
    is_configured: false,
    preview: '',
    cookie_health: 'missing',
    cookie_checked_at: null,
    cookie_last_error: null
  };
}

/**
 * Internal resolver for a specific workspace's stored `enc:v1:` Pinterest session cookie.
 * Strictly rejects plaintext or tampered values (fail-closed) and NEVER logs raw secrets.
 */
export async function resolveWorkspaceRawCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, options = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!wid || !sql || typeof sql !== 'function') {
    return { rawCookie: '', source: 'none', decryptFailed: false };
  }
  try {
    const [row] = await sql`
      SELECT pinterest_cookie_enc
      FROM workspace_settings
      WHERE workspace_id = ${wid}
      LIMIT 1;
    `;
    const raw = typeof row?.pinterest_cookie_enc === 'string' ? row.pinterest_cookie_enc.trim() : '';
    if (raw.length > 0) {
      const decrypted = decryptSecret(raw, {
        aad: buildWorkspaceCookieAad(wid),
        env: options?.env || null
      });
      if (decrypted.length > 10) {
        return { rawCookie: decrypted, source: `workspace:${wid}:pinterest_cookie_enc`, decryptFailed: false };
      }
    }
  } catch (err) {
    if (
      err?.code === 'SECRET_DECRYPT_FAILED' ||
      err?.code === 'UNENCRYPTED_SECRET_REJECTED' ||
      err?.code === 'COOKIE_ENCRYPTION_KEY_MISSING' ||
      err?.code === 'INVALID_ENCRYPTION_KEY' ||
      err?.code === 'INVALID_SECRET_CHARS'
    ) {
      console.error(`[workspaces/context] Failed to decrypt cookie for workspace ${wid}: ${err.code}`);
      return { rawCookie: '', source: 'decrypt_error', decryptFailed: true, errorCode: err.code };
    }
    throw err;
  }
  return { rawCookie: '', source: 'none', decryptFailed: false };
}

/**
 * Canonical Single Source of Truth (SSOT) Pinterest Session Cookie resolver across all crawlers, routes, and services.
 * Resolution priority:
 * 1. `workspace_settings.pinterest_cookie_enc` (`enc:v1:` AES-256-GCM) for the requested `workspaceId`.
 *    Fail-closed on decrypt/plaintext failure: never falls back to runtime or env cookies.
 * 2. Strict Workspace Isolation: WS 2+ NEVER inherits WS 1 or global env cookies.
 * 3. Default Workspace (1) fallback ONLY if DB vault is empty: explicit `runtimeCookie` -> `env.PINTEREST_COOKIE`.
 */
export async function resolveActivePinterestCookie(sql, { workspaceId = DEFAULT_WORKSPACE_ID, env = null, runtimeCookie = '' } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  // 1. Primary SSOT: workspace_settings.pinterest_cookie_enc
  const wsResolved = await resolveWorkspaceRawCookie(sql, wid, { env });
  if (wsResolved.decryptFailed) {
    return {
      workspaceId: wid,
      rawCookie: '',
      formattedCookie: '',
      hasCookie: false,
      decryptFailed: true,
      misconfigured: true,
      errorCode: wsResolved.errorCode || 'SECRET_DECRYPT_FAILED',
      source: 'decrypt_error'
    };
  }
  if (wsResolved.rawCookie && wsResolved.rawCookie.length > 10) {
    return {
      workspaceId: wid,
      rawCookie: wsResolved.rawCookie,
      formattedCookie: formatPinterestCookie(wsResolved.rawCookie),
      hasCookie: true,
      decryptFailed: false,
      source: wsResolved.source
    };
  }

  // 2. Strict Workspace Isolation: WS 2+ never inherits WS 1 or global env cookies
  if (wid !== DEFAULT_WORKSPACE_ID) {
    return {
      workspaceId: wid,
      rawCookie: '',
      formattedCookie: '',
      hasCookie: false,
      source: 'none'
    };
  }

  // 3. Explicit runtime override (WS 1 only when DB vault is empty)
  const cleanRuntime = typeof runtimeCookie === 'string' ? runtimeCookie.trim() : '';
  if (cleanRuntime.length > 10) {
    return {
      workspaceId: wid,
      rawCookie: cleanRuntime,
      formattedCookie: formatPinterestCookie(cleanRuntime),
      hasCookie: true,
      source: 'runtime'
    };
  }

  // 4. Environment fallback (WS 1 only when DB vault is empty)
  const envCandidates = [
    { val: env?.PINTEREST_COOKIE, src: 'env:PINTEREST_COOKIE' },
    { val: typeof process !== 'undefined' ? process.env?.PINTEREST_COOKIE : '', src: 'process_env:PINTEREST_COOKIE' }
  ];
  for (const cand of envCandidates) {
    const clean = typeof cand.val === 'string' ? cand.val.trim() : '';
    if (clean.length > 10) {
      return {
        workspaceId: wid,
        rawCookie: clean,
        formattedCookie: formatPinterestCookie(clean),
        hasCookie: true,
        source: cand.src
      };
    }
  }

  return {
    workspaceId: wid,
    rawCookie: '',
    formattedCookie: '',
    hasCookie: false,
    source: 'none'
  };
}
