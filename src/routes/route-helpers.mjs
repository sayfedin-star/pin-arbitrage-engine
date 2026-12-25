/**
 * src/routes/route-helpers.mjs
 *
 * Shared Layer-5 route guards, workspace-context resolution, parameter parsing,
 * pagination, circuit-breaker, and error-envelope helpers across `src/routes/**`.
 */

import { isBrowserSessionRequest } from '../http/auth-gate.mjs';
import {
  isValidPinId,
  jsonResponse,
  redactSecrets,
  sendPinterestCircuitBreakerResponse
} from '../http/security-and-response.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { parseStrictPositiveInt } from '../lib/validators.mjs';
import { getSqlInstanceTag } from '../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, resolveEffectiveExecutionMode } from '../modules/workspaces/context.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';
import { acquireFleetDispatchCooldown } from './fleet-dispatch-cooldown.mjs';

export const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
export const hasOwn = (obj, key) => Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
export const primStr = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
export const safeNum = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fb);

export function resolveEffectiveWorkspaceId(workspaceId) {
  const n = Number(workspaceId);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_WORKSPACE_ID;
}

export { getSqlInstanceTag };

export function isAuthenticatedRequest(request) {
  const mode = request?.authMode;
  return mode === 'api_key' || mode === 'session' || mode === 'dev_bypass';
}

/**
 * Unified machine-only route guard backed by `isBrowserSessionRequest` from `src/http/auth-gate.mjs`.
 * Returns an HTTP 403 `FORBIDDEN` response if rejected, or `null` when clean machine API-key auth passes.
 */
export function guardMachineOnlyRoute(request, endpointPath) {
  if (request.authMode !== 'api_key' || isBrowserSessionRequest(request)) {
    return jsonResponse({
      success: false,
      error: 'FORBIDDEN',
      message: `POST ${endpointPath} requires API-key authentication and cannot be called from a browser session.`
    }, 403, -1);
  }
  return null;
}

export function isTruthyQueryVal(val) {
  const s = String(val || '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

export function isBypassCacheQuery(searchParams, { includeTimestamp = false } = {}) {
  if (!searchParams) return false;
  return (
    searchParams.get('refresh') === 'true'
    || searchParams.get('force') === 'true'
    || searchParams.get('bypass_cache') === '1'
    || (includeTimestamp && Boolean(searchParams.has?.('_t')))
  );
}

const MAX_PAGINATION_PAGE = 1_000;
const MAX_PAGINATION_OFFSET = 50_000;
const compareAscii = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

function parseBoundedPaginationInt(raw, { min, max, fallback }) {
  if (raw === null || raw === undefined) return fallback;
  const s = String(raw).trim();
  if (!s) return fallback;
  const num = Number(s);
  if (!Number.isFinite(num)) return fallback;
  const trunc = Math.trunc(num);
  if (!Number.isSafeInteger(trunc)) return trunc > 0 ? max : fallback;
  if (trunc < min) return fallback;
  return Math.min(max, trunc);
}

/**
 * Resolves an optional body `workspace_id` override.
 * - Pure machine API-key callers (`authMode === 'api_key'` and `!isBrowserSessionRequest(request)`) may override.
 * - Browser sessions (including Wake-Shield cookie sessions where `authMode === 'api_key'` and `isBrowserSessionRequest(request)`)
 *   are rejected with HTTP 403 whenever `body.workspace_id` differs from `activeWorkspaceId`.
 */
export function resolveBodyWorkspaceOverride(request, rawWorkspaceId, activeWorkspaceId, {
  errorCode = 'FORBIDDEN',
  actionLabel = 'perform this action'
} = {}) {
  const wsCheck = parseOptionalPositiveIntField(rawWorkspaceId, 'workspace_id');
  if (!wsCheck.ok) {
    return { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: wsCheck.message }, 400, -1) };
  }
  if (!wsCheck.explicit || wsCheck.value === null) {
    return { ok: true, workspaceId: activeWorkspaceId };
  }
  if (isBrowserSessionRequest(request)) {
    if (wsCheck.value !== activeWorkspaceId) {
      return {
        ok: false,
        response: jsonResponse({
          success: false,
          error: errorCode,
          message: `Browser session callers may only ${actionLabel} for their active workspace.`
        }, 403, -1)
      };
    }
    return { ok: true, workspaceId: activeWorkspaceId };
  }
  return { ok: true, workspaceId: request.authMode === 'api_key' ? wsCheck.value : activeWorkspaceId };
}

