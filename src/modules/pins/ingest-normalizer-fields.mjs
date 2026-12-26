/**
 * src/modules/pins/ingest-normalizer-fields.mjs
 *
 * Layer L3 Pure Metric Parsers, Visual Annotation Extractors, and Canonical 13-Column
 * UMP Field Normalizers extracted from `src/modules/pins/ingest-normalizer.mjs` (`< 420 LOC`).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence-titles.mjs';
import { sumReactionBreakdown, resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import {
  LINKLESS_DOMAIN_SENTINEL,
  toSafePrimitiveString,
  deriveIsLinkless
} from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { extractDomainOfficialUser, normalizeDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';
import { UNHYDRATED_GRID_REPIN_RESOURCES } from '../../core/pinterest/pin-formatter-helpers.mjs';
import {
  stripPgNulAndLoneSurrogates,
  clampPgVarchar,
  clampPgSmallInt,
  clampPgInt4,
  clampPgBigInt,
  toSafePgIsoTimestamp
} from '../../domain/pg-payload-guards.mjs';

export function parseStrictNonNegMetric(raw, explicitFlag, { bigint = false } = {}) {
  if (raw === null || raw === undefined || raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  if (explicitFlag === false && num === 0) return null;
  return bigint
    ? clampPgBigInt(num, { fallback: null, min: 0 })
    : clampPgInt4(num, { fallback: null, min: 0 });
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
  return clampPgBigInt(Math.round(num), {
    fallback: null,
    min: nonNegative ? 0 : -Number.MAX_SAFE_INTEGER,
    max: Number.MAX_SAFE_INTEGER
  });
}

export function safeParseIsoTimestamp(val) {
  if (!val) return null;
  return toSafePgIsoTimestamp(val);
}

export function cleanHandle(raw, maxLen = 128) {
  const s = stripPgNulAndLoneSurrogates(toSafePrimitiveString(raw)).replace(/^@+/, '').trim().toLowerCase();
  if (!s) return null;
  return maxLen > 0 ? (clampPgVarchar(s, maxLen) || null) : s;
}

function cleanNullableText(raw, maxLen = 0) {
  const s = stripPgNulAndLoneSurrogates(toSafePrimitiveString(raw)).trim();
  if (!s) return null;
  return maxLen > 0 ? (clampPgVarchar(s, maxLen) || null) : s;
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
  const effectiveDomain = resolvedDomain.toLowerCase() === LINKLESS_DOMAIN_SENTINEL ? '' : resolvedDomain;
  const isLinkless = deriveIsLinkless({
    domain: effectiveDomain,
    destination_url: safeDestUrl
  });
  const hasAiDisclosure = Boolean(
    p.has_ai_disclosure ?? p.hasAiDisclosure
    ?? meta.has_ai_disclosure ?? meta.hasAiDisclosure
    ?? rm.has_ai_disclosure ?? false
  );

  const cleanPinId = cleanNullableText(extraCtx?.pinId ?? extractCanonicalNumericPinId(p), 64);
  const seoNoindexReason = cleanNullableText(
    p.seo_noindex_reason ?? p.seoNoindexReason ?? meta.seo_noindex_reason ?? rm.seo_noindex_reason
  );
  const canonicalPinId = resolveNonSelfRootPinId(
    cleanNullableText(p.canonical_pin_id ?? p.canonicalPinId ?? meta.canonical_pin_id ?? rm.canonical_pin_id, 64),
    cleanPinId
  );
  const rootPinId = resolveNonSelfRootPinId(
    cleanNullableText(p.root_pin_id ?? p.rootPinId ?? meta.root_pin_id ?? rm.root_pin_id, 64),
    cleanPinId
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

  const cleanCreatedAtIso = extraCtx?.createdAtIso
    ?? safeParseIsoTimestamp(p.created_at_pinterest || p.created_at || meta.created_at_pinterest || meta.created_at || rm.created_at_pinterest);
  const hasDistinctOriginUser = Boolean(
    originCreatorUsername && pinnerUsername && originCreatorUsername.toLowerCase() !== pinnerUsername.toLowerCase()
  );
  const hasDistinctRootPin = Boolean(rootPinId && cleanPinId && rootPinId !== cleanPinId);
  const hasExplicitNotRepin = (
    p.is_repin === false || p.isRepin === false || meta.is_repin === false
  ) && p.has_explicit_repin_flag !== false && meta.has_explicit_repin_flag !== false;
  const isAuthoritativePinResource = Boolean(
    p.pin_resource_checked === true || p._pin_resource_checked === true
    || p.pinResourceChecked === true || p._source === 'PinResource'
    || (hasExplicitNotRepin && (p.has_explicit_repin_flag === true || meta.has_explicit_repin_flag === true))
  );
  const hasExplicitRepin = p.is_repin === true || p.isRepin === true || meta.is_repin === true;
  const isRepin = hasExplicitNotRepin
    ? Boolean(!isAuthoritativePinResource && (hasDistinctOriginUser || hasDistinctRootPin))
    : Boolean(
        hasExplicitRepin
        || (!isAuthoritativePinResource && extraCtx?.existingIsRepin)
        || (!isAuthoritativePinResource && rm.is_repin === true)
        || hasDistinctOriginUser
        || hasDistinctRootPin
      );
  const hasExplicitRepinFlag = Boolean(hasExplicitNotRepin || hasExplicitRepin || isAuthoritativePinResource);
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
  const resolvedRootPinId = resolveNonSelfRootPinId(rootPinId, cleanPinId);

  return {
    is_repin: isRepin,
    has_explicit_repin_flag: hasExplicitRepinFlag,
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
  const reactionsObj = richMeta?.reactions && typeof richMeta.reactions === 'object' && !Array.isArray(richMeta.reactions)
    ? richMeta.reactions
    : null;
  const breakdownSum = reactionsObj && Object.keys(reactionsObj).length > 0
    ? sumReactionBreakdown(reactionsObj)
    : null;
  return parseStrictNonNegMetric(
    p?.total_reaction_count
    ?? p?.reaction_count
    ?? (typeof p?.reactions === 'number' ? p.reactions : null)
    ?? p?.metadata?.reaction_count
    ?? breakdownSum
  );
}

export function isConfirmedDeletedPin(p = {}, richMeta = {}) {
  if (p?.is_missing === true && p?.confirmed_deleted !== true) return false;
  const src = String(p?._source ?? p?.source ?? '').trim().toLowerCase();
  if (src === 'pidgets' && p?.confirmed_deleted !== true) return false;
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

const primNum = (v) => ((typeof v === 'number' || typeof v === 'string') && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

export function resolveCreationMethodForPin(rawMethod, isIdea, isVideo) {
  const lower = toSafePrimitiveString(rawMethod).trim().toLowerCase();
  if ((lower === 'idea_pin' || lower === 'story_pin') && !isIdea) {
    return isVideo ? 'video' : 'pinterest_platform';
  }
  return rawMethod;
}

/**
 * Resolves explicit/unhydrated save & repin metrics, tombstone status, and live-scrape flags
 * shared by both initial row creation and duplicate-row monotonic merging.
 */
