/**
 * src/routes/newborn-helpers.mjs
 *
 * Layer-5a shared helpers for Newborn / Discover native Fastify route plugins:
 * - `NEWBORN_CRAWLER_PATHS`
 * - `deepMergePlain` (prototype-pollution safe recursive plain-object merge)
 * - `buildHuntOverridesFromBody` (deadlock-free surface mapping)
 * - `computeEstimatedPinBudget`
 * - `resolveExecutionMode`
 * - `validateNewbornQueryOwnership`
 */

import { CircuitBreakerOpenError } from '../core/pinterest/client.mjs';
import { resolveGitHubAuth } from '../http/github-workflow.mjs';
import { createHttpError, jsonResponse, redactSecrets } from '../http/security-and-response.mjs';
import { isNewbornFolderPaused } from '../lib/sql-guards.mjs';
import {
  assertFolderInWorkspace,
  EXTRACTION_TARGET_BOUNDS,
  VALID_RELATED_PIN_ENGINE_MODES
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { assertRunInWorkspace } from '../modules/newborn/queries.mjs';
import { getNewbornKeywordClusterById } from '../modules/newborn/cluster-builder.mjs';

export const NEWBORN_CRAWLER_PATHS = new Set([
  '/api/newborn/discover',
  '/api/newborn/snowball',
  '/api/newborn/auto-run',
  '/api/newborn/candidates/fetch-accounts',
  '/api/newborn/cluster/hunt'
]);

const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const safeNum = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fb);