export function parsePaginationParams(searchParams, { defaultLimit = 50, maxLimit = 500, limitParamNames = null } = {}) {
  const safeMax = Number.isSafeInteger(maxLimit) && maxLimit >= 1 ? maxLimit : 500;
  const safeDefault = Number.isSafeInteger(defaultLimit) && defaultLimit >= 1 ? Math.min(safeMax, defaultLimit) : Math.min(safeMax, 50);
  let rawLimit = null;
  if (Array.isArray(limitParamNames) && limitParamNames.length > 0) {
    for (const name of limitParamNames) {
      const v = searchParams?.get?.(name);
      if (v !== null && v !== undefined && String(v).trim() !== '') { rawLimit = v; break; }
    }
  } else {
    rawLimit = searchParams?.get?.('limit');
  }
  const limit = parseBoundedPaginationInt(rawLimit, { min: 1, max: safeMax, fallback: safeDefault });
  const page = parseBoundedPaginationInt(searchParams?.get?.('page'), { min: 1, max: MAX_PAGINATION_PAGE, fallback: 1 });
  const hasOffset = Boolean(searchParams?.has?.('offset'));
  const parsedOffset = hasOffset
    ? parseBoundedPaginationInt(searchParams.get('offset'), { min: 0, max: MAX_PAGINATION_OFFSET, fallback: 0 })
    : null;
  const offset = parsedOffset !== null
    ? parsedOffset
    : Math.min(MAX_PAGINATION_OFFSET, page > 1 ? (page - 1) * limit : 0);
  return { limit, offset, page };
}

/**
 * Presence-aware collector across body/additionalSources and URLSearchParams aliases.
 */
export function collectAliasValues(body, searchParams, keys, { additionalSources = [] } = {}) {
  const sources = [body, ...(Array.isArray(additionalSources) ? additionalSources : [])].filter(isPlainObj);
  const values = [];
  for (const src of sources) {
    for (const k of keys) {
      if (hasOwn(src, k) && src[k] !== undefined) values.push(src[k]);
    }
  }
  if (searchParams) {
    for (const k of keys) {
      if (!searchParams?.has?.(k)) continue;
      const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
      for (const v of vals) values.push(v);
    }
  }
  return values;
}

/**
 * Presence-aware strict positive integer resolution across body + query aliases.
 * Any explicitly supplied key with `''`, whitespace, `null`, non-positive, malformed,
 * or conflicting values returns `{ ok: false, status: 400, payload }`.
 */
export function resolveExplicitStrictId(body, searchParams, keys, paramLabel = 'id', { additionalSources = [] } = {}) {
  const rawValues = collectAliasValues(body, searchParams, keys, { additionalSources });
  if (rawValues.length === 0) return { ok: true, present: false, id: null };
  let resolvedId = null;
  for (const raw of rawValues) {
    const pid = parseStrictPositiveInt(raw);
    if (pid === null) {
      return {
        ok: false,
        status: 400,
        payload: { success: false, error: 'BAD_REQUEST', message: `Valid positive integer ${paramLabel} is required.` }
      };
    }
    if (resolvedId !== null && resolvedId !== pid) {
      return {
        ok: false,
        status: 400,
        payload: { success: false, error: 'BAD_REQUEST', message: `Conflicting ${paramLabel} values supplied.` }
      };
    }
    resolvedId = pid;
  }
  return { ok: true, present: true, id: resolvedId };
}

export function parseOptionalPositiveIntField(raw, fieldName, { allowAll = false } = {}) {
  if (raw === undefined || raw === null) return { ok: true, value: null, explicit: false, isAll: false };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null, explicit: false, isAll: false };
    if (allowAll && trimmed.toLowerCase() === 'all') return { ok: true, value: null, explicit: true, isAll: true };
  }
  const parsed = parseStrictPositiveInt(raw);
  if (!parsed) {
    return {
      ok: false,
      message: allowAll
        ? `Valid positive integer ${fieldName} or "all" is required.`
        : `Valid positive integer ${fieldName} is required.`
    };
  }
  return { ok: true, value: parsed, explicit: true, isAll: false };
}

