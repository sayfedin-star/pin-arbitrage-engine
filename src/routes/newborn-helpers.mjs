/**
 * src/routes/newborn-helpers.mjs
 *
 * Layer-5a shared helpers and strict presence-aware target alias validators for
 * `/api/newborn/*` native Fastify route plugins.
 */

import { CircuitBreakerOpenError } from '../core/pinterest/client.mjs';
import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { resolveGitHubAuth } from '../http/github-workflow.mjs';
import { createHttpError, jsonResponse, invalidateWorkspaceEdgeCache, redactSecrets } from '../http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { isNewbornFolderPaused } from '../lib/sql-guards.mjs';
import {
  assertFolderInWorkspace,
  EXTRACTION_TARGET_BOUNDS,
  VALID_RELATED_PIN_ENGINE_MODES
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { assertRunInWorkspace } from '../modules/newborn/queries.mjs';
import { getNewbornKeywordClusterById } from '../modules/newborn/cluster-builder.mjs';
import {
  collectAliasValues,
  hasOwn,
  isPlainObj,
  resolveEffectiveWorkspaceId,
  resolveExplicitStrictId,
  safeNum,
  sendRateLimitedResponse
} from './route-helpers.mjs';

export const NEWBORN_CRAWLER_PATHS = new Set([
  '/api/newborn/discover',
  '/api/newborn/candidates/fetch-accounts',
  '/api/newborn/cluster/hunt'
]);

const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LIST_KEYS = ['run_ids', 'runIds', 'ids'];
const SINGLE_KEYS = ['run_id', 'runId', 'id'];
const FOLDER_KEYS = ['folder_id', 'folderId'];

const hasNonEmptyIdParam = (raw) => raw !== undefined && raw !== null && (typeof raw !== 'string' || raw.trim() !== '');
const toSurfaceObj = (v) => (typeof v === 'boolean' ? { enabled: v } : (v || {}));
const clampRound = (v, fb, lo, hi) => Math.max(lo, Math.min(hi, Math.round(safeNum(v, fb) || fb)));
const clampVal = (v, fb, lo, hi) => Math.max(lo, Math.min(hi, safeNum(v, fb) || fb));
const pickRelatedSurface = (p) => (p.related !== undefined ? p.related : (p.related_pins !== undefined ? p.related_pins : p.related_pin_snowball));

function deepMergePlain(base, extra) {
  if (!isPlainObj(extra)) return base;
  const out = {};
  if (isPlainObj(base)) {
    for (const k of Object.keys(base)) {
      if (!FORBIDDEN_MERGE_KEYS.has(k)) out[k] = base[k];
    }
  }
  for (const k of Object.keys(extra)) {
    if (FORBIDDEN_MERGE_KEYS.has(k)) continue;
    const v = extra[k];
    if (isPlainObj(v)) {
      const existing = hasOwn(out, k) && isPlainObj(out[k]) ? out[k] : {};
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
export function buildHuntOverridesFromBody(body = {}) {
  const explicit = body?.settings_overrides ?? body?.overrides ?? null;
  const patch = {};
  const f = (body?.filters && typeof body.filters === 'object') ? body.filters : {};
  const maxAge = f.max_age_days ?? body?.max_age_days;
  const minRepins = f.min_repin_count ?? f.min_repins ?? body?.min_repin_count ?? body?.min_repins;
  const minSaves = f.min_save_count ?? f.min_saves ?? body?.min_save_count ?? body?.min_saves;
  const resolveRootPin = f.resolve_root_pin ?? body?.resolve_root_pin ?? f.strict_root_age ?? body?.strict_root_age;

  if (maxAge !== undefined || minRepins !== undefined || minSaves !== undefined || resolveRootPin !== undefined) {
    patch.qualification = {};
    if (hasNonEmptyIdParam(maxAge)) patch.qualification.max_age_days = clampVal(maxAge, 30, 1, 3650);
    if (hasNonEmptyIdParam(minRepins)) patch.qualification.min_repin_count = Math.max(0, Math.min(10_000_000, safeNum(minRepins, 0)));
    if (hasNonEmptyIdParam(minSaves)) patch.qualification.min_save_count = Math.max(0, Math.min(10_000_000, safeNum(minSaves, 0)));
    if (resolveRootPin !== undefined) patch.qualification.resolve_root_pin = Boolean(resolveRootPin);
  }

  const rawGuestOnly = body?.guest_only_discovery ?? f.guest_only_discovery;
  if (rawGuestOnly !== undefined && rawGuestOnly !== null) {
    if (typeof rawGuestOnly !== 'boolean') {
      throw createHttpError(400, 'guest_only_discovery must be a boolean.', { code: 'BAD_REQUEST' });
    }
    patch.discovery = { ...(patch.discovery || {}), guest_only_discovery: rawGuestOnly };
  }

  const rawEngineMode = body?.related_engine_mode ?? body?.engine_mode ?? body?.paths?.related?.engine_mode ?? body?.paths?.related_pins?.engine_mode;
  if (hasNonEmptyIdParam(rawEngineMode)) {
    const cleanEngine = typeof rawEngineMode === 'string' ? rawEngineMode.trim().toLowerCase() : '';
    if (!VALID_RELATED_PIN_ENGINE_MODES.includes(cleanEngine)) {
      throw createHttpError(400, `Invalid related_engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`, { code: 'BAD_REQUEST' });
    }
    patch.discovery = { ...(patch.discovery || {}), related_engine_mode: cleanEngine };
  }

  const p = (body?.paths && typeof body.paths === 'object') ? body.paths : null;
  if (p) {
    const surfaces = {};
    if (p.search !== undefined) {
      const sObj = toSurfaceObj(p.search);
      const targetPins = clampRound(sObj.target_pins ?? sObj.limit, 500, EXTRACTION_TARGET_BOUNDS.search.min, EXTRACTION_TARGET_BOUNDS.search.max);
      surfaces.pin_serp_capsules = { enabled: sObj.enabled !== false, target_pins: targetPins, max_pages: Math.max(1, Math.min(50, Math.ceil(targetPins / 25))) };
    }
    if (p.boards !== undefined) {
      const bObj = toSurfaceObj(p.boards);
      const enabled = bObj.enabled !== false;
      const maxBoards = clampRound(bObj.max_boards_per_keyword, 5, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.min, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.max);
      const pinsPerBoard = clampRound(bObj.target_pins_per_board ?? bObj.pins_per_board, 100, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.min, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max);
      surfaces.fresh_boards = { enabled, max_boards_per_keyword: maxBoards, target_pins_per_board: pinsPerBoard };
      surfaces.board_feed = { enabled: false, page_size: 100, target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 100))) };
      surfaces.board_more_ideas = { enabled: Boolean(enabled), page_size: 25, target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 25))) };
    }
    if (p.idea_page !== undefined) {
      const iObj = toSurfaceObj(p.idea_page);
      const targetPins = clampRound(iObj.target_pins ?? iObj.limit, 250, EXTRACTION_TARGET_BOUNDS.idea_page.min, EXTRACTION_TARGET_BOUNDS.idea_page.max);
      surfaces.ideas_feeds = { enabled: iObj.enabled !== false, target_pins: targetPins, max_pages: Math.max(1, Math.min(50, Math.ceil(targetPins / 25) + 2)) };
    }
    if (p.home_feed !== undefined) {
      const hObj = toSurfaceObj(p.home_feed);
      const targetPins = clampRound(hObj.target_pins ?? hObj.limit, 250, EXTRACTION_TARGET_BOUNDS.home_feed.min, EXTRACTION_TARGET_BOUNDS.home_feed.max);
      surfaces.home_feed = { enabled: hObj.enabled === true, target_pins: targetPins, max_pages: Math.max(1, Math.min(50, Math.ceil(targetPins / 50))) };
    }
    const relRaw = pickRelatedSurface(p);
    if (relRaw !== undefined) {
      const rObj = toSurfaceObj(relRaw);
      const relatedEnabled = rObj.enabled === true;
      const targetPins = clampRound(rObj.target_pins ?? rObj.limit, 200, EXTRACTION_TARGET_BOUNDS.related_pins.min, EXTRACTION_TARGET_BOUNDS.related_pins.max);
      surfaces.related_pin_snowball = { enabled: relatedEnabled, target_pins: targetPins, max_pages: Math.max(1, Math.min(80, Math.ceil(targetPins / 25))) };
      patch.discovery = deepMergePlain(patch.discovery || {}, {
        snowball: relatedEnabled
          ? { enabled: true, max_hops: clampVal(rObj.max_hops, 1, 1, 3) }
          : { enabled: false, max_hops: 0 }
      });
    }
    surfaces.growing_trends = { enabled: p.growing_trends !== undefined && Boolean(toSurfaceObj(p.growing_trends).enabled) };
    surfaces.zero_query_popular = { enabled: p.zero_query_popular !== undefined && Boolean(toSurfaceObj(p.zero_query_popular).enabled) };
    if (Object.keys(surfaces).length > 0) patch.discovery = deepMergePlain(patch.discovery || {}, { surfaces });
  }

  if (Object.keys(patch).length === 0) return explicit;
  return explicit ? deepMergePlain(patch, explicit) : patch;
}