export function deepMergePlain(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return base;
  const out = {};
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    for (const k of Object.keys(base)) {
      if (FORBIDDEN_MERGE_KEYS.has(k)) continue;
      out[k] = base[k];
    }
  }
  for (const k of Object.keys(extra)) {
    if (FORBIDDEN_MERGE_KEYS.has(k)) continue;
    const v = extra[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const existing = Object.prototype.hasOwnProperty.call(out, k) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])
        ? out[k]
        : {};
      out[k] = deepMergePlain(existing, v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Translates direct Hunt Card inputs (`filters`, `paths`, `target_pins`) into
 * normalized `settings_overrides` merged with any explicit `settings_overrides` / `overrides`.
 * Preserves default-disabled `related_pin_snowball` / `snowball` unless explicitly enabled.
 */
export function buildHuntOverridesFromBody(body = {}, { isSnowball = false } = {}) {
  const explicit = body?.settings_overrides ?? body?.overrides ?? null;
  const patch = {};

  const f = (body?.filters && typeof body.filters === 'object') ? body.filters : {};
  const maxAge = f.max_age_days ?? body?.max_age_days;
  const minRepins = f.min_repin_count ?? f.min_repins ?? body?.min_repin_count ?? body?.min_repins;
  const minSaves = f.min_save_count ?? f.min_saves ?? body?.min_save_count ?? body?.min_saves;
  const resolveRootPin = f.resolve_root_pin ?? body?.resolve_root_pin ?? f.strict_root_age ?? body?.strict_root_age;

  if (maxAge !== undefined || minRepins !== undefined || minSaves !== undefined || resolveRootPin !== undefined) {
    patch.qualification = {};
    if (maxAge !== undefined && maxAge !== null && maxAge !== '') {
      patch.qualification.max_age_days = Math.max(1, Math.min(365, safeNum(maxAge, 30) || 30));
    }
    if (minRepins !== undefined && minRepins !== null && minRepins !== '') {
      patch.qualification.min_repin_count = Math.max(0, Math.min(100000, safeNum(minRepins, 0)));
    }
    if (minSaves !== undefined && minSaves !== null && minSaves !== '') {
      patch.qualification.min_save_count = Math.max(0, Math.min(100000, safeNum(minSaves, 0)));
    }
    if (resolveRootPin !== undefined) {
      patch.qualification.resolve_root_pin = Boolean(resolveRootPin);
    }
  }

  const maxHydrations = f.max_pin_hydrations_per_run ?? body?.max_pin_hydrations_per_run ?? body?.hydration?.max_pin_hydrations_per_run;
  if (maxHydrations !== undefined && maxHydrations !== null && maxHydrations !== '') {
    patch.discovery = {
      ...(patch.discovery || {}),
      hydration: {
        max_pin_hydrations_per_run: Math.max(5, Math.min(5000, Math.round(safeNum(maxHydrations, 500) || 500)))
      }
    };
  }

  const rawGuestOnly = body?.guest_only_discovery ?? f.guest_only_discovery;
  if (rawGuestOnly !== undefined && rawGuestOnly !== null) {
    if (typeof rawGuestOnly !== 'boolean') {
      throw createHttpError(400, 'guest_only_discovery must be a boolean.', { code: 'BAD_REQUEST' });
    }
    patch.discovery = {
      ...(patch.discovery || {}),
      guest_only_discovery: rawGuestOnly
    };
  }
  const rawEngineMode = body?.related_engine_mode ?? body?.engine_mode ?? body?.paths?.related?.engine_mode ?? body?.paths?.related_pins?.engine_mode;
  if (rawEngineMode !== undefined && rawEngineMode !== null && rawEngineMode !== '') {
    const cleanEngine = typeof rawEngineMode === 'string' ? rawEngineMode.trim().toLowerCase() : '';
    if (!VALID_RELATED_PIN_ENGINE_MODES.includes(cleanEngine)) {
      throw createHttpError(400, `Invalid related_engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`, { code: 'BAD_REQUEST' });
    }
    patch.discovery = {
      ...(patch.discovery || {}),
      related_engine_mode: cleanEngine
    };
  }

  const p = (body?.paths && typeof body.paths === 'object') ? body.paths : null;
  if (p) {
    const surfaces = {};
    if (p.search !== undefined) {
      const sObj = typeof p.search === 'boolean' ? { enabled: p.search } : (p.search || {});
      const targetPins = Math.max(25, Math.min(EXTRACTION_TARGET_BOUNDS.search.max, Math.round(safeNum(sObj.target_pins ?? sObj.limit, 500) || 500)));
      surfaces.pin_serp_capsules = {
        enabled: sObj.enabled !== false,
        target_pins: targetPins,
        max_pages: Math.max(1, Math.min(50, Math.ceil(targetPins / 25)))
      };
    }
    if (p.boards !== undefined) {
      const bObj = typeof p.boards === 'boolean' ? { enabled: p.boards } : (p.boards || {});
      const enabled = bObj.enabled !== false;
      const maxBoards = Math.max(1, Math.min(EXTRACTION_TARGET_BOUNDS.boards_max_boards.max, Math.round(safeNum(bObj.max_boards ?? bObj.count, 10) || 10)));
      const pinsPerBoard = Math.max(25, Math.min(EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max, Math.round(safeNum(bObj.target_pins_per_board ?? bObj.pins_per_board, 100) || 100)));
      surfaces.fresh_boards = {
        enabled,
        max_boards: maxBoards,
        max_boards_to_expand: maxBoards,
        target_pins_per_board: pinsPerBoard
      };
      surfaces.board_feed = {
        enabled: false,
        page_size: 100,
        target_pins_per_board: pinsPerBoard,
        max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 100)))
      };
      surfaces.board_more_ideas = {
        enabled: Boolean(enabled),
        page_size: 25,
        target_pins_per_board: pinsPerBoard,
        max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 25)))
      };
    }
    if (p.idea_page !== undefined) {
      const iObj = typeof p.idea_page === 'boolean' ? { enabled: p.idea_page } : (p.idea_page || {});
      const targetPins = Math.max(EXTRACTION_TARGET_BOUNDS.idea_page.min, Math.min(EXTRACTION_TARGET_BOUNDS.idea_page.max, Math.round(safeNum(iObj.target_pins ?? iObj.limit, 250) || 250)));
      surfaces.ideas_feeds = {
        enabled: iObj.enabled !== false,
        target_pins: targetPins,
        max_pages: Math.max(1, Math.min(50, Math.ceil(targetPins / 25) + 2))
      };
    }
    if (p.home_feed !== undefined) {
      const hObj = typeof p.home_feed === 'boolean' ? { enabled: p.home_feed } : (p.home_feed || {});
      const targetPins = Math.max(25, Math.min(EXTRACTION_TARGET_BOUNDS.home_feed.max, Math.round(safeNum(hObj.target_pins ?? hObj.limit, 250) || 250)));
      surfaces.home_feed = {
        enabled: hObj.enabled === true,
        target_pins: targetPins,
        max_pages: Math.max(1, Math.min(50, Math.ceil(targetPins / 50)))
      };
    }

    const relRaw = p.related !== undefined
      ? p.related
      : (p.related_pins !== undefined ? p.related_pins : p.related_pin_snowball);
    if (relRaw !== undefined) {
      const rObj = typeof relRaw === 'boolean' ? { enabled: relRaw } : (relRaw || {});
      const relatedEnabled = isSnowball ? true : (rObj.enabled === true);
      const targetPins = Math.max(25, Math.min(EXTRACTION_TARGET_BOUNDS.related_pins.max, Math.round(safeNum(rObj.target_pins ?? rObj.limit, 200) || 200)));
      surfaces.related_pin_snowball = {
        enabled: relatedEnabled,
        target_pins: targetPins,
        max_pages: Math.max(1, Math.min(80, Math.ceil(targetPins / 25)))
      };
      patch.discovery = deepMergePlain(patch.discovery || {}, {
        snowball: relatedEnabled
          ? { enabled: true, max_hops: Math.max(1, Math.min(3, safeNum(rObj.max_hops, 1) || 1)) }
          : { enabled: false, max_hops: 0 }
      });
    }

    if (p.growing_trends === undefined) {
      surfaces.growing_trends = { enabled: false };
    } else {
      surfaces.growing_trends = { enabled: Boolean(typeof p.growing_trends === 'boolean' ? p.growing_trends : p.growing_trends?.enabled) };
    }
    if (p.zero_query_popular === undefined) {
      surfaces.zero_query_popular = { enabled: false };
    } else {
      surfaces.zero_query_popular = { enabled: Boolean(typeof p.zero_query_popular === 'boolean' ? p.zero_query_popular : p.zero_query_popular?.enabled) };
    }

    if (Object.keys(surfaces).length > 0) {
      patch.discovery = deepMergePlain(patch.discovery || {}, { surfaces });
    }
  }

  if (isSnowball) {
    const hasSnowballLimits = body?.target_pins !== undefined || body?.max_hops !== undefined;
    const targetPins = hasSnowballLimits
      ? Math.max(25, Math.min(2000, Math.round(safeNum(body?.target_pins, 200) || 200)))
      : null;
    patch.discovery = deepMergePlain(patch.discovery || {}, {
      surfaces: {
        related_pin_snowball: {
          enabled: true,
          ...(targetPins !== null ? { target_pins: targetPins, max_pages: Math.max(1, Math.min(80, Math.ceil(targetPins / 25))) } : {})
        }
      },
      snowball: {
        enabled: true,
        ...(body?.max_hops !== undefined ? { max_hops: Math.max(1, Math.min(3, safeNum(body.max_hops, 1) || 1)) } : {})
      }
    });
  }

  const hasPatch = Object.keys(patch).length > 0;
  if (!hasPatch) return explicit;
  return explicit ? deepMergePlain(patch, explicit) : patch;
}

