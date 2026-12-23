/**
 * src/modules/domains/ad-network-http.mjs
 *
 * Leaf SSRF-guarded streaming ads.txt HTTP fetcher (`< 220 LOC`, 0 SCCs) with
 * WAF mitigation header detection, 403/429/503/HTML-200 interstitial immunity,
 * clean 404/410 challenge verification, and linkless-bucket bypass.
 */

import { safeExternalFetch, SsrfBlockedError } from '../../lib/net-guard.mjs';
import {
  KNOWN_AD_NETWORKS,
  isHtmlOrChallengeBody,
  isWafChallengeSnippet
} from './ad-network-parser.mjs';

const LINKLESS_DOMAIN_TOKENS = new Set([
  'uploaded by user',
  'uploaded by pinner',
  'uploaded-by-user',
  'organic'
]);

const SHIELDED_HTTP_STATUSES = new Set([403, 429, 503]);

const WAF_PRESENCE_HEADERS = [
  'cf-mitigated',
  'cf-chl-out',
  'cf-chl-bypass',
  'x-sucuri-block',
  'x-amzn-waf-action',
  'x-vercel-mitigated',
  'x-denied-reason',
  'x-dd-b',
  'x-datadome-protected',
  'x-px-blocked',
  'x-perimeterx-blocked',
  'x-firewall-block',
  'x-bot-block'
];

function getHeaderValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || '').trim();
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lower) return String(v || '').trim();
  }
  return '';
}

function hasWafMitigationHeaders(headers) {
  if (!headers) return false;
  for (const h of WAF_PRESENCE_HEADERS) {
    if (getHeaderValue(headers, h)) return true;
  }
  const dd = getHeaderValue(headers, 'x-datadome').toLowerCase();
  if (dd && /protected|blocked|challenge/.test(dd)) return true;
  const wafAct = `${getHeaderValue(headers, 'x-waf-action')} ${getHeaderValue(headers, 'x-waf-status')}`.toLowerCase();
  if (wafAct.trim() && /block|challenge|captcha|deny|mitigat/.test(wafAct)) return true;
  return false;
}

function isHtmlContentType(headers) {
  const ct = getHeaderValue(headers, 'content-type').toLowerCase();
  return ct.includes('text/html') || ct.includes('application/xhtml+xml');
}

async function cancelBodyQuietly(res) {
  try {
    if (res?.body && !res.bodyUsed && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    }
  } catch (_) {}
}

async function readBoundedTextStream(res, maxBytes = 131072) {
  const reader = res?.body?.getReader?.();
  if (!reader) {
    const text = typeof res?.text === 'function' ? await res.text() : '';
    return String(text || '').slice(0, maxBytes);
  }
  let chunks = '';
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength ?? value.length;
      chunks += decoder.decode(value, { stream: true });
    }
    chunks += decoder.decode();
    await reader.cancel().catch(() => {});
    return chunks.slice(0, maxBytes);
  } finally {
    reader.releaseLock?.();
  }
}

function buildAlternateAdsHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host || !host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':')) return null;
  if (host.startsWith('www.')) {
    const bare = host.slice(4);
    return bare.includes('.') ? bare : null;
  }
  return `www.${host}`;
}

function isExcludedSsrfOrDnsError(err, depth = 0) {
  if (!err || depth > 4) return false;
  if (err instanceof SsrfBlockedError || err?.code === 'SSRF_BLOCKED' || err?.name === 'SsrfBlockedError') return true;
  const code = String(err.code || '').toUpperCase();
  if (code === 'ENOTFOUND' || code === 'EAI_NONAME' || code === 'ENODATA' || code === 'DNS_LOOKUP_FAILED') return true;
  return Boolean(err.cause && isExcludedSsrfOrDnsError(err.cause, depth + 1));
}

function isIpv6EnetsUnreachableError(err, depth = 0) {
  if (!err || depth > 4) return false;
  if (String(err.code || '').toUpperCase() === 'ENETUNREACH') return true;
  if (err.cause && isIpv6EnetsUnreachableError(err.cause, depth + 1)) return true;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.every((inner) => isIpv6EnetsUnreachableError(inner, depth + 1));
  }
  return false;
}

function isAbortOnlyError(err, depth = 0) {
  if (!err || depth > 4) return false;
  if (err.name === 'AbortError' && String(err.code || '').toUpperCase() !== 'ETIMEDOUT') return true;
  return Boolean(err.cause && isAbortOnlyError(err.cause, depth + 1));
}

