/**
 * src/modules/pins/ingest-normalizer-fields.mjs
 *
 * Layer L3 Pure Metric Parsers, Visual Annotation Extractors, and Canonical 13-Column
 * UMP Field Normalizers extracted from `src/modules/pins/ingest-normalizer.mjs` (`< 240 LOC`).
 */

import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence-titles.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import {
  toSafePrimitiveString,
  deriveIsLinkless
} from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { extractDomainOfficialUser, normalizeDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';

export function parseStrictNonNegMetric(raw, explicitFlag) {
  if (raw === null || raw === undefined || raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  if (explicitFlag === false && num === 0) return null;
  return Math.max(0, Math.trunc(num));
}

export function parseStrictFiniteMetric(raw, { nonNegative = false } = {}) {
  if (raw === null || raw === undefined || raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return nonNegative ? Math.max(0, num) : num;
}

export function parseStrictBigIntMetric(raw, { nonNegative = false } = {}) {
  if (raw === null || raw === undefined || raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  const rounded = Math.round(num);
  return nonNegative ? Math.max(0, rounded) : rounded;
}

export function safeParseIsoTimestamp(val) {
  if (!val || (typeof val !== 'string' && typeof val !== 'number' && !(val instanceof Date))) return null;
  const dt = new Date(val);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

export function cleanHandle(raw, maxLen = 128) {
  const s = toSafePrimitiveString(raw).replace(/^@/, '').trim().toLowerCase();
  if (!s) return null;
  return maxLen > 0 ? s.slice(0, maxLen) : s;
}

function cleanNullableText(raw, maxLen = 0) {
  const s = toSafePrimitiveString(raw).trim();
  if (!s) return null;
  return maxLen > 0 ? s.slice(0, maxLen) : s;
}

function resolveUsernameFromObjOrStr(val) {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (typeof val === 'object') {
    const candidate = val.username ?? val.handle ?? null;
    return typeof candidate === 'string' ? candidate : null;
  }
  return null;
}

export function resolveExternalCleanDomain(candidates = [], destUrl = null) {
  for (const cand of candidates) {
    const cleaned = normalizeExternalDomain(toSafePrimitiveString(cand).trim());
    if (cleaned) return cleaned;
  }
  if (destUrl) {
    const fromDest = normalizeExternalDomain(destUrl);
    if (fromDest) return fromDest;
  }
  return '';
}

/**
 * Extracts and normalizes all 13 canonical `universal_master_pins` structural DNA columns.
 */
export function extractCanonicalUmpFields(p = {}, richMeta = {}, extraCtx = {}) {
  const meta = (p?.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata)) ? p.metadata : {};
  const rm = (richMeta && typeof richMeta === 'object' && !Array.isArray(richMeta)) ? richMeta : {};

  const rawMethod = toSafePrimitiveString(p.creation_method || p.method || meta.creation_method || rm.creation_method).trim().toLowerCase();
  const isCarousel = Boolean(
    p.is_carousel ?? p.isCarousel ?? meta.is_carousel ?? rm.is_carousel ?? (rawMethod === 'carousel')
  );
  const rawDestCandidate = toSafePrimitiveString(
    extraCtx?.destUrl ?? p.destination_url ?? p.link ?? meta.destination_url ?? rm.destination_url
  ).trim();
  const safeDestUrl = rawDestCandidate ? (sanitizeDestinationUrl(rawDestCandidate) || '') : '';
  const resolvedDomain = extraCtx?.cleanDomain !== undefined
    ? toSafePrimitiveString(extraCtx.cleanDomain).trim()
    : resolveExternalCleanDomain(
      [p.domain, p.link_domain, p.clean_domain, meta.domain, meta.clean_domain, rm.domain, rm.clean_domain],
      safeDestUrl
    );
  const isLinkless = deriveIsLinkless({
    domain: resolvedDomain,
    destination_url: safeDestUrl
  });
  const hasAiDisclosure = Boolean(
    p.has_ai_disclosure ?? p.hasAiDisclosure
    ?? meta.has_ai_disclosure ?? meta.hasAiDisclosure
    ?? rm.has_ai_disclosure ?? false
  );

  const seoNoindexReason = cleanNullableText(
    p.seo_noindex_reason ?? p.seoNoindexReason ?? meta.seo_noindex_reason ?? rm.seo_noindex_reason
  );
  const canonicalPinId = cleanNullableText(
    p.canonical_pin_id ?? p.canonicalPinId ?? meta.canonical_pin_id ?? rm.canonical_pin_id,
    64
  );
  const rootPinId = cleanNullableText(
    p.root_pin_id ?? p.rootPinId ?? meta.root_pin_id ?? rm.root_pin_id,
    64
  );
  const rawUploadProv = cleanNullableText(
    p.upload_provenance ?? p.uploadProvenance ?? meta.upload_provenance ?? rm.upload_provenance,
    64
  );
  const uploadProvenance = rawUploadProv || 'UNKNOWN';
  const rawBoardUrl = cleanNullableText(
    p.board_url ?? p.boardUrl ?? p.pin_board_url ?? p.board?.url ?? meta.board_url ?? rm.board_url
  );
  const boardUrl = rawBoardUrl
    ? (sanitizeHttpUrl(rawBoardUrl, { allowRelative: false, pinterestBase: true }) || null)
    : null;
  const boardOrderModifiedAt = safeParseIsoTimestamp(
    p.board_order_modified_at ?? p.boardOrderModifiedAt ?? p.board?.board_order_modified_at
    ?? meta.board_order_modified_at ?? rm.board_order_modified_at
  );
  const pinnerUsername = cleanHandle(
    p.pinner_username ?? p.pinnerUsername
    ?? resolveUsernameFromObjOrStr(p.pinner)
    ?? meta.pinner_username
    ?? resolveUsernameFromObjOrStr(meta.pinner)
    ?? resolveUsernameFromObjOrStr(rm.pinner)
  );
  const originCreatorUsername = cleanHandle(
    p.origin_creator_username ?? p.originCreatorUsername
    ?? resolveUsernameFromObjOrStr(p.native_creator)
    ?? resolveUsernameFromObjOrStr(p.nativeCreator)
    ?? resolveUsernameFromObjOrStr(p.origin_pinner)
    ?? resolveUsernameFromObjOrStr(p.originPinner)
    ?? meta.origin_creator_username
    ?? resolveUsernameFromObjOrStr(meta.native_creator)
    ?? resolveUsernameFromObjOrStr(meta.origin_pinner)
    ?? resolveUsernameFromObjOrStr(rm.native_creator)
    ?? resolveUsernameFromObjOrStr(rm.origin_pinner)
  );

  const cleanPinId = cleanNullableText(extraCtx?.pinId ?? extractCanonicalNumericPinId(p), 64);
  const cleanCreatedAtIso = extraCtx?.createdAtIso
    ?? safeParseIsoTimestamp(p.created_at_pinterest || p.created_at || meta.created_at_pinterest || meta.created_at || rm.created_at_pinterest);
  const hasDistinctOriginUser = Boolean(
    originCreatorUsername && pinnerUsername && originCreatorUsername.toLowerCase() !== pinnerUsername.toLowerCase()
  );
  const hasDistinctRootPin = Boolean(rootPinId && cleanPinId && rootPinId !== cleanPinId);
  const isRepin = Boolean(
    extraCtx?.existingIsRepin || p.is_repin === true || p.isRepin === true
    || meta.is_repin === true || rm.is_repin === true || hasDistinctOriginUser || hasDistinctRootPin
  );
  const hasExplicitNotRepin = (
    p.is_repin === false || p.isRepin === false || meta.is_repin === false || rm.is_repin === false
  ) && p.has_explicit_repin_flag !== false && meta.has_explicit_repin_flag !== false;
  const rawExplicitRoot = p.root_age_verified ?? p.rootAgeVerified;
  const metaExplicitRoot = meta.root_age_verified ?? meta.rootAgeVerified ?? rm.root_age_verified;
  let inferredRootVerified = false;
  let rootAgeVerified;
  if (typeof rawExplicitRoot === 'boolean') {
    rootAgeVerified = rawExplicitRoot || metaExplicitRoot === true;
  } else if (typeof metaExplicitRoot === 'boolean') {
    rootAgeVerified = metaExplicitRoot;
  } else {
    inferredRootVerified = Boolean(
      cleanCreatedAtIso && hasExplicitNotRepin && !isRepin && (!canonicalPinId || canonicalPinId === cleanPinId)
    );
    rootAgeVerified = inferredRootVerified;
  }
  const resolvedRootPinId = rootPinId || (inferredRootVerified ? cleanPinId : null);

  return {
    is_repin: isRepin,
    seo_noindex_reason: seoNoindexReason,
    canonical_pin_id: canonicalPinId,
    root_pin_id: resolvedRootPinId,
    root_age_verified: rootAgeVerified,
    upload_provenance: uploadProvenance,
    is_linkless: isLinkless,
    is_carousel: isCarousel,
    has_ai_disclosure: hasAiDisclosure,
    board_url: boardUrl,
    board_order_modified_at: boardOrderModifiedAt,
    pinner_username: pinnerUsername,
    origin_creator_username: originCreatorUsername
  };
}

export function resolveReactionCount(p, richMeta) {
  return parseStrictNonNegMetric(
    p.reaction_count ?? (richMeta.reaction_count > 0 || Object.keys(richMeta.reactions || {}).length > 0 ? richMeta.reaction_count : null)
  );
}

export function isConfirmedDeletedPin(p = {}, richMeta = {}) {
  const meta = (p?.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata)) ? p.metadata : {};
  const rawStatus = Number(p?.status ?? p?.http_status ?? meta?.http_status ?? 0);
  return Boolean(
    p?.confirmed_deleted === true ||
    rawStatus === 404 ||
    rawStatus === 410 ||
    isPinTombstoned(p) ||
    isPinTombstoned(richMeta)
  );
}

export function extractNormalizedDomainOfficialUser(p = {}, richMeta = {}) {
  return extractDomainOfficialUser(p)
    || extractDomainOfficialUser(richMeta)
    || normalizeDomainOfficialUser(richMeta?.domain_official_user)
    || null;
}

export function extractVisualAnnotations(p) {
  const rawAnns = Array.isArray(p.visual_annotations)
    ? p.visual_annotations
    : (Array.isArray(p.annotations) ? p.annotations : []);
  const sanitized = sanitizeVisualAnnotations(rawAnns, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  if (sanitized.length > 0) return sanitized;
  return sanitizeVisualAnnotations(p.visual_style_tags, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
}