export function computeEstimatedPinBudget(body = {}, keywordsCount = 1, workspaceSettings = null) {
  const kwCount = Math.max(1, safeNum(keywordsCount, 1) || 1);
  const p = (body?.paths && typeof body.paths === 'object')
    ? body.paths
    : (workspaceSettings?.extraction_targets && typeof workspaceSettings.extraction_targets === 'object' ? workspaceSettings.extraction_targets : null);
  if (!p) return kwCount * 1250;

  let perKeyword = 0;
  if (p.search !== undefined && toSurfaceObj(p.search).enabled !== false) {
    perKeyword += clampVal(toSurfaceObj(p.search).target_pins ?? toSurfaceObj(p.search).limit, 500, EXTRACTION_TARGET_BOUNDS.search.min, EXTRACTION_TARGET_BOUNDS.search.max);
  }
  if (p.boards !== undefined && toSurfaceObj(p.boards).enabled !== false) {
    const b = toSurfaceObj(p.boards);
    perKeyword += clampVal(b.max_boards_per_keyword, 5, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.min, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.max)
      * clampVal(b.target_pins_per_board ?? b.pins_per_board, 100, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.min, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max);
  }
  if (p.idea_page !== undefined && toSurfaceObj(p.idea_page).enabled !== false) {
    perKeyword += clampVal(toSurfaceObj(p.idea_page).target_pins ?? toSurfaceObj(p.idea_page).limit, 250, EXTRACTION_TARGET_BOUNDS.idea_page.min, EXTRACTION_TARGET_BOUNDS.idea_page.max);
  }
  const relRaw = pickRelatedSurface(p);
  if (relRaw !== undefined && toSurfaceObj(relRaw).enabled === true) {
    perKeyword += clampVal(toSurfaceObj(relRaw).target_pins ?? toSurfaceObj(relRaw).limit, 200, EXTRACTION_TARGET_BOUNDS.related_pins.min, EXTRACTION_TARGET_BOUNDS.related_pins.max);
  }
  let homeFeedPins = 0;
  if (p.home_feed !== undefined && toSurfaceObj(p.home_feed).enabled === true) {
    homeFeedPins = clampVal(toSurfaceObj(p.home_feed).target_pins ?? toSurfaceObj(p.home_feed).limit, 250, EXTRACTION_TARGET_BOUNDS.home_feed.min, EXTRACTION_TARGET_BOUNDS.home_feed.max);
  }
  return (perKeyword * kwCount) + homeFeedPins;
}

