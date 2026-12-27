/**
 * src/modules/domains/domain-transport-errors.mjs
 *
 * Layer-4 pure leaf SSOT for Domain Intelligence (WHOIS & Ads.txt) transport error
 * classification, DB-error tagging, and non-enumerable `_transport` attachment.
 */

import { SsrfBlockedError } from '../../lib/net-guard.mjs';

export function isAbortOnlyError(err, depth = 0) {
  if (!err || depth > 4) return false;
  if (err.name === 'AbortError' && String(err.code || '').toUpperCase() !== 'ETIMEDOUT') return true;
  return Boolean(err.cause && isAbortOnlyError(err.cause, depth + 1));
}

export function isIpv6EnetsUnreachableError(err, depth = 0) {
  if (!err || depth > 4) return false;
  if (String(err.code || '').toUpperCase() === 'ENETUNREACH') return true;
  if (err.cause && isIpv6EnetsUnreachableError(err.cause, depth + 1)) return true;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.every((inner) => isIpv6EnetsUnreachableError(inner, depth + 1));
  }
  return false;
}

export function attachTransport(obj, transport) {
  if (obj && transport) {
    Object.defineProperty(obj, '_transport', { value: transport, enumerable: false, configurable: true });
  }
  return obj;
}

export function tagDbError(err) {
  const wrapped = err instanceof Error
    ? err
    : Object.assign(new Error(String(err?.message || err)), { code: err?.code, sqlState: err?.sqlState });
  wrapped.isDbError = true;
  return wrapped;
}

export function isNonOutageAdsError(err) {
  if (!err) return true;
  if (err instanceof SsrfBlockedError || err?.code === 'SSRF_BLOCKED' || err?.name === 'SsrfBlockedError') return true;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (code === 'ENETUNREACH' || code === 'ENOTFOUND' || code === 'EAI_NONAME' || code === 'ENODATA') return true;
  if (err.name === 'AbortError' && code !== 'ETIMEDOUT') return true;
  return false;
}
