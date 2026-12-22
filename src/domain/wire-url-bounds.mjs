/**
 * Pure Layer-0 URL Bounding & UTF-8 Percent-Safe Truncation Helper (`src/domain/wire-url-bounds.mjs`)
 * Imports ONLY `./pg-payload-guards.mjs` (0 third-party deps).
 */

import { stripPgNulAndLoneSurrogates } from './pg-payload-guards.mjs';

export const MAX_URL_HOSTNAME_LEN = 253;
const MAX_SAFE_URL_LEN = 2048;
const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7E]/;
const PCT_HEX_RE = /^[0-9a-fA-F]{2}$/;
const PINTEREST_ORIGIN = 'https://www.pinterest.com';

function readPctByte(str, pos, end) {
  if (pos < 0 || pos + 2 >= end || str[pos] !== '%') return -1;
  const hex = str.slice(pos + 1, pos + 3);
  return PCT_HEX_RE.test(hex) ? Number.parseInt(hex, 16) : -1;
}

function truncateSafeAsciiUrl(str, maxLen) {
  if (str.length <= maxLen) return str;
  let end = maxLen;
  for (let pass = 0; pass < 2; pass++) {
    while (end > 0) {
      if (str[end - 1] === '%') end -= 1;
      else if (end >= 2 && str[end - 2] === '%') end -= 2;
      else break;
    }
    const lastB = readPctByte(str, end - 3, end);
    if (lastB < 0x80) break;
    let cont = 0;
    let cur = end;
    while (cont < 3) {
      const b = readPctByte(str, cur - 3, cur);
      if (b < 0x80 || b > 0xBF) break;
      cont += 1;
      cur -= 3;
    }
    const leadPos = cur - 3;
    const leadB = readPctByte(str, leadPos, cur);
    const need = leadB >= 0xC2 && leadB <= 0xDF ? 1 : (leadB >= 0xE0 && leadB <= 0xEF ? 2 : (leadB >= 0xF0 && leadB <= 0xF4 ? 3 : -1));
    if (need > 0 && cont === need) break;
    end = need > 0 ? leadPos : (cont > 0 ? cur : (leadB >= 0x80 ? leadPos : end));
  }
  return str.slice(0, end);
}

export function finalizeParsedHttpUrl(parsed, source, { allowHttp = true, canonicalHref = true } = {}) {
  const okProto = parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
  if (!okProto || !parsed.hostname || parsed.hostname.length > MAX_URL_HOSTNAME_LEN || parsed.hostname.includes('&')) return '';
  if (!canonicalHref && source.length <= MAX_SAFE_URL_LEN && !NON_PRINTABLE_ASCII_RE.test(source)) return source;
  let href = parsed.href;
  if (parsed.pathname === '/' && !parsed.search && !parsed.hash && !source.endsWith('/')) href = href.slice(0, -1);
  if (href.length > MAX_SAFE_URL_LEN) {
    if ((parsed.origin.length + parsed.username.length + parsed.password.length + 4) > MAX_SAFE_URL_LEN) return '';
    href = truncateSafeAsciiUrl(href, MAX_SAFE_URL_LEN);
  }
  return href;
}

export function sanitizeRelativeHttpPath(cleaned, { allowRelative = false, pinterestBase = false } = {}) {
  if (/[\\&:]/.test(cleaned.split('?')[0])) return '';
  const cleanRel = stripPgNulAndLoneSurrogates(cleaned);
  if (!cleanRel.startsWith('/') || cleanRel.startsWith('//')) return '';
  try {
    const parsed = new URL(cleanRel, PINTEREST_ORIGIN);
    if (parsed.origin !== PINTEREST_ORIGIN) return '';
    if (pinterestBase) {
      return finalizeParsedHttpUrl(parsed, `${PINTEREST_ORIGIN}${cleanRel}`, { allowHttp: false, canonicalHref: true });
    }
    if (!allowRelative) return '';
    return truncateSafeAsciiUrl(`${parsed.pathname}${parsed.search}${parsed.hash}`, MAX_SAFE_URL_LEN);
  } catch (_) {
    return '';
  }
}