export function resolveExecutionMode({ requestedMode = 'fleet', env = null } = {}) {
  if (requestedMode !== null && requestedMode !== undefined && typeof requestedMode !== 'string') {
    return { mode: 'fleet', hasGitHubToken: false, error: 'BAD_REQUEST', status: 400, message: 'execution_mode must be a string.' };
  }
  const raw = String(requestedMode || 'fleet').trim().toLowerCase();
  const hasGitHubToken = Boolean(resolveGitHubAuth(env, { allowPat: true })?.token);
  if (raw === 'direct') return { mode: 'direct', hasGitHubToken };
  if (!hasGitHubToken) {
    return {
      mode: 'fleet', hasGitHubToken: false, error: 'GITHUB_TOKEN_MISSING', status: 503,
      message: 'Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.'
    };
  }
  return { mode: 'fleet', hasGitHubToken: true };
}

export function assertOptionalSettingsPlainObject(body) {
  if (isPlainObj(body) && hasOwn(body, 'settings') && body.settings !== undefined && !isPlainObj(body.settings)) {
    throw createHttpError(400, '"settings" must be a JSON object.', { code: 'BAD_REQUEST' });
  }
}

function extractStrictNewbornAliasId(body, searchParams, keys, label, { required = false, additionalSources = [] } = {}) {
  const res = resolveExplicitStrictId(body, searchParams, keys, label, { additionalSources });
  if (!res.ok) throw createHttpError(400, res.payload.message, { code: 'BAD_REQUEST' });
  if (!res.present && required) {
    throw createHttpError(400, `Valid positive integer ${label} is required.`, { code: 'BAD_REQUEST' });
  }
  return res.id;
}

