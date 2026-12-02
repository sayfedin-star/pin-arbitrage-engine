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
  isSyntheticGarbageTitle,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence.mjs';
import { qualifyPin, decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';

function parseStrictNonNegMetric(raw, explicitFlag) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  if (explicitFlag === false && num === 0) return null;
  return Math.max(0, Math.trunc(num));
}

function parseStrictFiniteMetric(raw, { nonNegative = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return nonNegative ? Math.max(0, num) : num;
}

function parseStrictBigIntMetric(raw, { nonNegative = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  const rounded = Math.round(num);
  return nonNegative ? Math.max(0, rounded) : rounded;
}

export function safeParseIsoTimestamp(val) {
  if (!val) return null;
  const dt = new Date(val);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

function cleanHandle(raw, maxLen = 128) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/^@/, '').trim().toLowerCase();
  if (!s) return null;
  return maxLen > 0 ? s.slice(0, maxLen) : s;
}

function cleanNullableText(raw, maxLen = 0) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  return maxLen > 0 ? s.slice(0, maxLen) : s;
}

function resolveUsernameFromObjOrStr(val) {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (typeof val === 'object') return val.username ?? val.handle ?? null;
  return null;
}

/**
 * Extracts and normalizes all 13 canonical `universal_master_pins` structural DNA columns.
 */
export function extractCanonicalUmpFields(p = {}, richMeta = {}, extraCtx = {}) {
  const meta = (p?.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata)) ? p.metadata : {};
  const rm = (richMeta && typeof richMeta === 'object' && !Array.isArray(richMeta)) ? richMeta : {};

  const rawMethod = String(p.creation_method || p.method || meta.creation_method || rm.creation_method || '').trim().toLowerCase();
  const isCarousel = Boolean(
    p.is_carousel ?? p.isCarousel ?? meta.is_carousel ?? rm.is_carousel ?? (rawMethod === 'carousel')
  );
  const isLinkless = Boolean(
    p.is_linkless ?? p.is_go_linkless ?? p.isGoLinkless
    ?? meta.is_linkless ?? meta.is_go_linkless ?? meta.isGoLinkless
    ?? rm.is_linkless ?? rm.is_go_linkless ?? false
  );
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
  const uploadProvenance = cleanNullableText(
    p.upload_provenance ?? p.uploadProvenance ?? meta.upload_provenance ?? rm.upload_provenance,
    64
  ) || 'UNKNOWN';
  const boardUrl = cleanNullableText(
    p.board_url ?? p.boardUrl ?? p.pin_board_url ?? p.board?.url ?? meta.board_url ?? rm.board_url
  );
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
    ?? resolveUsernameFromObjOrStr(p.origin_pinner)
    ?? resolveUsernameFromObjOrStr(p.originPinner)
    ?? meta.origin_creator_username
    ?? resolveUsernameFromObjOrStr(meta.origin_pinner)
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

