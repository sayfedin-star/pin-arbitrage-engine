/**
 * src/modules/newborn/surface-normalizers-helpers.mjs
 *
 * Pure helper leaf for username extraction, board URL/path parsing,
 * semantic board matching, smart hunt input parsing, and annotation extraction (`< 500 LOC`).
 */

import { safeString } from '../../core/pinterest/pins.mjs';
import { isValidPinId, RESERVED_KEYWORD_SLUGS } from '../../http/security-and-response.mjs';
import {
  decodeHtmlEntities,
  normalizePinterestUsername,
  RESERVED_PINTEREST_PATHS
} from '../../domain/normalizers.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded,
  sanitizeHttpUrl,
  formatPinterestBoardUrl as formatCanonicalPinterestBoardUrl,
  sanitizeWireAnnotations,
  sanitizeWireMetadata
} from '../../domain/wire-sanitizer.mjs';

export function extractUsernameFromProfileUrl(profileUrl = '', explicitUsername = '') {
  const direct = normalizePinterestUsername(explicitUsername);
  if (direct && !RESERVED_KEYWORD_SLUGS.has(direct) && !RESERVED_PINTEREST_PATHS.has(direct)) {
    return direct;
  }

  if (!profileUrl || typeof profileUrl !== 'string') return '';
  let pathname = profileUrl.trim();
  try {
    const parsed = new URL(pathname, 'https://www.pinterest.com');
    pathname = parsed.pathname || '';
  } catch (_) {}

  const segments = pathname.split('/').map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return '';

  const candidate = normalizePinterestUsername(segments[0]);
  if (!candidate || RESERVED_KEYWORD_SLUGS.has(candidate) || RESERVED_PINTEREST_PATHS.has(candidate)) {
    return '';
  }
  return candidate;
}

export function sanitizeNewbornOptionalUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  return sanitizeHttpUrl(raw, { allowRelative: false }) || null;
}

export function formatPinterestBoardUrl(rawUrl = '', ownerUsername = '', boardSlug = '') {
  const raw = safeString(rawUrl || '').trim();
  if (raw) {
    return formatCanonicalPinterestBoardUrl(raw) || null;
  }
  const owner = extractUsernameFromProfileUrl('', ownerUsername);
  const slug = safeString(boardSlug || '').trim().replace(/^\/+|\/+$/g, '');
  if (owner && slug) {
    return formatCanonicalPinterestBoardUrl(`/${owner}/${slug}/`) || null;
  }
  return null;
}

export function sanitizeNewbornAnnotations(annotations) {
  return sanitizeWireAnnotations(annotations);
}

export function sanitizeNewbornWireMetadata(raw) {
  if (raw === null || raw === undefined) return raw;
  const cleaned = sanitizeWireMetadata(raw, { fallback: {} });
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return {};
  if (cleaned.annotations_with_links && typeof cleaned.annotations_with_links === 'object' && !Array.isArray(cleaned.annotations_with_links)) {
    const cleanMap = {};
    for (const [ak, av] of Object.entries(cleaned.annotations_with_links)) {
      if (ak === '__proto__' || ak === 'constructor' || ak === 'prototype') continue;
      if (typeof av === 'string') {
        const safe = sanitizeHttpUrl(av, { allowRelative: true });
        if (safe) cleanMap[ak] = safe;
      } else if (av && typeof av === 'object') {
        cleanMap[ak] = sanitizeWireMetadata(av, { parseJson: false }, 1);
      }
    }
    cleaned.annotations_with_links = cleanMap;
  }
  return cleaned;
}

const UNSAFE_DEST_SCHEME_RE = /^(?:javascript|vbscript|data|file|blob):/i;
const URL_LIKE_DEST_RE = /^(?:https?:\/\/|\/\/|\/|[a-z][a-z0-9+.-]*:\/)/i;