export function extractIncomingMetricSignals(p, richMeta) {
  const effSaves = p.has_explicit_saves !== undefined ? p.has_explicit_saves : (p.is_hydrated === false ? false : undefined);
  const srcTag = String(p._source || p.resource || '');
  const isPidgetsRepin = p._repin_source === 'pidgets';
  const isExplicitPinResourceRepin = Boolean(
    srcTag === 'PinResource'
    && p._repin_unhydrated !== true
    && (p.has_explicit_repins === true || p._has_explicit_repins === true)
  );
  const isUnhydratedRepinSrc = Boolean(
    p._repin_unhydrated === true
    || (UNHYDRATED_GRID_REPIN_RESOURCES.has(srcTag) && !isExplicitPinResourceRepin)
  );
  const suppressRepins = Boolean(
    p.has_explicit_repins === false
    || (isUnhydratedRepinSrc && !isPidgetsRepin)
  );
  const effRepins = suppressRepins
    ? false
    : (isPidgetsRepin
      ? true
      : (p.has_explicit_repins !== undefined ? p.has_explicit_repins : (p.is_hydrated === false ? false : undefined)));

  const isDeleted = isConfirmedDeletedPin(p, richMeta);
  const saveCount = isDeleted ? null : parseStrictNonNegMetric(p.save_count ?? p.saves, effSaves, { bigint: true });
  const repinCount = (isDeleted || suppressRepins)
    ? null
    : parseStrictNonNegMetric(p.repin_count ?? p.repins, effRepins, { bigint: true });
  const hasExplicitRepins = Boolean(
    !suppressRepins
    && repinCount !== null
    && (repinCount > 0 || isPidgetsRepin || isExplicitPinResourceRepin || effRepins !== false)
  );
  const isCachedCarryover = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
  const wasLiveScraped = isDeleted
    ? false
    : (p.was_live_scraped !== undefined
      ? Boolean(p.was_live_scraped) && saveCount !== null
      : Boolean(!isCachedCarryover && saveCount !== null));

  return { isDeleted, saveCount, repinCount, hasExplicitRepins, isCachedCarryover, wasLiveScraped };
}