async function fetchAdsTxtAttempt(host, fetchImpl, headers) {
  const targetUrl = `https://${host}/ads.txt`;
  let receivedHttpStatus = 0;
  try {
    const res = await fetchImpl(targetUrl, {
      headers,
      timeoutMs: 6000,
      maxRedirects: 5
    });
    receivedHttpStatus = Number(res?.status) || 0;

    if (hasWafMitigationHeaders(res.headers) || SHIELDED_HTTP_STATUSES.has(res.status)) {
      await cancelBodyQuietly(res);
      return { ok: false, status: 'protected', content: '', httpStatus: res.status };
    }

    if (res.status === 404 || res.status === 410) {
      const probeSnippet = await readBoundedTextStream(res, 16384);
      if (isWafChallengeSnippet(probeSnippet)) {
        return { ok: false, status: 'protected', content: '', httpStatus: res.status };
      }
      return { ok: true, status: 'not_found', content: '', httpStatus: res.status };
    }

    if (!res.ok) {
      await cancelBodyQuietly(res);
      return { ok: false, status: 'failed', content: '', httpStatus: res.status };
    }

    if (isHtmlContentType(res.headers)) {
      await cancelBodyQuietly(res);
      return { ok: false, status: 'protected', content: '', httpStatus: res.status };
    }

    const chunks = await readBoundedTextStream(res, 131072);
    if (isHtmlOrChallengeBody(chunks)) {
      return { ok: false, status: 'protected', content: '', httpStatus: res.status };
    }

    return { ok: true, status: 'resolved', content: chunks, httpStatus: res.status };
  } catch (err) {
    if (receivedHttpStatus > 0) {
      return { ok: false, status: 'failed', content: '', httpStatus: receivedHttpStatus, error: err?.message || 'Body read error', _networkError: true };
    }
    if (err instanceof SsrfBlockedError || err?.code === 'SSRF_BLOCKED' || err?.name === 'SsrfBlockedError') {
      return { ok: false, status: 'failed', content: '', error: `Blocked unsafe target: ${err.message}`, _ssrfBlocked: true, _transportOutageCandidate: false };
    }
    const excluded = isExcludedSsrfOrDnsError(err) || isIpv6EnetsUnreachableError(err) || isAbortOnlyError(err);
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return { ok: false, status: 'failed', content: '', error: 'Timeout after 6000ms', _networkError: true, _transportOutageCandidate: !excluded };
    }
    return { ok: false, status: 'failed', content: '', error: err?.message || 'Network error', _networkError: true, _transportOutageCandidate: !excluded };
  }
}

function finalizeAdsResult(result, primary, fallback = null) {
  const { _ssrfBlocked, _networkError, _transportOutageCandidate, ...clean } = result;
  void _ssrfBlocked;
  void _networkError;
  void _transportOutageCandidate;
  const gotResponse = (Number(primary?.httpStatus) > 0) || (Number(fallback?.httpStatus) > 0);
  const zeroResponseTransportError = !gotResponse && Boolean(
    primary?._transportOutageCandidate === true || fallback?._transportOutageCandidate === true
  );
  Object.defineProperty(clean, '_transport', {
    value: { gotResponse, zeroResponseTransportError },
    enumerable: false
  });
  return clean;
}

/**
 * Fetches ads.txt from target domain using streaming reader with 128KB limit,
 * 6000ms timeout, 200-HTML/WAF interstitial immunity, single bare<->www fallback
 * on 404 or network/TLS errors, and socket-level DNS-pinned SSRF protection.
 */
export async function fetchAdsTxt(cleanDomain, { fetchImpl = safeExternalFetch } = {}) {
  if (!cleanDomain) return { ok: false, status: 'failed', content: '' };
  if (LINKLESS_DOMAIN_TOKENS.has(String(cleanDomain).trim().toLowerCase())) {
    return { ok: false, status: KNOWN_AD_NETWORKS.ORGANIC_UNLINKED, content: '', skipped: true };
  }

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Accept': 'text/plain, text/html;q=0.9, */*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache'
  };

  const primary = await fetchAdsTxtAttempt(cleanDomain, fetchImpl, headers);
  const shouldFallback = !primary._ssrfBlocked && (
    (primary.status === 'not_found' && primary.httpStatus === 404) ||
    (primary.status === 'failed' && primary._networkError === true)
  );
  if (!shouldFallback) return finalizeAdsResult(primary, primary);

  const altHost = buildAlternateAdsHost(cleanDomain);
  if (!altHost) return finalizeAdsResult(primary, primary);

  const fallback = await fetchAdsTxtAttempt(altHost, fetchImpl, headers);
  if (fallback.status === 'resolved' || fallback.status === 'protected') {
    return finalizeAdsResult(fallback, primary, fallback);
  }
  if (primary.status === 'not_found') {
    return finalizeAdsResult(primary, primary, fallback);
  }
  if (fallback.status === 'not_found') {
    return finalizeAdsResult(fallback, primary, fallback);
  }
  return finalizeAdsResult(fallback, primary, fallback);
}