export function rejectForbiddenClientCookie(body, {
  message = 'Raw cookies cannot be passed in request payloads. Configure cookies in Workspace Settings.',
  allowEmpty = false
} = {}) {
  if (!isPlainObj(body) || !hasOwn(body, 'cookie')) return null;
  if (allowEmpty && (body.cookie === undefined || body.cookie === null || (typeof body.cookie === 'string' && body.cookie.trim() === ''))) {
    return null;
  }
  return jsonResponse({ success: false, error: 'CLIENT_COOKIE_FORBIDDEN', message }, 400);
}

export function hasNonPrimitivePinList(raw) {
  if (raw === undefined || raw === null) return false;
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.some((id) => typeof id !== 'string' && typeof id !== 'number');
}

export function validatePinIdParam(rawPinId, {
  cacheSeconds = 0,
  message = 'Pin ID must be a valid identifier (numeric Snowflake, 10-30 digits)'
} = {}) {
  const pinId = String(rawPinId || '').trim();
  if (!pinId || !isValidPinId(pinId)) {
    return {
      ok: false,
      response: jsonResponse({ success: false, error: 'INVALID_PIN_ID', message }, 400, cacheSeconds)
    };
  }
  return { ok: true, pinId };
}

export async function assertPinVisibleOrError(sql, pinId, workspaceId, { cacheSeconds = 0 } = {}) {
  try {
    const visibility = await assertPinVisibleWithAnchor(sql, pinId, workspaceId);
    return { ok: true, visibility };
  } catch (err) {
    if (err?.status === 404 || err?.status === 400) {
      return {
        ok: false,
        response: jsonResponse({
          success: false,
          error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
          message: redactSecrets(err.message)
        }, err.status, cacheSeconds)
      };
    }
    throw err;
  }
}

