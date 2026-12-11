/**
 * src/modules/pins/ingest-normalizer.mjs
 *
 * Layer L3 Pure Batch Normalization & Deduplication for Universal Master Pins.
 * Extracts all canonical 13 UMP columns, deduplicates master/SERP/competitor rows
 * monotonically, and enforces strict numeric Snowflake Pin IDs before DB writes.
 */

import {
  buildRichPinMetadataPayload,
  normalizeCleanDomain,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence.mjs';
import {
  qualifyPin,
  decodeHtmlEntities,
  toSafePrimitiveString,
  normalizeCanonicalCreationMethod,
  deriveIsLinkless,
  extractImageSignature
} from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { extractAuthenticPinTitle } from '../../domain/pin-title-engine.mjs';
import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';
import { UNHYDRATED_GRID_REPIN_RESOURCES } from '../../core/pinterest/pin-formatter-helpers.mjs';
import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from '../../domain/pin-format.mjs';
import {
  mergeDuplicateMasterRow,
  mergeSerpPositionRow,
  mergeCompetitorBoardRow
} from './ingest-dedup-helpers.mjs';

function parseStrictNonNegMetric(raw, explicitFlag) {
  if (raw === null || raw === undefined || raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  if (explicitFlag === false && num === 0) return null;
  return Math.max(0, Math.trunc(num));
}

function parseStrictFiniteMetric(raw, { nonNegative = false } = {}) {
  if (raw === null || raw === undefined || raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return nonNegative ? Math.max(0, num) : num;
}

function parseStrictBigIntMetric(raw, { nonNegative = false } = {}) {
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

function cleanHandle(raw, maxLen = 128) {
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

function resolveExternalCleanDomain(candidates = [], destUrl = null) {
  for (const cand of candidates) {
    const cleaned = normalizeCleanDomain(toSafePrimitiveString(cand).trim(), { excludeInternal: true });
    if (cleaned) return cleaned;
  }
  if (destUrl) {
    const fromDest = normalizeCleanDomain(destUrl, { excludeInternal: true });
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

function resolveReactionCount(p, richMeta) {
  return parseStrictNonNegMetric(
    p.reaction_count ?? (richMeta.reaction_count > 0 || Object.keys(richMeta.reactions || {}).length > 0 ? richMeta.reaction_count : null)
  );
}

function extractVisualAnnotations(p) {
  const rawAnns = Array.isArray(p.visual_annotations)
    ? p.visual_annotations
    : (Array.isArray(p.annotations) ? p.annotations : []);
  const sanitized = sanitizeVisualAnnotations(rawAnns, { maxItems: 15 });
  if (sanitized.length > 0) return sanitized;
  return sanitizeVisualAnnotations(p.visual_style_tags, { maxItems: 15 });
}

const DEDUP_HELPERS = {
  safeParseIsoTimestamp,
  extractCanonicalUmpFields,
  parseStrictNonNegMetric,
  parseStrictFiniteMetric,
  parseStrictBigIntMetric,
  resolveReactionCount,
  cleanHandle,
  extractVisualAnnotations
};

/**
 * Prepares deduplicated, deterministically sorted ingestion payloads for
 * `universal_master_pins`, `keyword_serp_positions`, and `competitor_board_pins`.
 */
export function prepareBatchIngestionPayload(pins = [], accountUsernameOrOptions = {}, maybeOptions = {}) {
  let accountUsername = null;
  let options = {};
  if (typeof accountUsernameOrOptions === 'string') {
    accountUsername = accountUsernameOrOptions;
    options = maybeOptions || {};
  } else if (maybeOptions && typeof maybeOptions === 'object' && Object.keys(maybeOptions).length > 0) {
    options = maybeOptions;
    accountUsername = typeof options.accountUsername === 'string'
      ? options.accountUsername
      : (typeof options.creator_username === 'string' ? options.creator_username : null);
  } else if (accountUsernameOrOptions && typeof accountUsernameOrOptions === 'object') {
    options = accountUsernameOrOptions;
    accountUsername = options.accountUsername || options.creator_username || null;
  }

  const cleanAccount = cleanHandle(accountUsername);
  const pillar = toSafePrimitiveString(options.pillar || (options.competitor_id ? 'creator' : 'keyword')).trim() || 'keyword';
  const parsePosInt = (v) => {
    if (typeof v !== 'number' && typeof v !== 'string') return null;
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  };

  let filteredCount = 0;
  const masterPinDedupMap = new Map();
  const serpPositionDedupMap = new Map();
  const competitorBoardDedupMap = new Map();

  for (const p of pins) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    // [INVARIANT: STRICT-NUMERIC-SNOWFLAKE-PIN-ID] Reject obfuscated e1_* or non-numeric pin IDs at the DB gateway
    const pid = extractCanonicalNumericPinId(p);
    if (!pid) continue;

    let passesMasterQualification = true;
    if (options.filterQualified === true) {
      const qRes = qualifyPin(p, options.rules);
      passesMasterQualification = typeof qRes === 'boolean' ? qRes : Boolean(qRes?.qualified);
      if (!passesMasterQualification) {
        filteredCount++;
      }
    }
    if (!passesMasterQualification) continue;

    const rawDestUrl = toSafePrimitiveString(p.destination_url || p.link).trim();
    const destUrl = rawDestUrl ? (sanitizeDestinationUrl(rawDestUrl) || null) : null;
    const cleanDomain = resolveExternalCleanDomain([p.domain, p.link_domain, p.clean_domain], destUrl);
    const domainRaw = cleanDomain || null;

    const boardId = toSafePrimitiveString(p.board_id || options.board_id).trim() || null;
    const boardName = decodeHtmlEntities(toSafePrimitiveString(p.board_name || p.boardName)).trim() || null;
    const boardSlug = toSafePrimitiveString(p.board_slug).trim() || (boardName ? boardName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : null);
    const competitorId = parsePosInt(p.competitor_id) ?? parsePosInt(options.competitor_id);
    const kwId = parsePosInt(p.keyword_id);

    if (!masterPinDedupMap.has(pid)) {
      const richMeta = buildRichPinMetadataPayload(p);
      const createdAtIso = safeParseIsoTimestamp(p.created_at_pinterest || p.created_at);
      const canon = extractCanonicalUmpFields(p, richMeta, { pinId: pid, createdAtIso, destUrl, cleanDomain });
      const effExplicitSaves = p.has_explicit_saves !== undefined ? p.has_explicit_saves : (p.is_hydrated === false ? false : undefined);
      const srcTag = String(p._source || p.resource || '');
      const isPidgetsRepin = p._repin_source === 'pidgets';
      const isUnhydratedRepinSrc = Boolean(p._repin_unhydrated === true || UNHYDRATED_GRID_REPIN_RESOURCES.has(srcTag));
      let effExplicitRepins = p.has_explicit_repins !== undefined ? p.has_explicit_repins : (p.is_hydrated === false ? false : undefined);
      if (!isPidgetsRepin && isUnhydratedRepinSrc) effExplicitRepins = false;
      const saveCount = parseStrictNonNegMetric(p.save_count ?? p.saves, effExplicitSaves);
      const isUnhydratedSaves = saveCount === null;
      const repinCount = parseStrictNonNegMetric(p.repin_count ?? p.repins, effExplicitRepins);
      const hasExplicitRepins = Boolean(
        repinCount !== null && (repinCount > 0 || isPidgetsRepin || (!isUnhydratedRepinSrc && effExplicitRepins !== false))
      );
      const isHydrated = Boolean(p.is_hydrated === true || (saveCount !== null && Number.isFinite(saveCount)));
      const velNum = parseStrictFiniteMetric(p.velocity);
      const rawCreatorHandle = cleanHandle(p.creator_username || p.account_username || cleanAccount);
      const creatorUsername = canon.is_repin
        ? (canon.origin_creator_username || null)
        : rawCreatorHandle;
      const resolvedPinnerUsername = canon.pinner_username || (canon.is_repin ? rawCreatorHandle : null);
      const isCachedCarryover = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
      const wasLiveScraped = p.was_live_scraped !== undefined
        ? Boolean(p.was_live_scraped)
        : Boolean(!isCachedCarryover && !isUnhydratedSaves);
      const rawColor = toSafePrimitiveString(p.dominant_color || p.dominantColor).trim();
      const titleInfo = extractAuthenticPinTitle({
        ...p,
        pin_id: pid,
        destination_url: destUrl || p.destination_url || p.link,
        metadata: richMeta
      });
      const resolvedTitle = titleInfo.title || '';
      const formatProbe = { ...p, destination_url: destUrl, domain: cleanDomain, clean_domain: cleanDomain, is_linkless: canon.is_linkless, is_carousel: canon.is_carousel, metadata: richMeta };
      const isVideo = hasValidVideoSignal(formatProbe);
      const isIdea = isTrueIdeaPin(formatProbe);
      const rawCanonMethod = normalizeCanonicalCreationMethod(p.creation_method || richMeta.creation_method, { isHydrated: true }) || 'pinterest_platform';
      const resolvedCreationMethod = (['idea_pin', 'story_pin'].includes(rawCanonMethod.toLowerCase()) && !isIdea)
        ? (isVideo ? 'video' : 'pinterest_platform')
        : rawCanonMethod;
      const scrubbedMetaFmt = (!isIdea && toSafePrimitiveString(richMeta.format).trim().toUpperCase() === 'IDEA PIN')
        ? resolveCanonicalPinFormat({ ...formatProbe, is_video: isVideo, is_idea_pin: false })
        : null;
      const enrichedMeta = {
        ...richMeta,
        ...(p.deep_dna_checked_at && !richMeta.deep_dna_checked_at ? { deep_dna_checked_at: p.deep_dna_checked_at } : {}),
        ...(p.empty_annotation_retried_at && !richMeta.empty_annotation_retried_at ? { empty_annotation_retried_at: p.empty_annotation_retried_at } : {}),
        ...(titleInfo.title_tier > 0 ? { title_tier: titleInfo.title_tier } : {}),
        ...(titleInfo.auto_alt_text && !richMeta.auto_alt_text ? { auto_alt_text: titleInfo.auto_alt_text } : {}),
        ...(resolvedCreationMethod !== rawCanonMethod ? { creation_method: resolvedCreationMethod, method: resolvedCreationMethod } : {}),
        ...(scrubbedMetaFmt ? { format: scrubbedMetaFmt } : {}),
        ...(isIdea ? { is_idea_pin: true } : {})
      };
      if (!isIdea) delete enrichedMeta.is_idea_pin;

      masterPinDedupMap.set(pid, {
        pin_id: pid,
        creator_username: creatorUsername,
        board_id: boardId,
        board_name: boardName,
        board_slug: boardSlug,
        title: resolvedTitle,
        title_tier: titleInfo.title_tier,
        domain: cleanDomain || null,
        clean_domain: cleanDomain || null,
        destination_url: destUrl || null,
        image_url: toSafePrimitiveString(p.image_url || p.imageUrl).trim(),
        description: decodeHtmlEntities(toSafePrimitiveString(p.description)).trim(),
        alt_text: decodeHtmlEntities(toSafePrimitiveString(p.alt_text)).trim(),
        dominant_color: (!rawColor || rawColor.toLowerCase() === '#888888') ? null : rawColor,
        visual_annotations: extractVisualAnnotations(p),
        created_at_pinterest: safeParseIsoTimestamp(p.created_at_pinterest || p.created_at),
        save_count: saveCount,
        repin_count: repinCount,
        has_explicit_repins: hasExplicitRepins,
        comment_count: parseStrictNonNegMetric(p.comment_count ?? p.comments),
        share_count: parseStrictNonNegMetric(p.share_count ?? p.shares),
        reaction_count: resolveReactionCount(p, richMeta),
        is_hydrated: isHydrated,
        daily_save_velocity: (saveCount !== null && parseStrictFiniteMetric(p.daily_save_velocity) !== null)
          ? parseStrictFiniteMetric(p.daily_save_velocity)
          : ((saveCount !== null && velNum !== null && velNum > 0) ? velNum : null),
        daily_repin_velocity: repinCount !== null ? parseStrictFiniteMetric(p.daily_repin_velocity) : null,
        delta_saves_24h: parseStrictBigIntMetric(p.delta_saves_24h, { nonNegative: true }),
        delta_repins_24h: parseStrictBigIntMetric(p.delta_repins_24h, { nonNegative: true }),
        gains_5d: parseStrictBigIntMetric(p.gains_5d),
        gains_7d: parseStrictBigIntMetric(p.gains_7d),
        gains_10d: parseStrictBigIntMetric(p.gains_10d),
        gains_15d: parseStrictBigIntMetric(p.gains_15d),
        is_product: Boolean(p.is_product || richMeta.is_product),
        is_video: isVideo,
        creation_method: resolvedCreationMethod,
        image_signature: extractImageSignature(p, toSafePrimitiveString(p.image_url || p.imageUrl).trim()) || extractImageSignature(richMeta) || null,
        ...canon,
        pinner_username: resolvedPinnerUsername,
        first_discovered_pillar: pillar,
        was_live_scraped: wasLiveScraped,
        is_cached_carryover: isCachedCarryover,
        metadata: enrichedMeta
      });
    } else {
      mergeDuplicateMasterRow(masterPinDedupMap.get(pid), p, {
        pid, destUrl, cleanDomain, domainRaw, cleanAccount, boardId, boardName, boardSlug
      }, DEDUP_HELPERS);
    }

    const serpWorkspaceId = parsePosInt(p.workspace_id) ?? parsePosInt(options.workspaceId ?? options.workspace_id);
    if (serpWorkspaceId) {
      mergeSerpPositionRow(serpPositionDedupMap, p, { pid, kwId, wid: serpWorkspaceId });
    }
    mergeCompetitorBoardRow(competitorBoardDedupMap, p, { pid, competitorId, boardId });
  }

  return {
    rows: Array.from(masterPinDedupMap.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id)),
    serpRows: Array.from(serpPositionDedupMap.values()).sort(
      (a, b) => (a.workspace_id - b.workspace_id) || (a.keyword_id - b.keyword_id) || a.pin_id.localeCompare(b.pin_id)
    ),
    competitorRows: Array.from(competitorBoardDedupMap.values()).sort((a, b) => a.competitor_id - b.competitor_id || a.pin_id.localeCompare(b.pin_id)),
    filteredCount,
    options
  };
}
