/**
 * src/routes/route-contract.mjs
 *
 * Centralized Layer-5 Route Error Classification & Response Contract Kernel (`<= 418 NL`).
 * - 429 (`PINTEREST_RATE_LIMITED`) for circuit-breaker / Pinterest rate-limit errors
 *   via `checkPinterestCircuitBreaker(env, host)` + `sendPinterestCircuitBreakerResponse`
 *   (seamlessly supporting `'www'`, `'www_auth'`, `'pidgets'`, `'trends'`, `'api'`).
 * - Redacted 500 (`INTERNAL_SERVER_ERROR`, zero raw SQL/column/table/secret leakage)
 *   for `isFatalPgSqlError(err)` — NEVER degrades fatal SQL errors to 503.
 * - 503 (`DB_UNAVAILABLE` / `SERVICE_UNAVAILABLE`, `Retry-After: 3`) for transient
 *   PG connection / statement-timeout / `QUEUE_SATURATED` / explicit 503 errors.
 * - Scoped 4xx / 502 responses with `redactSecrets` and `pickPartialDispatchFields`.
 */

import {
  isFatalPgSqlError,
  isStatementTimeoutError,
  isTransientPgConnectionError
} from '../db/retry.mjs';
import { CircuitBreakerOpenError } from '../lib/circuit-breaker.mjs';
import {
  checkPinterestCircuitBreaker,
  handleScopedHttpError,
  jsonResponse,
  pickPartialDispatchFields,
  redactSecrets,
  sendPinterestCircuitBreakerResponse
} from '../http/security-and-response.mjs';

const STATUS_DEFAULT_CODES = Object.freeze({
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'RATE_LIMITED',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE'
});

const FATAL_PG_SAFE_MESSAGE = 'An internal database error occurred.';

function extractNumericHttpStatus(err) {
  for (const candidate of [err?.status, err?.statusCode]) {
    const n = Number(candidate);
    if (Number.isInteger(n) && n >= 400 && n < 600) return n;
  }
  return null;
}

function isPinterestCircuitBreakerError(err, rawStatus) {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof CircuitBreakerOpenError) return true;
  if (err.name === 'CircuitBreakerOpenError' || err.name === 'CircuitOpenError') return true;
  if (err.code === 'CIRCUIT_BREAKER_OPEN' || err.code === 'PINTEREST_RATE_LIMITED') return true;
  return rawStatus === 429 && (err.code === 'PINTEREST_RATE_LIMITED' || err.code === 'CIRCUIT_BREAKER_OPEN');
}

function pickConflictExtraFields(err) {
  const partial = pickPartialDispatchFields(err);
  const existingFolder = (err?.existing_folder && typeof err.existing_folder === 'object' && !Array.isArray(err.existing_folder))
    ? {
        id: Number(err.existing_folder.id),
        name: String(err.existing_folder.name || '')
      }
    : null;
  const existingId = Number.isInteger(Number(err?.existing_folder_id)) && Number(err.existing_folder_id) > 0
    ? Number(err.existing_folder_id)
    : (existingFolder && Number.isInteger(existingFolder.id) && existingFolder.id > 0 ? existingFolder.id : null);
  const guestDead = Array.isArray(err?.guest_dead_surfaces) && err.guest_dead_surfaces.length > 0
    ? err.guest_dead_surfaces
    : null;
  const rollbackIncomplete = err?.rollback_incomplete === true ? true : null;
  if (!partial && !existingFolder && !existingId && !guestDead && !rollbackIncomplete) return null;
  return {
    ...(partial || {}),
    ...(existingFolder && Number.isInteger(existingFolder.id) && existingFolder.id > 0 ? { existing_folder: existingFolder } : {}),
    ...(existingId ? { existing_folder_id: existingId } : {}),
    ...(guestDead ? { guest_dead_surfaces: guestDead } : {}),
    ...(rollbackIncomplete ? { rollback_incomplete: true } : {})
  };
}

/**
 * Pure deterministic Layer-5 error classifier.
 */
