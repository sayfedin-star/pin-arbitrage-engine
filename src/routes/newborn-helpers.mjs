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
import { assertFolderInWorkspace, resolveEffectiveExecutionMode } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { assertRunInWorkspace } from '../modules/newborn/queries.mjs';
import { getNewbornKeywordClusterById } from '../modules/newborn/cluster-builder.mjs';
import {
  collectAliasValues,
  hasOwn,
  isPlainObj,
  resolveEffectiveWorkspaceId,
  resolveExplicitStrictId,
  sendRateLimitedResponse
} from './route-helpers.mjs';

export {
  buildHuntOverridesFromBody,
  computeEstimatedPinBudget
} from './newborn-hunt-overrides.mjs';

export const NEWBORN_CRAWLER_PATHS = new Set([
  '/api/newborn/discover',
  '/api/newborn/candidates/fetch-accounts',
  '/api/newborn/cluster/hunt'
]);

const LIST_KEYS = ['run_ids', 'runIds', 'ids'];
const SINGLE_KEYS = ['run_id', 'runId', 'id'];
const FOLDER_KEYS = ['folder_id', 'folderId'];
const DEFAULT_NEWBORN_DEDUP_WINDOW_HOURS = 6;

const hasNonEmptyIdParam = (raw) => raw !== undefined && raw !== null && (typeof raw !== 'string' || raw.trim() !== '');

/**
 * Resolves `dedupActiveFolderWindowHours` for Newborn Fleet dispatch routes
 * (`POST /api/newborn/discover` and `POST /api/newborn/cluster/hunt`, both folder-scoped
 * and folder-less). Defaults to `6` hours; returns `null` only when `force === true`
 * or an explicit `0` is supplied (both still subject to the hard per-workspace active-run cap).
 * Invalid/non-integer values fail safe to the default `6`-hour window.
 */
export function resolveNewbornDedupWindowHours(body) {
  if (body?.force === true) return null;
  const raw = body?.dedup_active_folder_window_hours ?? body?.dedupActiveFolderWindowHours;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_NEWBORN_DEDUP_WINDOW_HOURS;
  if (raw === 0 || (typeof raw === 'string' && raw.trim() === '0')) return null;
  if (typeof raw === 'boolean') return DEFAULT_NEWBORN_DEDUP_WINDOW_HOURS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? Math.min(24, n) : DEFAULT_NEWBORN_DEDUP_WINDOW_HOURS;
}

export function resolveExecutionMode({ requestedMode = null, env = null } = {}) {
  let effectiveMode = 'fleet';
  try {
    effectiveMode = resolveEffectiveExecutionMode({ requestedMode, env: env || process.env });
  } catch (err) {
    return { mode: 'fleet', hasGitHubToken: false, error: 'BAD_REQUEST', status: 400, message: err.message };
  }
  const hasGitHubToken = Boolean(resolveGitHubAuth(env, { allowPat: true })?.token);
  if (effectiveMode === 'direct') return { mode: 'direct', hasGitHubToken };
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