export function computeEstimatedPinBudget(body = {}, keywordsCount = 1, workspaceSettings = null) {
  const kwCount = Math.max(1, safeNum(keywordsCount, 1) || 1);
  const p = (body?.paths && typeof body.paths === 'object')
    ? body.paths
    : (workspaceSettings?.extraction_targets && typeof workspaceSettings.extraction_targets === 'object' ? workspaceSettings.extraction_targets : null);
  if (!p) return kwCount * 1750;
  const toObj = (v) => (typeof v === 'boolean' ? { enabled: v } : (v || {}));
  const clampN = (v, fb, lo, hi) => Math.max(lo, Math.min(hi, safeNum(v, fb) || fb));
  let perKeyword = 0;
  if (p.search !== undefined) {
    const s = toObj(p.search);
    if (s.enabled !== false) perKeyword += clampN(s.target_pins ?? s.limit, 500, 25, EXTRACTION_TARGET_BOUNDS.search.max);
  }
  if (p.boards !== undefined) {
    const b = toObj(p.boards);
    if (b.enabled !== false) perKeyword += clampN(b.max_boards ?? b.count, 10, 1, EXTRACTION_TARGET_BOUNDS.boards_max_boards.max) * clampN(b.target_pins_per_board ?? b.pins_per_board, 100, 25, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max);
  }
  if (p.idea_page !== undefined) {
    const i = toObj(p.idea_page);
    if (i.enabled !== false) perKeyword += clampN(i.target_pins ?? i.limit, 250, 25, EXTRACTION_TARGET_BOUNDS.idea_page.max);
  }
  const relRaw = p.related !== undefined
    ? p.related
    : (p.related_pins !== undefined ? p.related_pins : p.related_pin_snowball);
  if (relRaw !== undefined) {
    const r = toObj(relRaw);
    if (r.enabled === true) perKeyword += clampN(r.target_pins ?? r.limit, 200, 25, EXTRACTION_TARGET_BOUNDS.related_pins.max);
  }
  let homeFeedPins = 0;
  if (p.home_feed !== undefined) {
    const h = toObj(p.home_feed);
    if (h.enabled === true) homeFeedPins = clampN(h.target_pins ?? h.limit, 250, 25, EXTRACTION_TARGET_BOUNDS.home_feed.max);
  }
  return (perKeyword * kwCount) + homeFeedPins;
}