function mergeDuplicateMasterRow(existing, p, { pid, destUrl, cleanDomain, domainRaw, cleanAccount, boardId, boardName, boardSlug }) {
  const richMeta = buildRichPinMetadataPayload(p, existing.metadata || {});
  const createdAtIso = safeParseIsoTimestamp(p.created_at_pinterest || p.created_at) || existing.created_at_pinterest;
  const canon = extractCanonicalUmpFields(p, richMeta, { pinId: pid, createdAtIso, existingIsRepin: existing.is_repin });
  const effExplicitSaves = p.has_explicit_saves !== undefined ? p.has_explicit_saves : (p.is_hydrated === false ? false : undefined);
  const effExplicitRepins = p.has_explicit_repins !== undefined ? p.has_explicit_repins : (p.is_hydrated === false ? false : undefined);
  const incomingSaves = parseStrictNonNegMetric(p.save_count ?? p.saves, effExplicitSaves);
  const isUnhydratedSaves = incomingSaves === null;
  const incomingRepins = parseStrictNonNegMetric(p.repin_count ?? p.repins, effExplicitRepins);
  const incomingCachedCarryover = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
  const incomingWasLive = p.was_live_scraped !== undefined
    ? Boolean(p.was_live_scraped)
    : Boolean(!incomingCachedCarryover && !isUnhydratedSaves);

  if (incomingSaves !== null) {
    existing.save_count = existing.save_count !== null ? Math.max(Number(existing.save_count), incomingSaves) : incomingSaves;
  }
  if (incomingRepins !== null) {
    existing.repin_count = existing.repin_count !== null ? Math.max(Number(existing.repin_count), incomingRepins) : incomingRepins;
  }
  for (const [k, alt] of [['comment_count', 'comments'], ['share_count', 'shares']]) {
    const parsedVal = parseStrictNonNegMetric(p[k] ?? p[alt]);
    if (parsedVal !== null) {
      existing[k] = existing[k] != null ? Math.max(Number(existing[k]), parsedVal) : parsedVal;
    }
  }
  const incomingReactionCount = resolveReactionCount(p, richMeta);
  if (incomingReactionCount !== null) {
    existing.reaction_count = existing.reaction_count != null
      ? Math.max(Number(existing.reaction_count), incomingReactionCount)
      : incomingReactionCount;
  }

  const incSaveVel = parseStrictFiniteMetric(p.daily_save_velocity);
  const incVel = parseStrictFiniteMetric(p.velocity);
  if (incSaveVel !== null) {
    existing.daily_save_velocity = existing.daily_save_velocity != null ? Math.max(Number(existing.daily_save_velocity), incSaveVel) : incSaveVel;
  } else if (existing.save_count !== null && incVel !== null && incVel > 0) {
    existing.daily_save_velocity = existing.daily_save_velocity != null ? Math.max(Number(existing.daily_save_velocity), incVel) : incVel;
  }
  const incRepinVel = parseStrictFiniteMetric(p.daily_repin_velocity);
  if (incRepinVel !== null) {
    existing.daily_repin_velocity = existing.daily_repin_velocity != null ? Math.max(Number(existing.daily_repin_velocity), incRepinVel) : incRepinVel;
  }
  for (const dk of ['delta_saves_24h', 'delta_repins_24h', 'gains_5d', 'gains_7d', 'gains_10d', 'gains_15d']) {
    const parsedDk = parseStrictBigIntMetric(p[dk], {
      nonNegative: dk === 'delta_saves_24h' || dk === 'delta_repins_24h'
    });
    if (parsedDk !== null) {
      existing[dk] = existing[dk] != null ? Math.max(Number(existing[dk]), parsedDk) : parsedDk;
    }
  }

  existing.is_hydrated = Boolean(existing.is_hydrated || !isUnhydratedSaves || p.is_hydrated === true);
  existing.was_live_scraped = Boolean(existing.was_live_scraped || incomingWasLive);
  existing.is_cached_carryover = Boolean(existing.is_cached_carryover && incomingCachedCarryover && !existing.was_live_scraped);

  const candidateTitle = decodeHtmlEntities(String(p.title || '')).trim();
  if ((!existing.title || isSyntheticGarbageTitle(existing.title, pid)) && candidateTitle && !isSyntheticGarbageTitle(candidateTitle, pid)) {
    existing.title = candidateTitle;
  } else if (!existing.title && candidateTitle) {
    existing.title = candidateTitle;
  }
  if (!existing.description && p.description) existing.description = decodeHtmlEntities(String(p.description)).trim();
  if (!existing.alt_text && p.alt_text) existing.alt_text = decodeHtmlEntities(String(p.alt_text)).trim();
  const incImage = String(p.image_url || p.imageUrl || '').trim();
  if (!existing.image_url && incImage) existing.image_url = incImage;
  if (!existing.destination_url && destUrl) existing.destination_url = destUrl;
  if (!existing.domain && (cleanDomain || domainRaw)) existing.domain = cleanDomain || domainRaw;
  if (!existing.clean_domain && cleanDomain) existing.clean_domain = cleanDomain;
  if (!existing.creator_username && (p.creator_username || p.account_username || cleanAccount)) {
    existing.creator_username = cleanHandle(p.creator_username || p.account_username || cleanAccount);
  }
  if (!existing.board_id && boardId) existing.board_id = boardId;
  if (!existing.board_name && boardName) existing.board_name = boardName;
  if (!existing.board_slug && boardSlug) existing.board_slug = boardSlug;
  const incColor = String(p.dominant_color || p.dominantColor || '').trim();
  if ((!existing.dominant_color || existing.dominant_color === '#888888') && incColor) {
    existing.dominant_color = incColor;
  }
  const incAnnotations = extractVisualAnnotations(p);
  if (incAnnotations.length > 0) {
    existing.visual_annotations = sanitizeVisualAnnotations(
      [...(Array.isArray(existing.visual_annotations) ? existing.visual_annotations : []), ...incAnnotations],
      { maxItems: 15 }
    );
  }
  if (!existing.created_at_pinterest && (p.created_at_pinterest || p.created_at)) {
    existing.created_at_pinterest = safeParseIsoTimestamp(p.created_at_pinterest || p.created_at);
  }
  if (!existing.image_signature && richMeta.image_signature) existing.image_signature = String(richMeta.image_signature);

  // Monotonic merge of all 13 canonical UMP columns (never upgrade an unverified repin to root_age_verified=true)
  existing.is_repin = Boolean(existing.is_repin || canon.is_repin);
  if (existing.is_repin && existing.root_pin_id === pid) {
    existing.root_pin_id = canon.root_pin_id && canon.root_pin_id !== pid ? canon.root_pin_id : null;
  }
  existing.root_age_verified = existing.is_repin
    ? Boolean((existing.root_age_verified && existing.root_pin_id && existing.root_pin_id !== pid) || canon.root_age_verified)
    : Boolean(existing.root_age_verified || canon.root_age_verified);
  for (const boolCol of ['is_linkless', 'is_carousel', 'has_ai_disclosure']) {
    existing[boolCol] = Boolean(existing[boolCol] || canon[boolCol]);
  }
  if ((!existing.upload_provenance || existing.upload_provenance === 'UNKNOWN') && canon.upload_provenance && canon.upload_provenance !== 'UNKNOWN') {
    existing.upload_provenance = canon.upload_provenance;
  }
  for (const textCol of ['seo_noindex_reason', 'canonical_pin_id', 'root_pin_id', 'board_url', 'board_order_modified_at', 'pinner_username', 'origin_creator_username']) {
    if (!existing[textCol] && canon[textCol]) {
      existing[textCol] = canon[textCol];
    }
  }

  const incomingMethod = p.creation_method || p.method;
  if (
    (!existing.creation_method || existing.creation_method === 'pinterest_platform' || existing.creation_method === 'unhydrated_stub') &&
    incomingMethod &&
    String(incomingMethod).trim().toLowerCase() !== 'unhydrated_stub'
  ) {
    existing.creation_method = String(incomingMethod);
  }
  existing.is_product = Boolean(existing.is_product || p.is_product || richMeta.is_product);
  existing.is_video = Boolean(existing.is_video || p.is_video || richMeta.is_video);
  existing.metadata = richMeta;
}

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
  } else if (accountUsernameOrOptions && typeof accountUsernameOrOptions === 'object') {
    options = accountUsernameOrOptions;
    accountUsername = options.accountUsername || options.creator_username || null;
  }

  const cleanAccount = cleanHandle(accountUsername);
  const pillar = String(options.pillar || (options.competitor_id ? 'creator' : 'keyword'));

  let filteredCount = 0;
  const masterPinDedupMap = new Map();
  const serpPositionDedupMap = new Map();
  const competitorBoardDedupMap = new Map();

  for (const p of pins) {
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

    const domainRaw = String(p.domain || p.link_domain || '').trim();
    const destUrl = String(p.destination_url || p.link || '').trim();
    let cleanDomain = normalizeCleanDomain(domainRaw || destUrl);
    if (!cleanDomain && destUrl) {
      try { cleanDomain = normalizeCleanDomain(new URL(destUrl).hostname); } catch (_) {}
    }

    const boardId = String(p.board_id || options.board_id || '').trim() || null;
    const boardName = decodeHtmlEntities(String(p.board_name || p.boardName || '')).trim() || null;
    const boardSlug = String(p.board_slug || '').trim() || (boardName ? boardName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : null);
    const competitorId = p.competitor_id != null ? Number(p.competitor_id) : (options.competitor_id != null ? Number(options.competitor_id) : null);
    const kwId = p.keyword_id != null ? Number(p.keyword_id) : null;

    if (!masterPinDedupMap.has(pid)) {
      const richMeta = buildRichPinMetadataPayload(p);
      const createdAtIso = safeParseIsoTimestamp(p.created_at_pinterest || p.created_at);
      const canon = extractCanonicalUmpFields(p, richMeta, { pinId: pid, createdAtIso });
      const effExplicitSaves = p.has_explicit_saves !== undefined ? p.has_explicit_saves : (p.is_hydrated === false ? false : undefined);
      const effExplicitRepins = p.has_explicit_repins !== undefined ? p.has_explicit_repins : (p.is_hydrated === false ? false : undefined);
      const saveCount = parseStrictNonNegMetric(p.save_count ?? p.saves, effExplicitSaves);
      const isUnhydratedSaves = saveCount === null;
      const repinCount = parseStrictNonNegMetric(p.repin_count ?? p.repins, effExplicitRepins);
      const isHydrated = Boolean(p.is_hydrated === true || (saveCount !== null && Number.isFinite(saveCount)));
      const velNum = parseStrictFiniteMetric(p.velocity);
      const creatorUsername = cleanHandle(p.creator_username || p.account_username || cleanAccount);
      const isCachedCarryover = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
      const wasLiveScraped = p.was_live_scraped !== undefined
        ? Boolean(p.was_live_scraped)
        : Boolean(!isCachedCarryover && !isUnhydratedSaves);
      const rawColor = String(p.dominant_color || p.dominantColor || '').trim();

      masterPinDedupMap.set(pid, {
        pin_id: pid,
        creator_username: creatorUsername,
        board_id: boardId,
        board_name: boardName,
        board_slug: boardSlug,
        title: decodeHtmlEntities(String(p.title || '')).trim(),
        domain: cleanDomain || domainRaw || null,
        clean_domain: cleanDomain || null,
        destination_url: destUrl || null,
        image_url: String(p.image_url || p.imageUrl || '').trim(),
        description: decodeHtmlEntities(String(p.description || '')).trim(),
        alt_text: decodeHtmlEntities(String(p.alt_text || '')).trim(),
        dominant_color: (!rawColor || rawColor.toLowerCase() === '#888888') ? null : rawColor,
        visual_annotations: extractVisualAnnotations(p),
        created_at_pinterest: safeParseIsoTimestamp(p.created_at_pinterest || p.created_at),
        save_count: saveCount,
        repin_count: repinCount,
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
        is_video: Boolean(p.is_video || richMeta.is_video),
        creation_method: String(p.creation_method || richMeta.creation_method || 'pinterest_platform'),
        image_signature: richMeta.image_signature ? String(richMeta.image_signature) : null,
        ...canon,
        first_discovered_pillar: pillar,
        was_live_scraped: wasLiveScraped,
        is_cached_carryover: isCachedCarryover,
        metadata: richMeta
      });
    } else {
      mergeDuplicateMasterRow(masterPinDedupMap.get(pid), p, {
        pid, destUrl, cleanDomain, domainRaw, cleanAccount, boardId, boardName, boardSlug
      });
    }

    const incomingRank = p.rank_position != null && Number.isFinite(Number(p.rank_position)) && Number(p.rank_position) >= 1
      ? Math.round(Number(p.rank_position))
      : null;
    const incomingLastKnown = p.last_known_rank != null && Number.isFinite(Number(p.last_known_rank)) && Number(p.last_known_rank) >= 1
      ? Math.round(Number(p.last_known_rank))
      : null;
    const incomingDisplaced = Boolean(p.is_displaced);

    if (kwId && kwId > 0 && (incomingRank !== null || incomingLastKnown !== null || incomingDisplaced)) {
      const serpKey = `${kwId}:${pid}`;
      const existingSerp = serpPositionDedupMap.get(serpKey);
      const serpIsCached = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
      const serpWasLive = p.was_live_scraped !== undefined ? Boolean(p.was_live_scraped) : !serpIsCached;
      if (!existingSerp) {
        serpPositionDedupMap.set(serpKey, {
          pin_id: pid,
          keyword_id: kwId,
          rank_position: incomingRank,
          is_displaced: incomingDisplaced,
          last_known_rank: incomingLastKnown,
          catalog_rank: p.catalog_rank != null ? Number(p.catalog_rank) : incomingRank,
          vacuum_opportunity_score: p.vacuum_opportunity_score != null ? Number(p.vacuum_opportunity_score) : null,
          was_live_scraped: serpWasLive,
          is_cached_carryover: serpIsCached && !serpWasLive
        });
      } else {
        existingSerp.was_live_scraped = Boolean(existingSerp.was_live_scraped || serpWasLive);
        existingSerp.is_cached_carryover = Boolean(existingSerp.is_cached_carryover && serpIsCached && !existingSerp.was_live_scraped);
        if (incomingRank != null && (existingSerp.rank_position == null || incomingRank < existingSerp.rank_position)) {
          existingSerp.rank_position = incomingRank;
          if (p.catalog_rank != null) existingSerp.catalog_rank = Number(p.catalog_rank);
          if (p.is_displaced != null) existingSerp.is_displaced = incomingDisplaced;
          if (incomingLastKnown != null) existingSerp.last_known_rank = incomingLastKnown;
          if (p.vacuum_opportunity_score != null) existingSerp.vacuum_opportunity_score = Number(p.vacuum_opportunity_score);
        }
      }
    }

    if (competitorId && competitorId > 0) {
      const cKey = `${competitorId}:${boardId || ''}:${pid}`;
      if (!competitorBoardDedupMap.has(cKey)) {
        competitorBoardDedupMap.set(cKey, {
          pin_id: pid,
          competitor_id: competitorId,
          board_id: boardId,
          rank_position: p.rank_position != null ? Number(p.rank_position) : null
        });
      }
    }
  }

  return {
    rows: Array.from(masterPinDedupMap.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id)),
    serpRows: Array.from(serpPositionDedupMap.values()).sort((a, b) => a.keyword_id - b.keyword_id || a.pin_id.localeCompare(b.pin_id)),
    competitorRows: Array.from(competitorBoardDedupMap.values()).sort((a, b) => a.competitor_id - b.competitor_id || a.pin_id.localeCompare(b.pin_id)),
    filteredCount,
    options
  };
}
