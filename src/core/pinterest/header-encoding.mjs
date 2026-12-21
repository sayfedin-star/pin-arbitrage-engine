/**
 * src/core/pinterest/header-encoding.mjs
 *
 * Layer-2 Pure Transport `ByteString` & Relative URL Path Encoding SSOT (`0` external imports):
 * Guarantees RFC 3986 ASCII path/query percent-encoding without double-encoding valid `%XX`
 * escapes, strips CR/LF/CTL header-injection bytes, and enforces WebIDL `ByteString` (all code
 * units `<= 255`) across every outgoing Pinterest HTTP header.
 */

const PATH_CTL_RE = /[\r\n\u0000-\u001f\u007f]/g;
const HEADER_CTL_RE = /[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const PERCENT_ESCAPE_RE = /%[0-9a-fA-F]{2}/g;
const NON_BYTESTRING_RUN_RE = /[^\u0000-\u00ff]+/gu;
const URL_LIKE_HEADER_NAMES = new Set(['referer', 'x-pinterest-source-url']);
const FORBIDDEN_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// RFC 3986 pchar = unreserved / sub-delims / ":" / "@"
const SAFE_PATH_SEGMENT_CHAR_RE = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]$/;
// RFC 3986 query/fragment = pchar / "/" / "?"
const SAFE_QUERY_CHAR_RE = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/?]$/;

function percentEncodeUtf8(str) {
  const buf = Buffer.from(str, 'utf8');
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    out += `%${buf[i].toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function encodeLiteralRun(text, safeCharRe) {
  if (!text) return '';
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7e && safeCharRe.test(ch)) {
      out += ch;
    } else {
      out += percentEncodeUtf8(ch);
    }
  }
  return out;
}

function encodePreservingPercentEscapes(str, safeCharRe) {
  if (!str) return '';
  PERCENT_ESCAPE_RE.lastIndex = 0;
  let out = '';
  let lastIndex = 0;
  let match;
  while ((match = PERCENT_ESCAPE_RE.exec(str)) !== null) {
    if (match.index > lastIndex) {
      out += encodeLiteralRun(str.slice(lastIndex, match.index), safeCharRe);
    }
    out += match[0];
    lastIndex = match.index + 3;
  }
  if (lastIndex < str.length) {
    out += encodeLiteralRun(str.slice(lastIndex), safeCharRe);
  }
  return out;
}

function encodeRelativePathAndQuery(rawTail) {
  if (!rawTail) return '';
  let pathPart = rawTail;
  let queryPart = '';
  let hashPart = '';

  const hashIdx = pathPart.indexOf('#');
  if (hashIdx !== -1) {
    hashPart = pathPart.slice(hashIdx + 1);
    pathPart = pathPart.slice(0, hashIdx);
  }
  const queryIdx = pathPart.indexOf('?');
  if (queryIdx !== -1) {
    queryPart = pathPart.slice(queryIdx + 1);
    pathPart = pathPart.slice(0, queryIdx);
  }

  const encodedPath = pathPart
    .split('/')
    .map((segment) => encodePreservingPercentEscapes(segment, SAFE_PATH_SEGMENT_CHAR_RE))
    .join('/');
  const encodedQuery = queryIdx !== -1
    ? `?${encodePreservingPercentEscapes(queryPart, SAFE_QUERY_CHAR_RE)}`
    : '';
  const encodedHash = hashIdx !== -1
    ? `#${encodePreservingPercentEscapes(hashPart, SAFE_QUERY_CHAR_RE)}`
    : '';

  return `${encodedPath}${encodedQuery}${encodedHash}`;
}

/**
 * Encodes a full `http(s)://...` URL or relative path (`/ideas/...`, `ideas/...`) into a safe
 * ASCII URL/path string: strips CR/LF/CTL bytes, preserves leading/trailing `/`, query delimiters,
 * and valid `%XX` escapes without double-encoding, and UTF-8 percent-encodes any non-ASCII
 * (`> 0x7E`) or unsafe characters per segment and query string.
 */
export function encodeHeaderPath(rawPath) {
  if (rawPath === null || rawPath === undefined) return '';
  const cleaned = String(rawPath).replace(PATH_CTL_RE, '').trim();
  if (!cleaned) return '';

  const fullUrlMatch = /^(https?:\/\/[^/?#]+)(.*)$/i.exec(cleaned);
  if (fullUrlMatch) {
    let authority = fullUrlMatch[1];
    const tail = fullUrlMatch[2] || '';
    try {
      const parsedOrigin = new URL(authority);
      authority = `${parsedOrigin.protocol}//${parsedOrigin.host}`;
    } catch (_) {
      authority = authority.replace(NON_BYTESTRING_RUN_RE, (seg) => percentEncodeUtf8(seg));
    }
    return `${authority}${encodeRelativePathAndQuery(tail)}`;
  }

  return encodeRelativePathAndQuery(cleaned);
}

/**
 * Sanitizes any HTTP header value into a guaranteed WebIDL `ByteString` (all code units `<= 255`,
 * zero CR/LF/CTL injection). URL-like headers (`Referer`, `X-Pinterest-Source-Url`, or untagged
 * `http(s)://` URLs) are encoded via `encodeHeaderPath`.
 */
export function sanitizeHeaderByteString(value, headerName = '') {
  if (value === null || value === undefined) return '';
  const raw = String(value);
  const lowerName = String(headerName || '').trim().toLowerCase();
  if (URL_LIKE_HEADER_NAMES.has(lowerName)) {
    return encodeHeaderPath(raw);
  }
  const stripped = raw.replace(HEADER_CTL_RE, '');
  if (!lowerName && /^https?:\/\//i.test(stripped.trim())) {
    return encodeHeaderPath(stripped);
  }
  return stripped.replace(NON_BYTESTRING_RUN_RE, (seg) => percentEncodeUtf8(seg));
}

/**
 * Runs `sanitizeHeaderByteString` across all entries in a plain headers object, guaranteeing every
 * outgoing header value is safe for WHATWG `new Headers(...)` / Node `undici` `fetch`.
 */
export function sanitizeOutgoingHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (FORBIDDEN_HEADER_KEYS.has(k) || v === undefined || v === null) continue;
    out[k] = sanitizeHeaderByteString(v, k);
  }
  return out;
}