export function resolveExecutionMode({ requestedMode = 'fleet', env = null } = {}) {
  if (requestedMode !== null && requestedMode !== undefined && typeof requestedMode !== 'string') {
    return { mode: 'fleet', hasGitHubToken: false, error: 'BAD_REQUEST', status: 400, message: 'execution_mode must be a string.' };
  }
  const raw = String(requestedMode || 'fleet').trim().toLowerCase();
  const ghAuth = resolveGitHubAuth(env, { allowPat: true });
  const hasGitHubToken = Boolean(ghAuth?.token);

  if (raw === 'direct') {
    return { mode: 'direct', hasGitHubToken };
  }
  if (!hasGitHubToken) {
    return {
      mode: 'fleet',
      hasGitHubToken: false,
      error: 'GITHUB_TOKEN_MISSING',
      status: 503,
      message: 'Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.'
    };
  }
  return { mode: 'fleet', hasGitHubToken: true, ...(raw === 'auto' ? { autoRouted: true } : {}) };
}

import {
  assertOptionalSettingsPlainObject,
  extractStrictNewbornAliasId,
  hasNonEmptyIdParam,
  parseDeleteNewbornRunsTarget
} from './newborn-target-helpers.mjs';

export {
  assertOptionalSettingsPlainObject,
  parseDeleteNewbornRunsTarget
};