/**
 * Presence-aware parser for `DELETE /api/newborn/runs`.
 */
export function parseDeleteNewbornRunsTarget(body, searchParams) {
  if (body !== undefined && !isPlainObj(body)) {
    return { mode: 'invalid', message: 'Request body must be a JSON object.' };
  }
  const b = body || {};
  const presentBodyList = LIST_KEYS.filter((k) => hasOwn(b, k) && b[k] !== undefined);
  const presentQueryList = LIST_KEYS.filter((k) => searchParams?.has?.(k));
  const presentBodySingle = SINGLE_KEYS.filter((k) => hasOwn(b, k) && b[k] !== undefined);
  const presentQuerySingle = SINGLE_KEYS.filter((k) => searchParams?.has?.(k));
  const presentBodyFolder = FOLDER_KEYS.filter((k) => hasOwn(b, k) && b[k] !== undefined);
  const presentQueryFolder = FOLDER_KEYS.filter((k) => searchParams?.has?.(k));
  const hasExplicitRunTarget = (presentBodyList.length + presentQueryList.length + presentBodySingle.length + presentQuerySingle.length) > 0;

  let folderId = null;
  const folderVals = [
    ...presentBodyFolder.filter((k) => !(b[k] === null && presentQueryFolder.length === 0 && hasExplicitRunTarget)).map((k) => b[k]),
    ...collectAliasValues(null, searchParams, presentQueryFolder)
  ];
  for (const rawF of folderVals) {
    const pid = parseStrictPositiveInt(rawF);
    if (pid === null) return { mode: 'invalid', message: 'Valid positive integer folder_id is required.' };
    if (folderId !== null && folderId !== pid) return { mode: 'invalid', message: 'Conflicting folder_id values supplied.' };
    folderId = pid;
  }

  let singleRunId = null;
  for (const rawId of collectAliasValues(b, searchParams, SINGLE_KEYS)) {
    const rid = parseStrictPositiveInt(rawId);
    if (rid === null) return { mode: 'invalid', message: `Invalid run ID "${toSafePrimitiveString(rawId) || '<invalid>'}". Expected a positive integer.` };
    if (singleRunId !== null && singleRunId !== rid) return { mode: 'invalid', message: 'Conflicting run_id values supplied.' };
    singleRunId = rid;
  }

  if (presentBodyList.length > 0 || presentQueryList.length > 0) {
    let canonicalList = null;
    let canonicalSig = null;
    const recordGroup = (itemsParsed) => {
      const dedup = Array.from(new Set(itemsParsed));
      const sig = [...dedup].sort((a, c) => a - c).join(',');
      if (canonicalSig !== null && canonicalSig !== sig) return false;
      canonicalSig = sig;
      canonicalList = dedup;
      return true;
    };
    for (const k of presentBodyList) {
      const raw = b[k];
      const items = Array.isArray(raw)
        ? raw
        : (typeof raw === 'string' ? (raw.trim() ? raw.split(',').map((s) => s.trim()) : []) : null);
      if (items === null) return { mode: 'invalid', message: 'Provide a non-empty array of valid positive integer run IDs.' };
      if (items.length === 0 || items.some((v) => parseStrictPositiveInt(v) === null)) {
        return { mode: 'invalid', message: 'Every run ID must be a valid positive integer.' };
      }
      if (!recordGroup(items.map((v) => parseStrictPositiveInt(v)))) {
        return { mode: 'invalid', message: 'Conflicting run_ids values supplied.' };
      }
    }
    for (const k of presentQueryList) {
      const keyIds = [];
      for (const v of collectAliasValues(null, searchParams, [k])) {
        const parts = String(v).split(',').map((s) => s.trim());
        if (parts.length === 0 || parts.some((p) => parseStrictPositiveInt(p) === null)) {
          return { mode: 'invalid', message: 'Every run ID must be a valid positive integer.' };
        }
        for (const p of parts) keyIds.push(parseStrictPositiveInt(p));
      }
      if (!recordGroup(keyIds)) return { mode: 'invalid', message: 'Conflicting run_ids values supplied.' };
    }
    const dedupIds = canonicalList || [];
    if (dedupIds.length === 0) return { mode: 'invalid', message: 'Every run ID must be a valid positive integer.' };
    if (singleRunId !== null && (dedupIds.length !== 1 || dedupIds[0] !== singleRunId)) {
      return { mode: 'invalid', message: 'Conflicting run_id and run_ids values supplied.' };
    }
    return { mode: 'bulk', folderId, runIds: dedupIds };
  }

  return singleRunId !== null ? { mode: 'single', folderId, runId: singleRunId } : { mode: 'clear_empty', folderId };
}