export function classifyRouteError(err, {
  allowedStatuses = [400, 404, 409, 422, 502, 503],
  fallbackStatus = 500,
  fallbackCode = 'INTERNAL_SERVER_ERROR',
  fatalPgErrorCode = 'INTERNAL_SERVER_ERROR',
  degradedMessage = null,
  default409Code = 'CONFLICT'
} = {}) {
  const rawStatus = extractNumericHttpStatus(err);

  // 1. Pinterest Circuit Breaker / Rate Limit -> 429 PINTEREST_RATE_LIMITED
  if (isPinterestCircuitBreakerError(err, rawStatus)) {
    const host = String(err?.host || 'www').trim() || 'www';
    const retryAfter = Math.max(1, Number(err?.retryAfterSeconds ?? err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after ?? err?.remaining_seconds) || 60);
    const reason = redactSecrets(err?.reason || err?.message || 'HTTP 429/403 Rate Limit');
    return {
      kind: 'circuit_breaker',
      status: 429,
      error: 'PINTEREST_RATE_LIMITED',
      code: null,
      host,
      retryAfter,
      reason,
      message: redactSecrets(err?.message || `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${retryAfter}s.`),
      headers: { 'Retry-After': String(retryAfter), 'X-Circuit-Breaker': 'OPEN' },
      extra: null
    };
  }

  // 2. Fatal PG SQL programming / schema / constraint error -> Redacted 500 (NEVER 503)
  if (isFatalPgSqlError(err)) {
    return {
      kind: 'fatal_pg',
      status: 500,
      error: fatalPgErrorCode || 'INTERNAL_SERVER_ERROR',
      code: null,
      host: null,
      retryAfter: null,
      reason: null,
      message: FATAL_PG_SAFE_MESSAGE,
      headers: null,
      extra: null
    };
  }

  // 3. Transient PG connection / statement timeout / queue saturation / explicit 503 -> 503 + Retry-After: 3
  if (isTransientPgConnectionError(err) || isStatementTimeoutError(err)) {
    return {
      kind: 'transient_db',
      status: 503,
      error: 'DB_UNAVAILABLE',
      code: null,
      host: null,
      retryAfter: 3,
      reason: null,
      message: degradedMessage ? redactSecrets(degradedMessage) : 'Database temporarily unavailable. Retry in 3 seconds.',
      headers: { 'Retry-After': '3' },
      extra: { degraded: true }
    };
  }

  if (err?.code === 'QUEUE_SATURATED' || rawStatus === 503) {
    const partial = pickPartialDispatchFields(err);
    const code = err?.code || 'SERVICE_UNAVAILABLE';
    return {
      kind: 'service_unavailable',
      status: 503,
      error: code,
      code: err?.code || null,
      host: null,
      retryAfter: 3,
      reason: null,
      message: redactSecrets(err?.message || degradedMessage || 'Service temporarily unavailable. Retry in 3 seconds.'),
      headers: { 'Retry-After': '3' },
      extra: partial || null
    };
  }

  // 4. Scoped 4xx / 502 errors with redacted messages and partial_dispatch preservation
  if (rawStatus !== null && rawStatus !== 500) {
    const allowed = allowedStatuses === null || allowedStatuses.includes(rawStatus);
    if (allowed || (rawStatus >= 400 && rawStatus < 500) || rawStatus === 502) {
      const defaultCode = rawStatus === 409
        ? default409Code
        : (STATUS_DEFAULT_CODES[rawStatus] || fallbackCode || 'INTERNAL_SERVER_ERROR');
      const extra = pickConflictExtraFields(err);
      return {
        kind: rawStatus === 502 ? 'bad_gateway' : 'client_error',
        status: rawStatus,
        error: err?.code || defaultCode,
        code: err?.code || null,
        host: null,
        retryAfter: null,
        reason: null,
        message: redactSecrets(err?.message || defaultCode),
        headers: null,
        extra
      };
    }
  }

  // 5. Fallback 500 (redacted; never leak raw SQL/PG error strings)
  const safeStatus = Number.isInteger(fallbackStatus) && fallbackStatus >= 400 && fallbackStatus < 600
    ? fallbackStatus
    : 500;
  const isOtherPgErr = Boolean(err?.routine || err?.sqlState || /^[0-9A-Z]{5}$/i.test(String(err?.code || '').trim()));
  return {
    kind: 'internal_error',
    status: safeStatus,
    error: fallbackCode || 'INTERNAL_SERVER_ERROR',
    code: null,
    host: null,
    retryAfter: null,
    reason: null,
    message: isOtherPgErr ? FATAL_PG_SAFE_MESSAGE : redactSecrets(err?.message || 'An unexpected internal error occurred.'),
    headers: null,
    extra: null
  };
}

/**
 * Unified async Layer-5 Fastify route error responder backed by `classifyRouteError`.
 */
export async function handleRouteContractError(err, {
  env = null,
  reply = null,
  allowedStatuses = [400, 404, 409, 422, 502, 503],
  fallbackStatus = 500,
  fallbackCode = 'INTERNAL_SERVER_ERROR',
  fatalPgErrorCode = 'INTERNAL_SERVER_ERROR',
  degradedMessage = null,
  default409Code = 'CONFLICT',
  cacheSeconds = 0
} = {}) {
  const cls = classifyRouteError(err, {
    allowedStatuses,
    fallbackStatus,
    fallbackCode,
    fatalPgErrorCode,
    degradedMessage,
    default409Code
  });

  if (cls.kind === 'circuit_breaker') {
    const activeCb = await checkPinterestCircuitBreaker(env, cls.host).catch(() => null);
    const cbPayload = (activeCb?.active && (!cls.host || activeCb.host === cls.host))
      ? activeCb
      : {
          active: true,
          host: cls.host,
          remaining_seconds: activeCb?.active ? activeCb.remaining_seconds : cls.retryAfter,
          reason: activeCb?.active ? (activeCb.reason || cls.reason) : cls.reason
        };
    return sendPinterestCircuitBreakerResponse(cbPayload, reply);
  }

  if (
    (cls.kind === 'client_error' || cls.kind === 'bad_gateway')
    && cacheSeconds === 0 && !reply && !cls.code && !cls.headers && !cls.extra
    && (cls.status !== 409 || default409Code === 'CONFLICT')
  ) {
    return handleScopedHttpError(err, [cls.status]);
  }

  return jsonResponse({
    success: false,
    error: cls.error,
    ...(cls.code ? { code: cls.code } : {}),
    message: cls.message,
    ...(cls.extra || {})
  }, cls.status, cacheSeconds, cls.headers, reply);
}