export async function assertNewbornFolderEnabled(sql, folderId, workspaceId) {
  if (!hasNonEmptyIdParam(folderId)) return null;
  const fid = parseStrictPositiveInt(folderId);
  if (fid === null) throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
  const folderRow = await assertFolderInWorkspace(sql, fid, workspaceId);
  if (isNewbornFolderPaused(folderRow)) {
    const isToggleDisabled = folderRow?.newborn_crawl_enabled === false;
    throw createHttpError(
      409,
      isToggleDisabled
        ? `Newborn discovery crawling is disabled for campaign folder ${folderRow.id}.`
        : `Campaign folder ${folderRow.id} is paused or fleet crawling is blocked.`,
      { code: isToggleDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED' }
    );
  }
  return folderRow;
}

export async function resolveOptionalFolderInWorkspace(sql, rawFolderId, workspaceId, { requireEnabled = false } = {}) {
  if (!hasNonEmptyIdParam(rawFolderId)) return null;
  const fid = parseStrictPositiveInt(rawFolderId);
  if (fid === null) throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
  return requireEnabled
    ? await assertNewbornFolderEnabled(sql, fid, workspaceId)
    : await assertFolderInWorkspace(sql, fid, workspaceId);
}

export async function resolveNewbornFolderInput(sql, body, searchParams, workspaceId, {
  requireEnabled = false,
  keys = ['folder_id', 'folderId'],
  additionalSources = [],
  fallbackFolderId = null
} = {}) {
  const explicitId = extractStrictNewbornAliasId(body, searchParams, keys, 'folder_id', { additionalSources });
  const targetId = explicitId !== null ? explicitId : fallbackFolderId;
  return await resolveOptionalFolderInWorkspace(sql, targetId, workspaceId, { requireEnabled });
}

export async function resolveNewbornRunInput(sql, body, searchParams, workspaceId) {
  const rid = extractStrictNewbornAliasId(body, searchParams, ['run_id', 'runId'], 'run_id');
  if (rid === null) return null;
  return await assertRunInWorkspace(sql, rid, workspaceId);
}

export async function resolveNewbornClusterInput(sql, body, searchParams, workspaceId, { required = false } = {}) {
  const cid = extractStrictNewbornAliasId(body, searchParams, ['cluster_id', 'clusterId', 'id'], 'cluster_id', { required });
  if (cid === null) return null;
  const row = await getNewbornKeywordClusterById(sql, cid, { workspaceId });
  if (!row) throw createHttpError(404, `Keyword cluster #${cid} not found in current workspace.`, { code: 'NOT_FOUND' });
  return row;
}

export function sendDirectModeCircuitBreaker(cb, reply) {
  if (reply && typeof reply.header === 'function') {
    reply.header('Retry-After', String(cb.remaining_seconds));
    reply.header('X-Circuit-Breaker', 'OPEN');
  }
  return jsonResponse({
    success: false,
    error: 'PINTEREST_RATE_LIMITED',
    message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`,
    retry_after: cb.remaining_seconds,
    reason: cb.reason,
    ...(cb.host ? { host: cb.host } : {})
  }, 429, -1);
}

export async function handleNewbornRouteError(err, _env) {
  if (err?.status >= 400 && err?.status < 500) {
    const fallbackCode = err.status === 404 ? 'NOT_FOUND' : (err.status === 400 ? 'BAD_REQUEST' : 'REQUEST_ERROR');
    return jsonResponse({
      success: false,
      error: err.code || fallbackCode,
      message: redactSecrets(err.message || 'Request error.')
    }, err.status, -1);
  }
  if (err?.status === 503 || err?.code === 'QUEUE_SATURATED') {
    return jsonResponse({
      success: false,
      error: err.code || 'SERVICE_UNAVAILABLE',
      message: redactSecrets(err.message || 'Newborn queue is busy. Please retry shortly.')
    }, 503, -1);
  }
  if (err instanceof CircuitBreakerOpenError || err?.name === 'CircuitBreakerOpenError') {
    return jsonResponse({
      success: false,
      error: 'PINTEREST_RATE_LIMITED',
      message: redactSecrets(err.message || 'Pinterest rate-limit circuit breaker is open.'),
      ...(err.host ? { host: err.host } : {})
    }, 429, -1);
  }
  throw err;
}

/**
 * Fail-closed folder & run ownership guard for GET/DELETE `/api/newborn/*` routes
 * whenever `?folder_id` or `?run_id` query parameters are supplied.
 */
export async function validateNewbornQueryOwnership(sql, searchParams, workspaceId) {
  const checkKeys = async (keys, label, fn, notFoundMsg) => {
    let seenId = null;
    for (const k of keys) {
      if (!searchParams?.has?.(k)) continue;
      const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
      for (const raw of vals) {
        const id = parseStrictPositiveInt(raw);
        if (id === null) return { ok: false, status: 400, error: 'BAD_REQUEST', message: `Valid positive integer ${label} is required.` };
        if (seenId !== null && seenId !== id) return { ok: false, status: 400, error: 'BAD_REQUEST', message: `Conflicting ${label} values supplied.` };
        seenId = id;
        try {
          await fn(sql, id, workspaceId);
        } catch (err) {
          const status = err?.status ?? err?.statusCode;
          if (status === 400 || status === 404) {
            return {
              ok: false,
              status,
              error: err?.code || (status === 400 ? 'BAD_REQUEST' : 'NOT_FOUND'),
              message: redactSecrets(err?.message || notFoundMsg)
            };
          }
          throw err;
        }
      }
    }
    return null;
  };
  const fErr = await checkKeys(['folder_id', 'folderId'], 'folder_id', assertFolderInWorkspace, 'Folder not found in current workspace.');
  if (fErr) return fErr;
  const rErr = await checkKeys(['run_id', 'runId'], 'run_id', assertRunInWorkspace, 'Newborn run not found in current workspace.');
  return rErr || { ok: true };
}