async function assertNewbornFolderEnabled(sql, folderId, workspaceId) {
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
  return await resolveOptionalFolderInWorkspace(sql, explicitId !== null ? explicitId : fallbackFolderId, workspaceId, { requireEnabled });
}

export async function resolveNewbornRunInput(sql, body, searchParams, workspaceId) {
  const rid = extractStrictNewbornAliasId(body, searchParams, ['run_id', 'runId'], 'run_id');
  return rid === null ? null : await assertRunInWorkspace(sql, rid, workspaceId);
}

export async function resolveNewbornClusterInput(sql, body, searchParams, workspaceId, { required = false } = {}) {
  const cid = extractStrictNewbornAliasId(body, searchParams, ['cluster_id', 'clusterId', 'id'], 'cluster_id', { required });
  if (cid === null) return null;
  const row = await getNewbornKeywordClusterById(sql, cid, { workspaceId });
  if (!row) throw createHttpError(404, `Keyword cluster #${cid} not found in current workspace.`, { code: 'NOT_FOUND' });
  return row;
}

export function sendDirectModeCircuitBreaker(cb, reply) {
  return sendRateLimitedResponse(reply, cb, { cacheSeconds: -1 });
}

export async function handleNewbornRouteError(err, _env) {
  if (err?.status >= 400 && err?.status < 500) {
    const fallbackCode = err.status === 404 ? 'NOT_FOUND' : (err.status === 400 ? 'BAD_REQUEST' : 'REQUEST_ERROR');
    return jsonResponse({ success: false, error: err.code || fallbackCode, message: redactSecrets(err.message || 'Request error.') }, err.status, -1);
  }
  if (err?.status === 503 || err?.code === 'QUEUE_SATURATED') {
    return jsonResponse({ success: false, error: err.code || 'SERVICE_UNAVAILABLE', message: redactSecrets(err.message || 'Newborn queue is busy. Please retry shortly.') }, 503, -1);
  }
  if (err instanceof CircuitBreakerOpenError || err?.name === 'CircuitBreakerOpenError') {
    return jsonResponse({
      success: false, error: 'PINTEREST_RATE_LIMITED',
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
  const fRes = resolveExplicitStrictId(null, searchParams, ['folder_id', 'folderId'], 'folder_id');
  if (!fRes.ok) return { ok: false, status: 400, error: 'BAD_REQUEST', message: fRes.payload.message };
  const rRes = resolveExplicitStrictId(null, searchParams, ['run_id', 'runId'], 'run_id');
  if (!rRes.ok) return { ok: false, status: 400, error: 'BAD_REQUEST', message: rRes.payload.message };
  const runCheck = async (fn, id, notFoundMsg) => {
    try {
      await fn(sql, id, workspaceId);
      return null;
    } catch (err) {
      const status = err?.status ?? err?.statusCode;
      if (status === 400 || status === 404) {
        return { ok: false, status, error: err?.code || (status === 400 ? 'BAD_REQUEST' : 'NOT_FOUND'), message: redactSecrets(err?.message || notFoundMsg) };
      }
      throw err;
    }
  };
  const checks = [];
  if (fRes.present) checks.push(runCheck(assertFolderInWorkspace, fRes.id, 'Folder not found in current workspace.'));
  if (rRes.present) checks.push(runCheck(assertRunInWorkspace, rRes.id, 'Newborn run not found in current workspace.'));
  if (checks.length === 0) return { ok: true };
  const results = await Promise.all(checks);
  return results.find(Boolean) || { ok: true };
}

export async function bustNewbornMutationCaches(
  workspaceId,
  { folderId = null, scopes = ['folders', 'newborn'], edgePrefixes = ['newborn', 'folders'] } = {}
) {
  const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
  invalidateWorkspaceCaches(effectiveWid, { ...(folderId ? { folderId } : {}), scopes });
  await invalidateWorkspaceEdgeCache(effectiveWid, ...edgePrefixes).catch(() => {});
}