export async function resolveOptionalScopedId(raw, fieldName, assertFn, sql, workspaceId, { errorStatuses = [400, 404] } = {}) {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, id: null };
  }
  const parsed = parseStrictPositiveInt(raw);
  if (!parsed) {
    return {
      ok: false,
      response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Valid positive integer ${fieldName} is required` }, 400)
    };
  }
  try {
    await assertFn(sql, parsed, workspaceId);
  } catch (err) {
    return { ok: false, response: await handleRouteContractError(err, { allowedStatuses: errorStatuses }) };
  }
  return { ok: true, id: parsed };
}

export function parseStrictPinIdList(rawList, { max = 250, min = 1 } = {}) {
  const hasFiniteMax = Number.isFinite(max);
  const exceededMax = Array.isArray(rawList) && hasFiniteMax && rawList.length > max;
  if (!Array.isArray(rawList) || rawList.length < min || exceededMax) {
    return { ok: false, pinIds: [], ...(exceededMax ? { exceededMax: true } : {}) };
  }
  const seen = new Set();
  for (const id of rawList) {
    if (typeof id !== 'string' && typeof id !== 'number') {
      return { ok: false, pinIds: [] };
    }
    const trimmed = String(id).trim();
    if (!isValidPinId(trimmed)) {
      return { ok: false, pinIds: [] };
    }
    seen.add(trimmed);
  }
  return {
    ok: true,
    pinIds: Array.from(seen).sort(compareAscii)
  };
}

export function parseOptionalStrictBoolQuery(rawVal, paramName = 'include_related') {
  if (rawVal === null || rawVal === undefined || rawVal === '') return { ok: true, value: null };
  const s = String(rawVal).trim().toLowerCase();
  if (s === 'true' || s === '1') return { ok: true, value: true };
  if (s === 'false' || s === '0') return { ok: true, value: false };
  return {
    ok: false,
    response: jsonResponse({
      success: false,
      error: 'BAD_REQUEST',
      message: `Invalid ${paramName} value "${String(rawVal)}". Expected true or false.`
    }, 400, -1)
  };
}

export function sendDbUnavailableDegraded(message) {
  return jsonResponse({
    success: false,
    error: 'DB_UNAVAILABLE',
    degraded: true,
    message
  }, 503, 0, { 'Retry-After': '3' });
}

export function sendRateLimitedResponse(reply, cb, { message = null, extra = null, cacheSeconds = 0 } = {}) {
  const retryAfter = Math.max(1, Number(cb?.remaining_seconds ?? cb?.retry_after) || 60);
  if (reply && typeof reply.header === 'function') {
    reply.header('Retry-After', String(retryAfter));
    reply.header('X-Circuit-Breaker', 'OPEN');
  }
  return jsonResponse({
    success: false,
    error: 'PINTEREST_RATE_LIMITED',
    message: message || `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${retryAfter}s.`,
    retry_after: retryAfter,
    ...(cb?.reason ? { reason: cb.reason } : {}),
    ...(cb?.host ? { host: cb.host } : {}),
    ...(extra || {})
  }, 429, cacheSeconds);
}

/**
 * Shared interactive taxonomy sync execution for both campaign (`/api/folders/:id/taxonomy/sync`)
 * and keyword (`/api/keywords/:keywordId/taxonomy/sync`) routes. Fleet mode enforces the Option-B
 * overnight collision guard (`409 OVERNIGHT_STAGE_ACTIVE`) and per-scope dispatch cooldown
 * (`429 FLEET_DISPATCH_COOLDOWN`) BEFORE dispatch; `202` responses carry `retry_after_seconds` (`>= 5`).
 */
export async function executeTaxonomySyncRoute(app, request, reply, {
  mode,
  folderId = null,
  keywordId = null,
  dispatchOrRunTaxonomySyncFn,
  onSuccess = null,
  onError
}) {
  const { sql, workspaceId, env } = request.paeApi;
  const rawBody = await request.json().catch(() => ({}));
  const body = rawBody === null || rawBody === undefined ? {} : rawBody;
  if (!isPlainObj(body)) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Request body must be a JSON object.' }, 400, -1);
  }
  let cooldown = null;
  try {
    const effectiveMode = resolveEffectiveExecutionMode({ requestedMode: body.execution_mode ?? null, env });
    if (effectiveMode === 'fleet') {
      const overnightGuard = await applyOvernightCollisionGuard(sql, {
        workflowFile: 'taxonomy-harvester.yml', workspaceId, isScoped: Boolean(folderId || keywordId),
        force: Boolean(body.force === true || body.force === 'true')
      }, reply);
      if (overnightGuard.blocked) return overnightGuard.response;
      cooldown = acquireFleetDispatchCooldown(app, {
        env, workspaceId, workflow: 'taxonomy-harvester.yml',
        route: folderId ? 'folders_taxonomy_sync' : 'keywords_taxonomy_sync',
        scopeKey: folderId ? `folder:${folderId}` : `keyword:${keywordId}`
      });
      if (!cooldown.ok) return cooldown.send(reply);
    }
    const res = await dispatchOrRunTaxonomySyncFn(sql, {
      mode,
      workspaceId,
      ...(folderId !== null ? { folderId } : {}),
      ...(keywordId !== null ? { keywordId } : {}),
      body,
      env
    });
    if (cooldown) {
      if (res?.status !== 202) {
        cooldown.release();
      } else {
        cooldown.commit();
        const rawCooldownMs = Math.min(300_000, Number(env?.PAE_FLEET_DISPATCH_COOLDOWN_MS) || 0);
        res.payload = { ...(res.payload || {}), retry_after_seconds: Math.max(5, Math.ceil((rawCooldownMs || 5000) / 1000)) };
      }
      cooldown = null;
    }
    if (res.circuitBreaker) return sendPinterestCircuitBreakerResponse(res.circuitBreaker, reply);
    if (res.status === 200 && typeof onSuccess === 'function') {
      await onSuccess();
    }
    return jsonResponse(res.payload, res.status, -1);
  } catch (err) {
    if (cooldown?.ok) cooldown.release();
    return onError(err);
  }
}
