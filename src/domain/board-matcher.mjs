/**
 * src/domain/board-matcher.mjs
 *
 * Layer 0 — Canonical Pinterest Board URL, Section-Slug & Target-Board Token Matcher.
 * Shared SSOT between runtime routes (`POST /api/creators/dispatch-crawl`) and
 * crawler scripts (`scripts/lib/creator-fleet-helpers.mjs`, `creator-velocity-swarm.mjs`).
 * - Resolves multi-segment board-section paths (`/chef/dinner-recipes/sub/`) to
 *   `segments[1]` (`'dinner-recipes'`) as the canonical board slug.
 * - Flags schemeless non-Pinterest hosts (`evil.example.com/chef/dinner-recipes/`)
 *   as `nonPinterestHost: true`.
 */

import { RESERVED_PINTEREST_PATHS, toSafePrimitiveString } from './normalizers.mjs';
import { safeDecodeUriParam } from './keyword-slug.mjs';

const PINTEREST_HOST_RE = /^(?:[a-z0-9-]+\.)*pinterest\.(?:com|net|org|(?:co|com)\.[a-z]{2}|[a-z]{2})$/i;
const PINTEREST_SCHEMELESS_RE = /^(?:[a-z0-9-]+\.)*pinterest\.(?:com|net|org|(?:co|com)\.[a-z]{2}|[a-z]{2})(?:[/?#]|$)/i;
const SCHEMELESS_HOST_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:[a-z]{2,}|xn--[a-z0-9-]{2,})(?::\d+)?(?:[/?#]|$)/i;
const DANGEROUS_OR_NON_HTTP_SCHEME_RE = /^(?:(?:javascript|vbscript|ftp|mailto|blob|ws|wss|view-source|http|https|tel|urn|about|data|file|chrome|edge):(?!\s)|[a-z][a-z0-9+.-]*:\/\/)/i;
const ENCODED_SLASH_RE = /%(?:25)*(?:2f|5c)/i;
const RAW_DOT_SEG_RE = /^(?:\.|%(?:25)*2e){1,2}$/i;
const IPV4_HOST_RE = /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#]|$)/;
const IPV6_HOST_RE = /^\[[0-9a-f:]+\](?::\d+)?(?:[/?#]|$)/i;
const LOCALHOST_URL_RE = /^localhost(?::\d+(?:[/?#]|$)|[/?#])/i;
const PORT_HOST_RE = /^[a-z0-9._-]+:\d+(?:[/?#]|$)/i;
const CTRL_OR_BACKSLASH_RE = /[\u0000-\u001f\u007f\\]/;
const INVALID_URL_RESULT = { isUrlLike: true, nonPinterestHost: true, segments: [], cleanPath: '', canonicalBoardPath: '', boardSlug: '', trailing: '' };

function slugifyBoardToken(value, ampReplacement = ' and ') {
  return toSafePrimitiveString(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ampReplacement)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function buildBoardSlugVariants(value) {
  return Array.from(new Set([slugifyBoardToken(value, ' and '), slugifyBoardToken(value, ' ')].filter(Boolean)));
}

function parseBoardUrlLike(raw) {
  const rawStr = toSafePrimitiveString(raw);
  if (CTRL_OR_BACKSLASH_RE.test(rawStr)) return INVALID_URL_RESULT;
  const str = rawStr.trim().toLowerCase();
  if (!str) {
    return { isUrlLike: false, nonPinterestHost: false, segments: [], cleanPath: '', canonicalBoardPath: '', boardSlug: '', trailing: '' };
  }
  const isHttp = /^https?:\/\//i.test(str);
  const isProtoRel = !isHttp && str.startsWith('//');
  const isPinterestHost = !isHttp && !isProtoRel && PINTEREST_SCHEMELESS_RE.test(str);
  if (!isHttp && !isProtoRel && !str.startsWith('/') && !isPinterestHost) {
    if (
      DANGEROUS_OR_NON_HTTP_SCHEME_RE.test(str)
      || IPV4_HOST_RE.test(str)
      || IPV6_HOST_RE.test(str)
      || LOCALHOST_URL_RE.test(str)
      || PORT_HOST_RE.test(str)
      || SCHEMELESS_HOST_RE.test(str)
    ) {
      return INVALID_URL_RESULT;
    }
  }

  let preUrlRawPath = str;
  if (isHttp) preUrlRawPath = str.replace(/^https?:\/\/[^/?#]*/i, '');
  else if (isProtoRel) preUrlRawPath = str.replace(/^\/\/[^/?#]*/, '');
  else if (isPinterestHost) preUrlRawPath = str.replace(/^[^/?#]*/, '');
  const preUrlPathBeforeQuery = preUrlRawPath.split(/[?#]/)[0];
  if (ENCODED_SLASH_RE.test(preUrlPathBeforeQuery)) return INVALID_URL_RESULT;
  if (preUrlPathBeforeQuery.split('/').some((seg) => RAW_DOT_SEG_RE.test(seg))) return INVALID_URL_RESULT;

  let pathname = str;
  if (isHttp || isProtoRel || isPinterestHost) {
    try {
      const parsed = new URL(isHttp ? str : (isProtoRel ? `https:${str}` : `https://${str}`));
      if (!PINTEREST_HOST_RE.test(parsed.hostname)) return INVALID_URL_RESULT;
      pathname = parsed.pathname.toLowerCase();
    } catch (_) {
      return INVALID_URL_RESULT;
    }
  }

  const rawPathBeforeQuery = pathname.split(/[?#]/)[0];
  if (ENCODED_SLASH_RE.test(rawPathBeforeQuery)) return INVALID_URL_RESULT;

  const isUrlLike = isHttp || isProtoRel || isPinterestHost || str.startsWith('/');
  const segments = rawPathBeforeQuery
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      const dec = safeDecodeUriParam(seg);
      return dec.ok ? dec.value : seg;
    });
  if (segments.some((seg) => ENCODED_SLASH_RE.test(seg) || /[\\/]/.test(seg) || RAW_DOT_SEG_RE.test(seg) || seg === '.' || seg === '..')) {
    return INVALID_URL_RESULT;
  }
  if (
    (segments.length >= 2 && (RESERVED_PINTEREST_PATHS.has(segments[0]) || segments[0].startsWith('_') || segments[1].startsWith('_')))
    || (isUrlLike && segments.length === 1 && (RESERVED_PINTEREST_PATHS.has(segments[0]) || segments[0].startsWith('_')))
  ) {
    return INVALID_URL_RESULT;
  }
  const boardSlug = segments.length >= 2 ? segments[1] : (segments[0] || '');
  const canonicalBoardPath = segments.length >= 2 ? `${segments[0]}/${segments[1]}` : (segments[0] || '');
  return {
    isUrlLike,
    nonPinterestHost: false,
    segments,
    cleanPath: segments.join('/'),
    canonicalBoardPath,
    boardSlug,
    trailing: segments[segments.length - 1] || ''
  };
}

/**
 * Parses `target_boards` workflow inputs from either delimiter-safe JSON array
 * (`'["Summer, Fall","Board B"]'`) or legacy comma-separated string (`'board-a,board-b'`).
 */
export function parseTargetBoardsTokens(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    return raw.map((t) => toSafePrimitiveString(t).trim()).filter(Boolean);
  }
  const str = toSafePrimitiveString(raw).trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return parsed.map((t) => toSafePrimitiveString(t).trim()).filter(Boolean);
      }
    } catch (_) {
      // Fall through to legacy comma-split parser
    }
  }
  return str.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Null-safe matcher for `target_boards` tokens against a board's ID, name (exact,
 * substring, and both `& -> and` and `&`-stripped slugs), and Pinterest board URL/path.
 */
export function matchesTargetBoard(board, targetTokens = []) {
  if (!board || typeof board !== 'object') return false;
  if (!Array.isArray(targetTokens) && targetTokens !== null && targetTokens !== undefined && typeof targetTokens !== 'string' && typeof targetTokens !== 'number') {
    return false;
  }
  let rawList;
  if (Array.isArray(targetTokens)) {
    rawList = targetTokens;
  } else {
    const str = toSafePrimitiveString(targetTokens).trim();
    if (str.startsWith('[')) {
      try {
        const parsed = JSON.parse(str);
        rawList = Array.isArray(parsed) ? parsed : str.split(',');
      } catch (_) {
        rawList = str.split(',');
      }
    } else {
      rawList = str ? str.split(',') : [];
    }
  }
  const hasNonPrimitive = rawList.some((t) => t !== null && t !== undefined && typeof t !== 'string' && typeof t !== 'number');
  const tokens = rawList.map((t) => toSafePrimitiveString(t).trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return !hasNonPrimitive;

  const boardId = toSafePrimitiveString(board?.board_id).trim().toLowerCase();
  const name = toSafePrimitiveString(board?.name).trim().toLowerCase();
  const nameSlugs = new Set(buildBoardSlugVariants(name));
  const boardUrlInfo = parseBoardUrlLike(board?.url);
  const boardPath = boardUrlInfo.nonPinterestHost ? '' : boardUrlInfo.canonicalBoardPath;
  const fallbackSlug = !boardUrlInfo.nonPinterestHost ? slugifyBoardToken(toSafePrimitiveString(board?.slug || board?.board_slug)) : '';
  const boardSlug = (boardUrlInfo.nonPinterestHost ? '' : boardUrlInfo.boardSlug) || fallbackSlug;
  const boardSlugVariants = new Set(buildBoardSlugVariants(boardSlug));
  const boardOwner = (!boardUrlInfo.nonPinterestHost && boardUrlInfo.segments.length >= 2)
    ? boardUrlInfo.segments[0]
    : toSafePrimitiveString(board?.username || board?.owner_username).replace(/^@+/, '').trim().toLowerCase();

  return tokens.some((token) => {
    const tokInfo = parseBoardUrlLike(token);
    if (tokInfo.nonPinterestHost) return false;
    if (tokInfo.segments.length >= 2) {
      if (!boardOwner || boardOwner !== tokInfo.segments[0]) return false;
      const tokBoardSlugs = buildBoardSlugVariants(tokInfo.boardSlug);
      return Boolean(
        (boardPath && boardPath === tokInfo.canonicalBoardPath)
        || (boardSlug && boardSlug === tokInfo.boardSlug)
        || tokBoardSlugs.some((s) => boardSlugVariants.has(s) || nameSlugs.has(s))
        || (!boardPath && boardId && boardId === tokInfo.boardSlug)
      );
    }
    if (tokInfo.isUrlLike) {
      return Boolean(
        (boardId && tokInfo.boardSlug && boardId === tokInfo.boardSlug)
        || (!boardUrlInfo.nonPinterestHost && boardUrlInfo.segments.length === 1 && boardSlug && boardSlug === tokInfo.boardSlug)
      );
    }
    const tokBase = tokInfo.cleanPath;
    if (!tokBase) return false;
    const tokSlugs = buildBoardSlugVariants(tokBase);
    return Boolean(
      (boardId && boardId === tokBase)
      || (name && (name === tokBase || name.includes(tokBase)))
      || tokSlugs.some((s) => nameSlugs.has(s) || boardSlugVariants.has(s))
      || (boardSlug && (boardSlug === tokBase || boardSlug.includes(tokBase)))
    );
  });
}
