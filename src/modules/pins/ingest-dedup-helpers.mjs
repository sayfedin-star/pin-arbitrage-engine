/**
 * src/modules/pins/ingest-dedup-helpers.mjs
 *
 * Monotonic batch deduplication helpers for `universal_master_pins`,
 * `keyword_serp_positions`, and `competitor_board_pins` (`< 130 LOC`).
 */

import { MAX_VISUAL_ANNOTATION_TAGS, buildRichPinMetadataPayload, isSyntheticGarbageTitle, sanitizeVisualAnnotations } from '../../domain/pin-intelligence.mjs';
import { extractAuthenticPinTitle } from '../../domain/pin-title-engine.mjs';
import { decodeHtmlEntities, toSafePrimitiveString, extractImageSignature, deriveIsLinkless, isOrganicLinklessDomain } from '../../domain/normalizers.mjs';
import { UNHYDRATED_GRID_REPIN_RESOURCES, isTrueIdeaPin } from '../../core/pinterest/pin-formatter-helpers.mjs';

const maxMetric = (cur, inc) => (cur != null ? Math.max(Number(cur), inc) : inc);
const primNum = (v) => ((typeof v === 'number' || typeof v === 'string') && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const NON_NEG_GAINS = new Set(['delta_saves_24h', 'delta_repins_24h']);
const GAIN_COLS = ['delta_saves_24h', 'delta_repins_24h', 'gains_5d', 'gains_7d', 'gains_10d', 'gains_15d'];
const UMP_TEXT_COLS = ['seo_noindex_reason', 'canonical_pin_id', 'root_pin_id', 'board_url', 'board_order_modified_at', 'pinner_username', 'origin_creator_username'];
const UMP_BOOL_COLS = ['is_carousel', 'has_ai_disclosure'];

export function mergeDuplicateMasterRow(existing, p, ctx, h) {
  const { pid, destUrl, cleanDomain, domainRaw, cleanAccount, boardId, boardName, boardSlug } = ctx;
  const richMeta = buildRichPinMetadataPayload(p, existing.metadata || {});
  const createdAtIso = h.safeParseIsoTimestamp(p.created_at_pinterest || p.created_at) || existing.created_at_pinterest;
  const canon = h.extractCanonicalUmpFields(p, richMeta, { pinId: pid, createdAtIso, existingIsRepin: existing.is_repin, destUrl, cleanDomain });
  const effSaves = p.has_explicit_saves !== undefined ? p.has_explicit_saves : (p.is_hydrated === false ? false : undefined);
  const srcTag = String(p._source || p.resource || '');
  const isPidgetsRepin = p._repin_source === 'pidgets';
  const isUnhydratedRepinSrc = Boolean(p._repin_unhydrated === true || UNHYDRATED_GRID_REPIN_RESOURCES.has(srcTag));
  let effRepins = p.has_explicit_repins !== undefined ? p.has_explicit_repins : (p.is_hydrated === false ? false : undefined);
  if (!isPidgetsRepin && isUnhydratedRepinSrc) effRepins = false;
  const incomingDeleted = typeof h.isConfirmedDeletedPin === 'function' ? h.isConfirmedDeletedPin(p, richMeta) : Boolean(p.is_deleted === true);
  const existingDeleted = typeof h.isConfirmedDeletedPin === 'function' ? h.isConfirmedDeletedPin(existing, existing.metadata || {}) : Boolean(existing.metadata?.is_deleted === true);
  const mergedDeleted = Boolean(incomingDeleted || existingDeleted);
  const incomingSaves = incomingDeleted ? null : h.parseStrictNonNegMetric(p.save_count ?? p.saves, effSaves);
  const incomingRepins = incomingDeleted ? null : h.parseStrictNonNegMetric(p.repin_count ?? p.repins, effRepins);
  const incomingExplicitRepins = Boolean(
    incomingRepins !== null && (incomingRepins > 0 || isPidgetsRepin || (!isUnhydratedRepinSrc && effRepins !== false))
  );
  const incomingCached = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
  const incomingWasLive = incomingDeleted
    ? false
    : (p.was_live_scraped !== undefined ? Boolean(p.was_live_scraped) && incomingSaves !== null : Boolean(!incomingCached && incomingSaves !== null));

  if (!mergedDeleted && incomingSaves !== null) existing.save_count = maxMetric(existing.save_count, incomingSaves);
  if (!mergedDeleted && incomingRepins !== null && (incomingRepins > 0 || incomingExplicitRepins)) {
    existing.repin_count = maxMetric(existing.repin_count, incomingRepins);
    existing.has_explicit_repins = Boolean(existing.has_explicit_repins || incomingExplicitRepins);
  }
  for (const [k, alt] of [['comment_count', 'comments'], ['share_count', 'shares']]) {
    const val = h.parseStrictNonNegMetric(p[k] ?? p[alt]);
    if (val !== null) existing[k] = maxMetric(existing[k], val);
  }
  const incReact = h.resolveReactionCount(p, richMeta);
  if (incReact !== null) existing.reaction_count = maxMetric(existing.reaction_count, incReact);

  const incSaveVel = h.parseStrictFiniteMetric(p.daily_save_velocity);
  const incVel = h.parseStrictFiniteMetric(p.velocity);
  if (incSaveVel !== null) existing.daily_save_velocity = maxMetric(existing.daily_save_velocity, incSaveVel);
  else if (existing.save_count !== null && incVel !== null && incVel > 0) existing.daily_save_velocity = maxMetric(existing.daily_save_velocity, incVel);
  const incRepinVel = h.parseStrictFiniteMetric(p.daily_repin_velocity);
  if (incRepinVel !== null) existing.daily_repin_velocity = maxMetric(existing.daily_repin_velocity, incRepinVel);
  for (const dk of GAIN_COLS) {
    const parsedDk = h.parseStrictBigIntMetric(p[dk], { nonNegative: NON_NEG_GAINS.has(dk) });
    if (parsedDk !== null) existing[dk] = maxMetric(existing[dk], parsedDk);
  }

  if (mergedDeleted) {
    existing.save_count = null;
    existing.repin_count = null;
    existing.daily_save_velocity = null;
    existing.daily_repin_velocity = null;
    existing.delta_saves_24h = null;
    existing.delta_repins_24h = null;
    existing.was_live_scraped = false;
    existing.is_cached_carryover = false;
  } else {
    existing.is_hydrated = Boolean(existing.is_hydrated || incomingSaves !== null || p.is_hydrated === true);
    existing.was_live_scraped = Boolean(existing.was_live_scraped || incomingWasLive) && existing.save_count !== null;
    existing.is_cached_carryover = Boolean(existing.is_cached_carryover && incomingCached && !existing.was_live_scraped);
  }

  const incTitleInfo = extractAuthenticPinTitle({ ...p, pin_id: pid, destination_url: destUrl || existing.destination_url, metadata: richMeta });
  const existingTier = Number(existing.title_tier || 0);
  if (incTitleInfo.title && (incTitleInfo.title_tier > existingTier || !existing.title || isSyntheticGarbageTitle(existing.title, pid))) {
    existing.title = incTitleInfo.title;
    existing.title_tier = incTitleInfo.title_tier;
  }
  const incDesc = decodeHtmlEntities(toSafePrimitiveString(p.description)).trim();
  if (!existing.description && incDesc) existing.description = incDesc;
  const incAlt = decodeHtmlEntities(toSafePrimitiveString(p.alt_text)).trim();
  if (!existing.alt_text && incAlt) existing.alt_text = incAlt;
  const incImage = toSafePrimitiveString(p.image_url || p.imageUrl).trim();
  for (const [k, v] of [['image_url', incImage], ['destination_url', destUrl], ['board_id', boardId], ['board_name', boardName], ['board_slug', boardSlug]]) {
    if (!existing[k] && v) existing[k] = v;
  }
  const safeCleanDomain = cleanDomain && !isOrganicLinklessDomain(cleanDomain) ? cleanDomain : null;
  const safeDomain = safeCleanDomain || (domainRaw && !isOrganicLinklessDomain(domainRaw) ? domainRaw : null);
  if ((!existing.clean_domain || isOrganicLinklessDomain(existing.clean_domain)) && safeCleanDomain) existing.clean_domain = safeCleanDomain;
  if ((!existing.domain || isOrganicLinklessDomain(existing.domain)) && safeDomain) existing.domain = safeDomain;
  const mergedIsRepin = Boolean(existing.is_repin || canon.is_repin);
  const incHandle = h.cleanHandle(p.creator_username || p.account_username || cleanAccount);
  const mergedOrigin = existing.origin_creator_username || canon.origin_creator_username || null;
  if (mergedIsRepin) {
    existing.pinner_username = existing.pinner_username || canon.pinner_username || incHandle || existing.creator_username || null;
    existing.creator_username = mergedOrigin;
  } else if (!existing.creator_username && incHandle) {
    existing.creator_username = incHandle;
  }
  const incColor = toSafePrimitiveString(p.dominant_color || p.dominantColor).trim();
  if ((!existing.dominant_color || existing.dominant_color === '#888888') && incColor) existing.dominant_color = incColor;
  const incAnns = h.extractVisualAnnotations(p);
  if (incAnns.length > 0) existing.visual_annotations = sanitizeVisualAnnotations([...(Array.isArray(existing.visual_annotations) ? existing.visual_annotations : []), ...incAnns], { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  if (!existing.created_at_pinterest && (p.created_at_pinterest || p.created_at)) existing.created_at_pinterest = h.safeParseIsoTimestamp(p.created_at_pinterest || p.created_at);
  const incSig = extractImageSignature(p, incImage) || extractImageSignature(richMeta);
  if (!existing.image_signature && incSig) existing.image_signature = incSig;

  existing.is_repin = Boolean(existing.is_repin || canon.is_repin);
  if (existing.is_repin && existing.root_pin_id === pid) existing.root_pin_id = canon.root_pin_id && canon.root_pin_id !== pid ? canon.root_pin_id : null;
  existing.root_age_verified = existing.is_repin
    ? Boolean((existing.root_age_verified && existing.root_pin_id && existing.root_pin_id !== pid) || canon.root_age_verified)
    : Boolean(existing.root_age_verified || canon.root_age_verified);
  for (const boolCol of UMP_BOOL_COLS) existing[boolCol] = Boolean(existing[boolCol] || canon[boolCol]);
  existing.is_linkless = deriveIsLinkless({
    domain: existing.clean_domain || existing.domain,
    destination_url: existing.destination_url
  });
  if ((!existing.upload_provenance || existing.upload_provenance === 'UNKNOWN') && canon.upload_provenance && canon.upload_provenance !== 'UNKNOWN') existing.upload_provenance = canon.upload_provenance;
  for (const textCol of UMP_TEXT_COLS) if (!existing[textCol] && canon[textCol]) existing[textCol] = canon[textCol];
  const rawIncomingMethod = toSafePrimitiveString(p.creation_method || p.method).trim();
  const incomingMethod = (rawIncomingMethod.toLowerCase() === 'idea_pin' && !isTrueIdeaPin({ ...p, destination_url: destUrl || existing.destination_url, domain: cleanDomain || existing.clean_domain, is_linkless: existing.is_linkless }))
    ? 'pinterest_platform'
    : rawIncomingMethod;
  if ((!existing.creation_method || existing.creation_method === 'pinterest_platform' || existing.creation_method === 'unhydrated_stub')
    && incomingMethod && incomingMethod.toLowerCase() !== 'unhydrated_stub') {
    existing.creation_method = incomingMethod;
  }
  existing.is_product = Boolean(existing.is_product || p.is_product || richMeta.is_product);
  existing.is_video = Boolean(existing.is_video || p.is_video || richMeta.is_video);
  existing.metadata = {
    ...richMeta,
    ...(mergedDeleted ? {
      is_deleted: true,
      deleted_status: 'archived_404',
      deleted_at: h.safeParseIsoTimestamp(p.deleted_at || p.metadata?.deleted_at || richMeta.deleted_at || existing.metadata?.deleted_at) || new Date().toISOString()
    } : {}),
    ...(Number(existing.title_tier || 0) > 0 ? { title_tier: Number(existing.title_tier) } : {})
  };
}

export function mergeSerpPositionRow(serpPositionDedupMap, p, { pid, kwId, wid }) {
  const workspaceId = Number.isInteger(Number(wid)) && Number(wid) > 0 ? Number(wid) : null;
  if (!workspaceId) return;
  const rankNum = primNum(p.rank_position);
  const guestRankNum = primNum(p.guest_rank_position);
  const lastKnownNum = primNum(p.last_known_rank);
  const lastKnownGuestNum = primNum(p.last_known_guest_rank);
  const incomingRank = rankNum !== null && rankNum >= 1 ? Math.round(rankNum) : null;
  const incomingGuestRank = guestRankNum !== null && guestRankNum >= 1 ? Math.round(guestRankNum) : null;
  const incomingLastKnown = lastKnownNum !== null && lastKnownNum >= 1 ? Math.round(lastKnownNum) : null;
  const incomingLastKnownGuest = lastKnownGuestNum !== null && lastKnownGuestNum >= 1 ? Math.round(lastKnownGuestNum) : null;
  const rawDisplaced = Boolean(p.is_displaced);
  const effRank = rawDisplaced ? null : incomingRank;
  const effGuestRank = rawDisplaced ? null : incomingGuestRank;
  const effLastKnown = incomingLastKnown ?? (rawDisplaced ? incomingRank : effRank);
  const effLastKnownGuest = incomingLastKnownGuest ?? (rawDisplaced ? incomingGuestRank : effGuestRank);
  const hasHistory = effRank !== null || effLastKnown !== null || effGuestRank !== null || effLastKnownGuest !== null;
  if (!(kwId && kwId > 0 && hasHistory)) return;
  const effDisplaced = effRank === null && effGuestRank === null;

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
      is_displaced: effDisplaced,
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
  const cKey = `${competitorId}:${boardId || ''}:${pid}`;
  if (!competitorBoardDedupMap.has(cKey)) {
    competitorBoardDedupMap.set(cKey, { pin_id: pid, competitor_id: competitorId, board_id: boardId, rank_position: primNum(p.rank_position) });
  }
}