export function mergeSerpPositionRow(serpPositionDedupMap, p, { pid, kwId, wid }) {
  const workspaceId = parseStrictPositiveInt(wid);
  if (!workspaceId) return;
  const posRank = (v) => {
    const n = primNum(v);
    return n !== null && n >= 1 ? clampPgSmallInt(Math.round(n), { fallback: null, min: 1 }) : null;
  };
  const [inRank, inGuest, inLast, inLastGuest] = [
    posRank(p.rank_position), posRank(p.guest_rank_position),
    posRank(p.last_known_rank), posRank(p.last_known_guest_rank)
  ];
  const rawDisplaced = Boolean(p.is_displaced);
  const effRank = rawDisplaced ? null : inRank;
  const effGuestRank = rawDisplaced ? null : inGuest;
  const effLastKnown = inLast ?? (rawDisplaced ? inRank : effRank);
  const effLastKnownGuest = inLastGuest ?? (rawDisplaced ? inGuest : effGuestRank);
  if (!(kwId && kwId > 0 && (effRank !== null || effLastKnown !== null || effGuestRank !== null || effLastKnownGuest !== null))) return;

  const serpKey = `${workspaceId}:${kwId}:${pid}`;
  const existingSerp = serpPositionDedupMap.get(serpKey);
  const serpIsCached = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
  const serpWasLive = p.was_live_scraped !== undefined ? Boolean(p.was_live_scraped) : !serpIsCached;
  const catalogRankNum = primNum(p.catalog_rank);
  const vacuumScoreNum = primNum(p.vacuum_opportunity_score);
  if (!existingSerp) {
    serpPositionDedupMap.set(serpKey, {
      workspace_id: workspaceId,
      pin_id: pid,
      keyword_id: kwId,
      rank_position: effRank,
      guest_rank_position: effGuestRank,
      is_displaced: effRank === null && effGuestRank === null,
      last_known_rank: effLastKnown,
      last_known_guest_rank: effLastKnownGuest,
      catalog_rank: catalogRankNum !== null ? catalogRankNum : effRank,
      vacuum_opportunity_score: vacuumScoreNum,
      was_live_scraped: serpWasLive,
      is_cached_carryover: serpIsCached && !serpWasLive
    });
    return;
  }
  existingSerp.was_live_scraped = Boolean(existingSerp.was_live_scraped || serpWasLive);
  existingSerp.is_cached_carryover = Boolean(existingSerp.is_cached_carryover && serpIsCached && !existingSerp.was_live_scraped);
  if (effRank !== null && (existingSerp.rank_position === null || effRank < existingSerp.rank_position)) {
    existingSerp.rank_position = effRank;
    if (catalogRankNum !== null) existingSerp.catalog_rank = catalogRankNum;
  }
  if (effGuestRank !== null && (existingSerp.guest_rank_position === null || effGuestRank < existingSerp.guest_rank_position)) {
    existingSerp.guest_rank_position = effGuestRank;
  }
  if (effLastKnown !== null && existingSerp.last_known_rank === null) existingSerp.last_known_rank = effLastKnown;
  if (effLastKnownGuest !== null && existingSerp.last_known_guest_rank === null) existingSerp.last_known_guest_rank = effLastKnownGuest;
  if (vacuumScoreNum !== null) existingSerp.vacuum_opportunity_score = vacuumScoreNum;
  existingSerp.is_displaced = existingSerp.rank_position === null && existingSerp.guest_rank_position === null;
}

export function mergeCompetitorBoardRow(competitorBoardDedupMap, p, { pid, competitorId, boardId }) {
  if (!(competitorId && competitorId > 0)) return;
  const safeBoardId = clampPgVarchar(boardId, 64, { trim: true }) || null;
  const cKey = `${competitorId}:${safeBoardId || ''}:${pid}`;
  if (!competitorBoardDedupMap.has(cKey)) {
    const rawRank = primNum(p.rank_position);
    competitorBoardDedupMap.set(cKey, {
      pin_id: pid,
      competitor_id: competitorId,
      board_id: safeBoardId,
      rank_position: rawRank !== null ? clampPgInt4(Math.round(rawRank), { fallback: null, min: 0 }) : null
    });
  }
}
