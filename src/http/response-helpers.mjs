/**
 * src/http/response-helpers.mjs
 *
 * Pure HTTP redaction, CORS, error-code normalization, and partial-dispatch error helpers
 * extracted from `security-and-response.mjs` (Layer-1 leaf; 0 cycles).
 */

import { CSRF_HEADER_NAME } from './auth-gate.mjs';

export const CORS_ALLOW_HEADERS = `Content-Type, Authorization, x-api-key, ${CSRF_HEADER_NAME}, x-workspace-id`;

// Zero-Trust Security & Credential Redaction Sanitizer
export function redactSecrets(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DATABASE_URL]')
    .replace(/(Bearer\s+)[A-Za-z0-9_.+/=-]{12,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/\bibk_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_INSTABOX_KEY]')
    .replace(/(gh[pousr]_[A-Za-z0-9_]{20,})/gi, '[REDACTED_GH_TOKEN]')
    .replace(/(github_pat_[A-Za-z0-9_]{20,})/gi, '[REDACTED_GH_PAT]')
    .replace(/(_pinterest_sess=)(?:"[^"]*"|'[^']*'|[^;\s"']+)/gi, '$1[REDACTED_COOKIE]')
    .replace(/([?&](?:password|token|secret|apiKey|api_key|shield_pin|session_hmac_secret|api_secret_key_prev)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\b((?:password|passwd|pwd|shield_pin|session_hmac_secret|api_secret_key_prev|api_secret_key|admin_key|internal_ingest_key|instabox_api_key|github_token|cookie_encryption_key_prev|cookie_encryption_key|cf_access_client_secret|x-api-key)\s*[=:]\s*)[^\s,;'"&]+/gi, '$1[REDACTED]');
}

export function getCorsHeaders(requestOrigin = null, env = {}) {
  const allowedOriginsStr = String((env && env.ALLOWED_ORIGINS) || '').trim();
  let matchedOrigin = null;

  if (allowedOriginsStr === '*') {
    matchedOrigin = '*';
  } else if (allowedOriginsStr.length > 0 && requestOrigin && typeof requestOrigin === 'string') {
    const cleanReqOrigin = requestOrigin.trim();
    const list = allowedOriginsStr
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (cleanReqOrigin && list.includes(cleanReqOrigin.toLowerCase())) {
      matchedOrigin = cleanReqOrigin;
    }
  }

  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  };

  if (matchedOrigin) {
    headers['Access-Control-Allow-Origin'] = matchedOrigin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
    headers['Access-Control-Allow-Headers'] = CORS_ALLOW_HEADERS;
    if (matchedOrigin !== '*') {
      headers['Vary'] = 'Origin';
    }
  }

  return headers;
}

export function resolveDefaultErrorCode(status) {
  return status === 400 ? 'BAD_REQUEST'
    : status === 401 ? 'UNAUTHORIZED'
    : status === 403 ? 'FORBIDDEN'
    : status === 404 ? 'NOT_FOUND'
    : status === 405 ? 'METHOD_NOT_ALLOWED'
    : status === 409 ? 'CONFLICT'
    : status === 413 ? 'PAYLOAD_TOO_LARGE'
    : status === 415 ? 'UNSUPPORTED_MEDIA_TYPE'
    : status === 429 ? 'RATE_LIMITED'
    : status === 502 ? 'BAD_GATEWAY'
    : status === 503 ? 'SERVICE_UNAVAILABLE'
    : 'INTERNAL_SERVER_ERROR';
}

const MACHINE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]*$/;

export function resolveNormalizedErrorCode(rawError, status) {
  const redacted = typeof rawError === 'string' ? redactSecrets(rawError).trim() : '';
  if (redacted && MACHINE_ERROR_CODE_RE.test(redacted)) {
    return redacted;
  }
  if (status === 503 && /database|\bdb\b/i.test(redacted)) {
    return 'DB_UNAVAILABLE';
  }
  return resolveDefaultErrorCode(status);
}

/**
 * Anti-swap HTTP error factory setting both `err.status` and `err.statusCode`.
 */
export function createHttpError(status, message, { code = null } = {}) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  if (code) err.code = code;
  return err;
}

/**
 * Extracts structured partial-dispatch fields when a multi-workflow intake commits and
 * dispatches one pipeline while a second pipeline fails (`S1-5`).
 */
export function pickPartialDispatchFields(err) {
  if (!err || err.partial_dispatch !== true) return null;
  const out = { partial_dispatch: true };
  if (Array.isArray(err.dispatched_pipelines)) out.dispatched_pipelines = err.dispatched_pipelines;
  if (typeof err.failed_pipeline === 'string' && err.failed_pipeline) out.failed_pipeline = err.failed_pipeline;
  if (typeof err.intake_batch_id === 'string' && err.intake_batch_id) out.intake_batch_id = err.intake_batch_id;
  if (Number.isInteger(Number(err.failed_newborn_run_id)) && Number(err.failed_newborn_run_id) > 0) {
    out.failed_newborn_run_id = Number(err.failed_newborn_run_id);
  }
  return out;
}
