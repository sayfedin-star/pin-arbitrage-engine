/**
 * Canonical L0 Wire-URL & Recursive Metadata Sanitizer (`src/domain/wire-sanitizer.mjs`)
 * Pure Layer-0 leaf (imports ONLY `./normalizers.mjs` & `./interest-slug.mjs`).
 */

import {
  decodeDoubleEncodedAmpEntities,
  decodeHtmlEntities,
  normalizePinterestUsername,
  toSafePrimitiveString
} from './normalizers.mjs';
import { normalizePinterestInterestId } from './interest-slug.mjs';

const CTRL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const UNSAFE_URL_CHARS_RE = /["<>\\\s]/;
const RESIDUAL_ENTITY_RE = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]{1,15});/i;
const SEMICOLONLESS_NUMERIC_ENTITY_RE = /&#(?:\d+|x[0-9a-f]+)(?!;)/i;
const ANY_NUMERIC_ENTITY_RE = /&#(?:\d+|x[0-9a-f]+)/i;
const RAW_HTML_TAG_RE = /<\/?[a-zA-Z!/?][^>]*>|<(?:script|img|svg|iframe|object|embed|style|link|meta|base|form|input|body|math)\b/gi;
const DANGEROUS_EXEC_SCHEME_RE = /^(?:javascript|vbscript|data):/i;
const FLEX_SCHEME_ENTITY_RE = /&(?:#0*(\d+)|#[xX]0*([0-9a-fA-F]+)|(amp|colon|tab|newline));?/gi;
const PINTEREST_PROTO_REL_RE = /^\/\/(?:[a-z0-9-]+\.)*(?:pinterest|pinimg)\.(?:com|net|org|(?:co|com)\.[a-z]{2}|[a-z]{2})(?:\/|$)/i;
const PINTEREST_HOST_RE = /^(?:[a-z0-9-]+\.)*pinterest\.(?:com|net|org|(?:co|com)\.[a-z]{2}|[a-z]{2})$/i;
const PINTEREST_SCHEMELESS_RE = /^(?:[a-z0-9-]+\.)*pinterest\.(?:com|net|org|(?:co|com)\.[a-z]{2}|[a-z]{2})(?:\/|$)/i;
const SCHEMELESS_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?(?:\/|$)/i;
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

const SNAKE_OR_BARE_URL_KEY_RE = /(?:^|_)(?:urls?|uris?|links?|hrefs?|images?|avatars?|thumbnails?|src|cover)$/i;
const CAMEL_URL_KEY_RE = /[a-z0-9](?:Url|Urls|URL|URLs|Uri|Uris|URI|URIs|Link|Links|LINK|LINKS|Href|Hrefs|HREF|HREFS|Image|Images|IMAGE|IMAGES|Avatar|Avatars|AVATAR|AVATARS|Thumbnail|Thumbnails|THUMBNAIL|THUMBNAILS|Src|SRC|Cover|COVER)$/;
const PLURAL_OR_MAP_URL_KEY_RE = /(?:^|_)(?:urls|uris|links|hrefs|images|avatars|thumbnails|image|avatar|thumbnail|cover)$|[a-z0-9](?:Urls|URLs|Uris|URIs|Links|LINKS|Hrefs|HREFS|Images|IMAGES|Avatars|AVATARS|Thumbnails|THUMBNAILS|Image|IMAGE|Avatar|AVATAR|Thumbnail|THUMBNAIL|Cover|COVER)$/;
const ALLOW_REL_URL_KEY_RE = /^(?:board_url|discovery_board_url|pin_board_url|idea_url|profile_url|creator_url|canonical_pin_url|seo_canonical_url|boardUrl|discoveryBoardUrl|pinBoardUrl|ideaUrl|profileUrl|creatorUrl|canonicalPinUrl|seoCanonicalUrl)$/i;
const DEST_URL_KEY_RE = /(?:^|_)(?:destination|website)_url$|(?:destination|website)url$/i;
const ANNOTATION_ARRAY_KEYS = new Set(['visual_annotations', 'annotations', 'annotations_with_links', 'related_interests', 'seo_related_objects']);
const BREADCRUMB_ARRAY_KEYS = new Set(['seo_breadcrumbs', 'seo_breadcrumb_links', 'category_breadcrumbs']);
const TEXT_KEY_RE = /^(?:title|top_pin_title|full_name|display_name|board_name|discovery_board_name|pin_board_name|label|display_label|custom_label|name|description|alt_text|seo_title|seo_description|term|query|seed_query|keyword|keyword_name|keyword_text|seed_keyword|note|notes|summary|site_name|category|category_tree_text|bio|folder_name|text|key|l1_interest)$/i;
const STRICT_SCALAR_TEXT_KEY_RE = /^(?:title|top_pin_title|full_name|display_name|board_name|discovery_board_name|pin_board_name|label|display_label|custom_label|name|description|alt_text|seo_title|seo_description|term|query|seed_query|keyword_name|keyword_text|seed_keyword|note|notes|site_name|category_tree_text|bio|folder_name|text|key|l1_interest)$/i;
const STRICT_SCALAR_ID_KEY_RE = /^(?:username|creator_username|pinner_username|origin_creator_username|handle|board_slug|slug|clean_slug|canonical_pin_id|entity_id|pin_id|board_id|idea_id|annotation_id|id|domain|clean_domain|seo_canonical_domain|image_signature|dominant_color|creation_method|method|recorded_at|account_created_at|snapshot_date|row_key|snapshot_id|stage|enrollment_source|membership_type|source_type)$/i;
const TEXT_ARRAY_KEY_RE = /^(?:seo_related_interests|category_breadcrumbs|seo_breadcrumbs|breadcrumbs|category_tree|suggestions|tags|topics|keywords|include_terms|exclude_terms)$/i;
const WIRE_DECODED_SYM = Symbol.for('pae.wireDecoded');

const serializeDateIso = (d) => (Number.isFinite(d.getTime()) ? d.toISOString() : null);
const isUrlKey = (key) => SNAKE_OR_BARE_URL_KEY_RE.test(key) || CAMEL_URL_KEY_RE.test(key);

export function markWireDecoded(obj) {
  if (obj && typeof obj === 'object') {
    Object.defineProperty(obj, WIRE_DECODED_SYM, { value: true, enumerable: false, configurable: true });
  }
  return obj;
}

export function isWireDecoded(obj) {
  return Boolean(obj && typeof obj === 'object' && obj[WIRE_DECODED_SYM] === true);
}

export function escapeRawHtmlTags(value) {
  const str = toSafePrimitiveString(value);
  if (!str || !str.includes('<')) return str;
  return str.replace(RAW_HTML_TAG_RE, (m) => m.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
}

export function hasDangerousExecutableUriScheme(value) {
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  if (!raw) return false;
  if (DANGEROUS_EXEC_SCHEME_RE.test(raw.replace(/[\u0000-\u0020\u007F]+/g, ''))) return true;
  if (!raw.includes('&')) return false;
  let cur = raw;
  for (let pass = 0; pass < 3 && cur.includes('&'); pass++) {
    const next = cur.replace(FLEX_SCHEME_ENTITY_RE, (m, dec, hex, named) => {
      const cp = dec !== undefined ? Number.parseInt(dec, 10) : (hex !== undefined ? Number.parseInt(hex, 16) : -1);
      if (cp >= 0) return (cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) ? String.fromCodePoint(cp) : m;
      const low = String(named || '').toLowerCase();
      return low === 'amp' ? '&' : (low === 'colon' ? ':' : (low === 'tab' ? '\t' : (low === 'newline' ? '\n' : m)));
    });
    if (next === cur) break;
    cur = next;
  }
  return DANGEROUS_EXEC_SCHEME_RE.test(cur.replace(/[\u0000-\u0020\u007F]+/g, ''));
}

export function decodeWireTextOnce(value, alreadyDecoded = false) {
  if (value === null || value === undefined) return '';
  const safe = toSafePrimitiveString(value);
  return escapeRawHtmlTags(alreadyDecoded ? safe : decodeHtmlEntities(safe));
}

function normalizeRawUrlInput(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || CTRL_CHARS_RE.test(trimmed) || SEMICOLONLESS_NUMERIC_ENTITY_RE.test(trimmed) || hasDangerousExecutableUriScheme(trimmed)) return '';
  const decoded = decodeDoubleEncodedAmpEntities(trimmed).trim();
  if (!decoded || CTRL_CHARS_RE.test(decoded) || ANY_NUMERIC_ENTITY_RE.test(decoded) || hasDangerousExecutableUriScheme(decoded)) return '';
  const cleaned = decoded.replace(/'/g, '%27');
  if (UNSAFE_URL_CHARS_RE.test(cleaned) || cleaned.startsWith('&') || cleaned.includes('&#') || RESIDUAL_ENTITY_RE.test(cleaned) || cleaned.startsWith('/\\')) {
    return '';
  }
  return cleaned;
}

function promotePinterestProtoRelative(cleaned) {
  if (!PINTEREST_PROTO_REL_RE.test(cleaned)) return '';
  const promoted = `https:${cleaned}`;
  try {
    const parsed = new URL(promoted);
    return (parsed.protocol === 'https:' && parsed.hostname && !parsed.hostname.includes('&')) ? promoted : '';
  } catch (_) { return ''; }
}

export function sanitizeDestinationUrl(rawUrl) {
  const cleaned = normalizeRawUrlInput(rawUrl);
  if (!cleaned) return '';
  if (cleaned.startsWith('//')) return promotePinterestProtoRelative(cleaned);
  if (cleaned.startsWith('/')) return '';
  if (EXPLICIT_SCHEME_RE.test(cleaned) && !/^https?:\/\//i.test(cleaned)) return '';
  const hasExplicitHttp = /^https?:\/\//i.test(cleaned);
  if (!hasExplicitHttp && /[&:]/.test(cleaned.split('/')[0])) return '';
  const candidate = hasExplicitHttp ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.hostname.includes('&')) return '';
    if (!hasExplicitHttp && !parsed.hostname.includes('.')) return '';
    return candidate;
  } catch (_) { return ''; }
}

export function sanitizeHttpUrl(rawUrl, { allowRelative = false, pinterestBase = false } = {}) {
  const cleaned = normalizeRawUrlInput(rawUrl);
  if (!cleaned) return '';
  if (cleaned.startsWith('//')) return promotePinterestProtoRelative(cleaned);
  if (cleaned.startsWith('/')) {
    if (/[\\&:]/.test(cleaned.split('?')[0])) return '';
    return pinterestBase ? `https://www.pinterest.com${cleaned}` : (allowRelative ? cleaned : '');
  }
  if (!/^https?:\/\//i.test(cleaned)) return '';
  try {
    const parsed = new URL(cleaned);
    return ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname && !parsed.hostname.includes('&')) ? cleaned : '';
  } catch (_) { return ''; }
}

export function formatPinterestBoardUrl(rawUrl) {
  const cleaned = normalizeRawUrlInput(rawUrl);
  if (!cleaned) return '';
  if (cleaned.startsWith('//')) {
    const promoted = promotePinterestProtoRelative(cleaned);
    return promoted ? formatPinterestBoardUrl(promoted) : '';
  }
  const hasHttp = /^https?:\/\//i.test(cleaned);
  if (hasHttp || PINTEREST_SCHEMELESS_RE.test(cleaned)) {
    try {
      const parsed = new URL(hasHttp ? cleaned : `https://${cleaned}`);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !PINTEREST_HOST_RE.test(parsed.hostname)) return '';
      const segs = parsed.pathname.split('/').filter(Boolean);
      if (segs.some((s) => /[&:]/.test(s))) return '';
      return segs.length > 0 ? `https://www.pinterest.com/${segs.join('/')}/` : 'https://www.pinterest.com/';
    } catch (_) { return ''; }
  }
  if (EXPLICIT_SCHEME_RE.test(cleaned) || SCHEMELESS_HOST_RE.test(cleaned)) return '';
  if (cleaned.startsWith('/')) {
    if (/[\\&:?#]/.test(cleaned)) return '';
    const segs = cleaned.split('/').filter(Boolean);
    return segs.length > 0 ? `https://www.pinterest.com/${segs.join('/')}/` : '';
  }
  if (/[&:?#]/.test(cleaned)) return '';
  const segs = cleaned.split('/').filter(Boolean);
  return (segs.length > 0 && normalizePinterestUsername(segs[0])) ? `https://www.pinterest.com/${segs.join('/')}/` : '';
}

function sanitizeUrlStringForKey(key, val) {
  if (DEST_URL_KEY_RE.test(key)) return sanitizeDestinationUrl(val);
  return sanitizeHttpUrl(val, { allowRelative: ALLOW_REL_URL_KEY_RE.test(key) });
}

function sanitizeUrlArray(arr, allowRelative, options, depth) {
  if (!Array.isArray(arr) || depth >= 6) return [];
  return arr.reduce((acc, el) => {
    if (typeof el === 'string') {
      const s = sanitizeHttpUrl(el, { allowRelative });
      if (s) acc.push(s);
    } else if (Array.isArray(el)) {
      acc.push(sanitizeUrlArray(el, allowRelative, options, depth + 1));
    } else if (el instanceof Date) {
      acc.push(serializeDateIso(el));
    } else if (el && typeof el === 'object') {
      acc.push(sanitizeWireMetadata(el, options, depth + 1));
    } else if (typeof el === 'boolean' || typeof el === 'number') {
      acc.push(el);
    }
    return acc;
  }, []);
}

export function sanitizePopularPinsWire(raw, options = { keepEmptyUrlStrings: true }, depth = 0) {
  if (!Array.isArray(raw) || depth >= 6) return [];
  const keepEmpty = options?.keepEmptyUrlStrings !== false;
  const decodeText = options?.decodeText !== false;
  const out = raw.reduce((acc, el) => {
    if (typeof el === 'string') {
      const s = sanitizeHttpUrl(el, { allowRelative: false });
      if (s) acc.push(s);
    } else if (Array.isArray(el)) {
      acc.push(sanitizePopularPinsWire(el, { keepEmptyUrlStrings: keepEmpty, decodeText }, depth + 1));
    } else if (el instanceof Date) {
      acc.push(serializeDateIso(el));
    } else if (el && typeof el === 'object') {
      const cleaned = sanitizeWireMetadata(el, { parseJson: false, keepEmptyUrlStrings: keepEmpty, decodeText }, depth + 1);
      acc.push(cleaned);
    } else if (typeof el === 'boolean' || typeof el === 'number') {
      acc.push(el);
    }
    return acc;
  }, []);
  return decodeText ? markWireDecoded(out) : out;
}

function sanitizeRelUrlField(cleaned, rawObj, key, { ideasBase = false, deleteIfMissing = false } = {}) {
  const rawVal = rawObj[key];
  if (typeof rawVal === 'string') {
    const trimmed = ideasBase ? rawVal.trim() : rawVal;
    const isIdeas = ideasBase && /^\/ideas\//i.test(decodeHtmlEntities(trimmed).trim());
    const safe = sanitizeHttpUrl(trimmed, { allowRelative: true, pinterestBase: isIdeas });
    if (safe) cleaned[key] = safe;
    else delete cleaned[key];
  } else if (deleteIfMissing && key in cleaned) {
    delete cleaned[key];
  }
}

function sanitizeGenericArray(arr, options, depth, { isTextArr = false, arrSkip = false } = {}) {
  return arr.reduce((acc, el) => {
    if (el instanceof Date) acc.push(serializeDateIso(el));
    else if (el && typeof el === 'object') acc.push(sanitizeWireMetadata(el, options, depth + 1));
    else if (typeof el === 'string') {
      if (!hasDangerousExecutableUriScheme(el)) acc.push(isTextArr ? decodeWireTextOnce(el, arrSkip) : escapeRawHtmlTags(el));
    } else acc.push(el);
    return acc;
  }, []);
}

export function sanitizeWireAnnotations(raw, depth = 0, options = {}) {
  if (!Array.isArray(raw) || depth >= 6) return [];
  const decodeText = options?.decodeText !== false;
  const skipDecode = !decodeText || isWireDecoded(raw);
  const out = raw.reduce((acc, item) => {
    if (typeof item === 'string') {
      if (!hasDangerousExecutableUriScheme(item)) acc.push(decodeWireTextOnce(item, skipDecode));
      return acc;
    }
    if (!item || typeof item !== 'object') { acc.push(item); return acc; }
    if (item instanceof Date) { acc.push(serializeDateIso(item)); return acc; }
    const cleaned = sanitizeWireMetadata(item, { parseJson: false, decodeText }, depth + 1);
    sanitizeRelUrlField(cleaned, item, 'link', { deleteIfMissing: true });
    sanitizeRelUrlField(cleaned, item, 'url', { deleteIfMissing: true });
    acc.push(cleaned);
    return acc;
  }, []);
  return decodeText ? markWireDecoded(out) : out;
}

const UNSAFE_KEY_CHARS_RE = /[\u0000-\u001F\u007F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSAFE_KEY_CHARS_GLOBAL_RE = /[\u0000-\u001F\u007F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const isForbiddenProtoKey = (k) => k === '__proto__' || k === 'constructor' || k === 'prototype';
const isUnsafeAnnotationKey = (s) => {
  const raw = String(s || '');
  if (!raw || UNSAFE_KEY_CHARS_RE.test(raw) || /&#(?:0+|x0+);/i.test(raw)) return true;
  return isForbiddenProtoKey(raw.trim());
};

function sanitizeAnnotationLinkMap(raw, depth = 0, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || depth >= 6) return {};
  const decodeText = options?.decodeText !== false;
  const skipDecode = !decodeText || isWireDecoded(raw);
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isForbiddenProtoKey(k) || isUnsafeAnnotationKey(k)) continue;
    const cleanKey = decodeWireTextOnce(k, skipDecode).trim();
    if (isUnsafeAnnotationKey(cleanKey)) continue;
    if (typeof v === 'string') {
      const safe = sanitizeHttpUrl(v, { allowRelative: true });
      if (safe) out[cleanKey] = safe;
    } else if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      const cleaned = sanitizeWireMetadata(v, { parseJson: false, decodeText }, depth + 1);
      sanitizeRelUrlField(cleaned, v, 'url');
      sanitizeRelUrlField(cleaned, v, 'link');
      out[cleanKey] = cleaned;
    }
  }
  return decodeText ? markWireDecoded(out) : out;
}

export function decodeWireBoardVase(rawVase, depth = 0, options = {}) {
  if (!Array.isArray(rawVase) || depth >= 6) return [];
  const decodeText = options?.decodeText !== false;
  const skipArr = !decodeText || isWireDecoded(rawVase);
  const out = rawVase.map((v) => {
    if (typeof v === 'string') {
      if (hasDangerousExecutableUriScheme(v)) return null;
      return { text: decodeWireTextOnce(v, skipArr).trim(), link: '' };
    }
    if (!v || typeof v !== 'object' || v instanceof Date) return null;
    const base = sanitizeWireMetadata(v, { parseJson: false, keepEmptyUrlStrings: true, decodeText }, depth + 1);
    const rawText = toSafePrimitiveString(v.text);
    if (hasDangerousExecutableUriScheme(rawText)) return null;
    const skipItem = !decodeText || isWireDecoded(v);
    const obj = {
      ...base,
      text: decodeWireTextOnce(rawText, skipItem).trim(),
      link: typeof v.link === 'string' ? (sanitizeHttpUrl(v.link, { allowRelative: true }) || '') : '',
      ...(v.url !== undefined ? { url: typeof v.url === 'string' ? (sanitizeHttpUrl(v.url, { allowRelative: true }) || '') : '' } : {})
    };
    return decodeText ? markWireDecoded(obj) : obj;
  }).filter((v) => v && v.text.length > 0);
  return decodeText ? markWireDecoded(out) : out;
}

export function sanitizeWireMetadata(raw, options = {}, depth = 0) {
  if (raw === null || raw === undefined || typeof raw === 'boolean' || typeof raw === 'number') return raw;
  if (raw instanceof Date) return serializeDateIso(raw);
  let val = raw;
  if (depth === 0 && typeof val === 'string') {
    if (options?.parseJson === false) return hasDangerousExecutableUriScheme(val) ? '' : escapeRawHtmlTags(val);
    try { val = JSON.parse(val); } catch (_) { return options?.fallback !== undefined ? options.fallback : {}; }
    if (!val || typeof val !== 'object') return options?.fallback !== undefined ? options.fallback : {};
  }
  if (typeof val !== 'object') return typeof val === 'string' ? (hasDangerousExecutableUriScheme(val) ? '' : escapeRawHtmlTags(val)) : val;
  if (depth >= 6) return Array.isArray(val) ? [] : {};
  const decodeText = options?.decodeText !== false;
  if (Array.isArray(val)) {
    const mapped = sanitizeGenericArray(val, options, depth);
    return decodeText ? markWireDecoded(mapped) : mapped;
  }
  const skipDecode = !decodeText || isWireDecoded(val);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (isForbiddenProtoKey(k) || isForbiddenProtoKey(k.replace(UNSAFE_KEY_CHARS_GLOBAL_RE, '').trim())) continue;
    if (v === null || v === undefined || typeof v === 'boolean' || typeof v === 'number') {
      out[k] = v;
    } else if (v instanceof Date) {
      out[k] = serializeDateIso(v);
    } else if (k === 'board_vase' && Array.isArray(v)) {
      out[k] = decodeWireBoardVase(v, depth + 1, options);
    } else if (ANNOTATION_ARRAY_KEYS.has(k) && Array.isArray(v)) {
      out[k] = sanitizeWireAnnotations(v, depth + 1, options);
    } else if (k === 'annotations_with_links' && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeAnnotationLinkMap(v, depth + 1, options);
    } else if (k === 'popular_pins' && Array.isArray(v)) {
      out[k] = sanitizePopularPinsWire(v, { keepEmptyUrlStrings: Boolean(options?.keepEmptyUrlStrings), decodeText }, depth + 1);
    } else if (BREADCRUMB_ARRAY_KEYS.has(k) && Array.isArray(v)) {
      const arrSkip = skipDecode || isWireDecoded(v);
      const crumbs = v.reduce((acc, item) => {
        if (typeof item === 'string') {
          if (!hasDangerousExecutableUriScheme(item)) acc.push(decodeWireTextOnce(item, arrSkip));
          return acc;
        }
        if (!item || typeof item !== 'object' || item instanceof Date) {
          acc.push(item instanceof Date ? serializeDateIso(item) : item);
          return acc;
        }
        const cleaned = sanitizeWireMetadata(item, options, depth + 1);
        sanitizeRelUrlField(cleaned, item, 'url', { ideasBase: true });
        sanitizeRelUrlField(cleaned, item, 'link', { ideasBase: true });
        acc.push(decodeText ? markWireDecoded(cleaned) : cleaned);
        return acc;
      }, []);
      out[k] = decodeText ? markWireDecoded(crumbs) : crumbs;
    } else if (k === 'ideas_pivots' && Array.isArray(v)) {
      const pivots = v.reduce((acc, p) => {
        if (typeof p === 'string') {
          if (!hasDangerousExecutableUriScheme(p)) acc.push(escapeRawHtmlTags(decodeWireTextOnce(p, skipDecode)));
          return acc;
        }
        if (!p || typeof p !== 'object' || p instanceof Date) { acc.push(p instanceof Date ? serializeDateIso(p) : p); return acc; }
        const rawId = toSafePrimitiveString(p.id).trim();
        const isIdeasPath = typeof p.url === 'string' && /^\/ideas\//i.test(decodeHtmlEntities(p.url).trim());
        const obj = {
          ...sanitizeWireMetadata(p, options, depth + 1),
          url: typeof p.url === 'string' ? sanitizeHttpUrl(p.url, { allowRelative: true, pinterestBase: isIdeasPath }) : '',
          id: normalizePinterestInterestId(rawId) || ''
        };
        acc.push(decodeText ? markWireDecoded(obj) : obj);
        return acc;
      }, []);
      out[k] = decodeText ? markWireDecoded(pivots) : pivots;
    } else if (Array.isArray(v) && isUrlKey(k)) {
      if (PLURAL_OR_MAP_URL_KEY_RE.test(k)) {
        out[k] = sanitizeUrlArray(v, ALLOW_REL_URL_KEY_RE.test(k), options, depth + 1);
      } else if (options?.keepEmptyUrlStrings) {
        out[k] = '';
      }
    } else if (Array.isArray(v)) {
      if (STRICT_SCALAR_TEXT_KEY_RE.test(k) || STRICT_SCALAR_ID_KEY_RE.test(k)) continue;
      const arrSkip = skipDecode || isWireDecoded(v);
      const isTextArr = TEXT_ARRAY_KEY_RE.test(k);
      const mapped = sanitizeGenericArray(v, options, depth, { isTextArr, arrSkip });
      out[k] = (decodeText && isTextArr) ? markWireDecoded(mapped) : mapped;
    } else if (typeof v === 'string' && isUrlKey(k)) {
      const safe = sanitizeUrlStringForKey(k, v);
      if (safe) out[k] = safe;
      else if (options?.keepEmptyUrlStrings) out[k] = '';
    } else if (typeof v === 'string' && TEXT_KEY_RE.test(k)) {
      if (!hasDangerousExecutableUriScheme(v)) out[k] = decodeWireTextOnce(v, skipDecode);
    } else if (typeof v === 'string') {
      if (!hasDangerousExecutableUriScheme(v)) out[k] = escapeRawHtmlTags(v);
    } else if (v && typeof v === 'object') {
      if (isUrlKey(k) && !PLURAL_OR_MAP_URL_KEY_RE.test(k)) {
        if (options?.keepEmptyUrlStrings) out[k] = '';
      } else if (!STRICT_SCALAR_TEXT_KEY_RE.test(k) && !STRICT_SCALAR_ID_KEY_RE.test(k)) {
        out[k] = sanitizeWireMetadata(v, options, depth + 1);
      }
    } else {
      out[k] = v;
    }
  }
  return decodeText ? markWireDecoded(out) : out;
}