export function sanitizePromotedDestinationsWire(raw) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (_) { return []; }
  }
  if (!Array.isArray(list)) return [];
  const arrDecoded = isWireDecoded(list);
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const decoded = decodeWireTextOnce(item, arrDecoded).trim();
      if (!decoded || UNSAFE_DEST_SCHEME_RE.test(decoded)) continue;
      if (URL_LIKE_DEST_RE.test(decoded)) {
        const safeUrl = sanitizeHttpUrl(decoded, { allowRelative: false });
        if (safeUrl) out.push(safeUrl);
      } else {
        out.push(decoded);
      }
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const cleaned = sanitizeWireMetadata(item, { parseJson: false });
      if (cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)) out.push(cleaned);
    }
  }
  return markWireDecoded(out);
}

const BOARD_MATCH_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'you', 'are', 'was',
  'were', 'have', 'has', 'had', 'not', 'but', 'all', 'can', 'out', 'about', 'into',
  'pin', 'pins', 'board', 'boards', 'pinterest', 'ideas', 'idea', 'inspo', 'inspiration',
  'best', 'cute', 'easy', 'simple', 'diy', 'aesthetic', 'my', 'of', 'in', 'on', 'to', 'at'
]);

const BOARD_GENERIC_HEAD_WORDS = new Set([
  'party', 'parties', 'food', 'foods', 'recipe', 'recipes', 'outfit', 'outfits',
  'decor', 'decoration', 'decorations', 'style', 'design', 'designs', 'home', 'room',
  'nail', 'nails', 'hair', 'hairstyle', 'hairstyles', 'makeup', 'fashion', 'art',
  'craft', 'crafts', 'gift', 'gifts', 'photo', 'photos', 'pose', 'poses', 'wallpaper',
  'theme', 'themes', 'aesthetic', 'vibe', 'vibes', 'stuff', 'things', 'life'
]);

function stemTokenLight(token) {
  if (!token || token.length < 4) return token;
  if (token.endsWith('ies') && token.length >= 5) return `${token.slice(0, -3)}y`;
  if (token.endsWith('es') && token.length >= 5 && /(ch|sh|x|s|z)es$/.test(token)) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && token.length >= 4) return token.slice(0, -1);
  return token;
}

function tokenizeForSemanticOverlap(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[-_/]+/g, ' ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

export function boardMatchesSeedQuery(boardName = '', boardSlug = '', seedQuery = '') {
  const rawQueryTokens = tokenizeForSemanticOverlap(seedQuery);
  if (rawQueryTokens.length === 0) return true;

  const boardTokens = tokenizeForSemanticOverlap(`${boardName || ''} ${boardSlug || ''}`);
  if (boardTokens.length === 0) return false;

  const boardStems = new Set(boardTokens.map(stemTokenLight));
  const meaningfulQueryTokens = Array.from(new Set(
    rawQueryTokens.filter((t) => !BOARD_MATCH_STOP_WORDS.has(t))
  ));
  const targetTokens = meaningfulQueryTokens.length > 0
    ? meaningfulQueryTokens
    : Array.from(new Set(rawQueryTokens));

  const matchedTokens = [];
  for (const qt of targetTokens) {
    const qStem = stemTokenLight(qt);
    const matched = boardTokens.some((bt) => {
      const bStem = stemTokenLight(bt);
      if (bt === qt || bStem === qStem) return true;
      if (qt.length >= 4 && bt.length >= 4 && (bt.startsWith(qt) || qt.startsWith(bt))) return true;
      return false;
    }) || boardStems.has(qStem);
    if (matched) matchedTokens.push(qt);
  }

  if (matchedTokens.length === 0) return false;
  if (matchedTokens.length >= 2) return true;
  const isGeneric = (tok) => BOARD_GENERIC_HEAD_WORDS.has(tok) || BOARD_GENERIC_HEAD_WORDS.has(stemTokenLight(tok));
  if (matchedTokens.some((tok) => !isGeneric(tok))) return true;
  return targetTokens.every(isGeneric);
}

export function parseBoardPath(boardUrl = '', fallbackOwner = '') {
  let pathname = String(boardUrl || '').trim();
  if (pathname.startsWith('http')) {
    try {
      pathname = new URL(pathname).pathname || '';
    } catch (_) {}
  }
  const parts = pathname.split('/').map((s) => s.trim()).filter(Boolean);
  const owner = extractUsernameFromProfileUrl('', parts[0] || fallbackOwner || '');
  const rawSlug = parts.length >= 2 ? parts[1] : '';
  const slug = rawSlug && rawSlug !== 'more_ideas' && !rawSlug.startsWith('_') ? rawSlug : '';
  const cleanPath = owner && slug ? `/${owner}/${slug}/` : (pathname.startsWith('/') ? pathname : `/${pathname}`);
  return {
    owner_username: owner,
    board_slug: slug,
    clean_path: cleanPath.endsWith('/') ? cleanPath : `${cleanPath}/`
  };
}

export function parseSmartHuntInput(rawInput = '') {
  if (typeof rawInput !== 'string' && typeof rawInput !== 'number') return null;
  const str = String(rawInput).trim();
  if (!str) return null;

  if (isValidPinId(str)) {
    return { kind: 'pin', pinId: str };
  }

  const pinUrlMatch = str.match(/(?:pinterest\.[a-z.]+\/pin\/|(?:^|\/)pin\/)(\d{10,30})/i);
  if (pinUrlMatch && isValidPinId(pinUrlMatch[1])) {
    return { kind: 'pin', pinId: pinUrlMatch[1] };
  }

  const ideasUrlMatch = str.match(/(?:pinterest\.[a-z.]+\/ideas\/|^\/?ideas\/)([^/?#]+)/i);
  if (ideasUrlMatch && ideasUrlMatch[1]) {
    let decodedIdea = ideasUrlMatch[1];
    try {
      decodedIdea = decodeURIComponent(ideasUrlMatch[1]);
    } catch (_) {}
    const cleanIdeaTerm = decodedIdea.replace(/[-_]+/g, ' ').trim().toLowerCase();
    if (cleanIdeaTerm) return { kind: 'idea', query: cleanIdeaTerm };
  }

  const looksLikeBoardPath = (
    /^https?:\/\/(?:[a-z0-9-]+\.)?pinterest\.[a-z.]+\/[^/?#]+\/[^/?#]+/i.test(str) ||
    (/^\/?[a-zA-Z0-9._-]{3,50}\/[a-zA-Z0-9._-]{2,100}\/?$/.test(str) && !str.includes(' '))
  );
  if (looksLikeBoardPath) {
    const parsed = parseBoardPath(str);
    if (
      parsed.owner_username &&
      parsed.board_slug &&
      !['pin', 'pins', 'ideas', 'search', 'today', 'trends'].includes(parsed.owner_username.toLowerCase())
    ) {
      return {
        kind: 'board',
        board: {
          board_id: '',
          name: parsed.board_slug.replace(/[-_]+/g, ' '),
          url: `https://www.pinterest.com${parsed.clean_path}`,
          clean_path: parsed.clean_path,
          owner_username: parsed.owner_username,
          board_slug: parsed.board_slug
        },
        query: parsed.board_slug.replace(/[-_]+/g, ' ').toLowerCase()
      };
    }
  }

  return { kind: 'query', query: str.toLowerCase() };
}

export function extractBookmark(json) {
  const raw =
    json?.resource_response?.bookmark ||
    (Array.isArray(json?.resource_response?.bookmarks) ? json.resource_response.bookmarks[0] : null) ||
    json?.resource?.options?.bookmarks?.[0] ||
    null;
  if (!raw || raw === '-end-' || raw === 'null') return null;
  return String(raw).trim() || null;
}

export function extractPinAnnotationsDetailed(rawPin) {
  if (!rawPin || typeof rawPin !== 'object') return [];
  const pj = rawPin.pin_join || rawPin.pinJoin || {};
  const withLinks =
    pj.annotations_with_links ||
    pj.annotationsWithLinksArray ||
    pj.annotations_with_links_array ||
    rawPin.annotations_with_links ||
    rawPin.annotationsWithLinksArray ||
    [];
  const visual =
    pj.visual_annotation ||
    pj.visualAnnotation ||
    rawPin.visual_annotation ||
    rawPin.visualAnnotation ||
    [];

  const map = new Map();

  const ingestLinkedItem = (item) => {
    if (!item) return;
    if (typeof item === 'string') {
      const clean = decodeHtmlEntities(item).trim();
      if (clean.length >= 2 && !/^not[\s_-]?given$/i.test(clean)) {
        const key = clean.toLowerCase();
        if (!map.has(key)) map.set(key, { name: clean, url: null, idea_id: null });
      }
      return;
    }
    if (typeof item === 'object') {
      const rawName = decodeHtmlEntities(safeString(item.name || item.key || item.label || item.title || '')).trim();
      if (!rawName || rawName.length < 2 || /^not[\s_-]?given$/i.test(rawName)) return;
      const key = rawName.toLowerCase();
      const rawUrl = sanitizeHttpUrl(safeString(item.url || item.link || ''), { allowRelative: true }) || '';
      const ideaId = safeString(
        item.idea_id ||
        item.ideaId ||
        item.id ||
        (rawUrl.match(/\/ideas\/[^/]+\/(\d+)/)?.[1] || '')
      ) || null;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { name: rawName, url: rawUrl || null, idea_id: ideaId });
      } else {
        if (!existing.url && rawUrl) existing.url = rawUrl;
        if (!existing.idea_id && ideaId) existing.idea_id = ideaId;
      }
    }
  };

  if (Array.isArray(withLinks)) {
    for (const item of withLinks) ingestLinkedItem(item);
  } else if (withLinks && typeof withLinks === 'object') {
    for (const [label, val] of Object.entries(withLinks)) {
      if (label === '__proto__' || label === 'constructor' || label === 'prototype') continue;
      if (typeof val === 'string') {
        const valTrim = val.trim();
        const keyTrim = label.trim();
        const keyIsUrl = /^(\/|https?:\/\/)/i.test(keyTrim);
        const valIsUrl = /^(\/|https?:\/\/)/i.test(valTrim);
        if (valIsUrl && !keyIsUrl && !/^\d+$/.test(keyTrim)) {
          ingestLinkedItem({ name: keyTrim, url: valTrim });
        } else if (!valIsUrl && (/^\d+$/.test(keyTrim) || keyIsUrl)) {
          ingestLinkedItem({
            name: valTrim,
            url: keyIsUrl ? keyTrim : null,
            idea_id: /^\d+$/.test(keyTrim) ? keyTrim : null
          });
        } else {
          ingestLinkedItem({ name: keyTrim, url: valTrim });
        }
      } else if (val && typeof val === 'object') {
        const fallbackName = (!/^\d+$/.test(label.trim()) && !/^(\/|https?:\/\/)/i.test(label.trim())) ? label : '';
        ingestLinkedItem({
          ...val,
          name: val.name || val.key || val.label || val.title || fallbackName,
          idea_id: val.idea_id || val.ideaId || val.id || (/^\d+$/.test(label.trim()) ? label.trim() : null)
        });
      } else if (label && !/^\d+$/.test(label.trim())) {
        ingestLinkedItem(label);
      }
    }
  }

  if (Array.isArray(visual)) {
    for (const item of visual) ingestLinkedItem(item);
  }
  if (Array.isArray(pj.seo_related_interests || pj.seoRelatedInterests)) {
    for (const item of (pj.seo_related_interests || pj.seoRelatedInterests)) ingestLinkedItem(item);
  }
  if (Array.isArray(rawPin.annotations)) {
    for (const item of rawPin.annotations) ingestLinkedItem(item);
  }

  return Array.from(map.values()).slice(0, 25);
}
