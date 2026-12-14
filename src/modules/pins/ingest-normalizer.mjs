/**
 * src/modules/pins/ingest-normalizer.mjs
 *
 * Layer L3 Pure Batch Normalization & Monotonic Deduplication for Universal Master Pins.
 * Extracts all canonical 13 UMP columns, deduplicates master/SERP/competitor rows
 * monotonically, and enforces strict numeric Snowflake Pin IDs before DB writes.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { buildCanonicalTombstoneMetadata } from '../../lib/live-pin-sql.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  isSyntheticGarbageTitle,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence-titles.mjs';
import { buildRichPinMetadataPayload } from '../../domain/pin-intelligence-meta.mjs';
import {
  qualifyPin,
  decodeHtmlEntities,
  toSafePrimitiveString,
  normalizeCanonicalCreationMethod,
  extractImageSignature,
  deriveIsLinkless,
  isOrganicLinklessDomain
} from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';
import { extractAuthenticPinTitle } from '../../domain/pin-title-engine.mjs';
import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';
import { UNHYDRATED_GRID_REPIN_RESOURCES } from '../../core/pinterest/pin-formatter-helpers.mjs';
import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from '../../domain/pin-format.mjs';
import {
  parseStrictNonNegMetric,
  parseStrictFiniteMetric,
  parseStrictBigIntMetric,
  safeParseIsoTimestamp,
  cleanHandle,
  resolveExternalCleanDomain,
  extractCanonicalUmpFields,
  resolveReactionCount,
  isConfirmedDeletedPin,
  extractNormalizedDomainOfficialUser,
  extractVisualAnnotations
} from './ingest-normalizer-fields.mjs';

export { safeParseIsoTimestamp, extractCanonicalUmpFields };

const maxMetric = (cur, inc) => (cur != null ? Math.max(Number(cur), inc) : inc);
const primNum = (v) => ((typeof v === 'number' || typeof v === 'string') && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const parsePosInt = (v) => parseStrictPositiveInt(v);

const NON_NEG_GAINS = new Set(['delta_saves_24h', 'delta_repins_24h']);
const GAIN_COLS = ['delta_saves_24h', 'delta_repins_24h', 'gains_5d', 'gains_7d', 'gains_10d', 'gains_15d'];
const UMP_TEXT_COLS = ['seo_noindex_reason', 'canonical_pin_id', 'root_pin_id', 'board_url', 'board_order_modified_at', 'pinner_username', 'origin_creator_username'];
function resolveCreationMethodForPin(rawMethod, isIdea, isVideo) {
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
function extractIncomingMetricSignals(p, richMeta) {
  const effSaves = p.has_explicit_saves !== undefined ? p.has_explicit_saves : (p.is_hydrated === false ? false : undefined);
  const srcTag = String(p._source || p.resource || '');
  const isPidgetsRepin = p._repin_source === 'pidgets';
  const isUnhydratedRepinSrc = Boolean(p._repin_unhydrated === true || UNHYDRATED_GRID_REPIN_RESOURCES.has(srcTag));
  let effRepins = p.has_explicit_repins !== undefined ? p.has_explicit_repins : (p.is_hydrated === false ? false : undefined);
  if (!isPidgetsRepin && isUnhydratedRepinSrc) effRepins = false;

  const isDeleted = isConfirmedDeletedPin(p, richMeta);
  const saveCount = isDeleted ? null : parseStrictNonNegMetric(p.save_count ?? p.saves, effSaves);
  const repinCount = isDeleted ? null : parseStrictNonNegMetric(p.repin_count ?? p.repins, effRepins);
  const hasExplicitRepins = Boolean(
    repinCount !== null && (repinCount > 0 || isPidgetsRepin || (!isUnhydratedRepinSrc && effRepins !== false))
  );
  const isCachedCarryover = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
  const wasLiveScraped = isDeleted
    ? false
    : (p.was_live_scraped !== undefined
      ? Boolean(p.was_live_scraped) && saveCount !== null
      : Boolean(!isCachedCarryover && saveCount !== null));

  return { isDeleted, saveCount, repinCount, hasExplicitRepins, isCachedCarryover, wasLiveScraped };
}

function mergeDuplicateMasterRow(existing, p, ctx) {
  const { pid, destUrl, cleanDomain, domainRaw, cleanAccount, boardId, boardName, boardSlug } = ctx;
  const richMeta = buildRichPinMetadataPayload(p, existing.metadata || {});
  const createdAtIso = safeParseIsoTimestamp(p.created_at_pinterest || p.created_at) || existing.created_at_pinterest;
  const canon = extractCanonicalUmpFields(p, richMeta, { pinId: pid, createdAtIso, existingIsRepin: existing.is_repin, destUrl, cleanDomain });
  const sig = extractIncomingMetricSignals(p, richMeta);
  const existingDeleted = isConfirmedDeletedPin(existing, existing.metadata || {});
  const mergedDeleted = Boolean(sig.isDeleted || existingDeleted);

  if (!mergedDeleted && sig.saveCount !== null) existing.save_count = maxMetric(existing.save_count, sig.saveCount);
  if (!mergedDeleted && sig.repinCount !== null && (sig.repinCount > 0 || sig.hasExplicitRepins)) {
    existing.repin_count = maxMetric(existing.repin_count, sig.repinCount);
    existing.has_explicit_repins = Boolean(existing.has_explicit_repins || sig.hasExplicitRepins);
  }
  for (const [k, alt] of [['comment_count', 'comments'], ['share_count', 'shares']]) {
    const val = parseStrictNonNegMetric(p[k] ?? p[alt]);
    if (val !== null) existing[k] = maxMetric(existing[k], val);
  }
  const incReact = resolveReactionCount(p, richMeta);
  if (incReact !== null) existing.reaction_count = maxMetric(existing.reaction_count, incReact);

  const incSaveVel = parseStrictFiniteMetric(p.daily_save_velocity);
  const incVel = parseStrictFiniteMetric(p.velocity);
  if (incSaveVel !== null) existing.daily_save_velocity = maxMetric(existing.daily_save_velocity, incSaveVel);
  else if (existing.save_count !== null && incVel !== null && incVel > 0) existing.daily_save_velocity = maxMetric(existing.daily_save_velocity, incVel);
  const incRepinVel = parseStrictFiniteMetric(p.daily_repin_velocity);
  if (incRepinVel !== null) existing.daily_repin_velocity = maxMetric(existing.daily_repin_velocity, incRepinVel);
  for (const dk of GAIN_COLS) {
    const parsedDk = parseStrictBigIntMetric(p[dk], { nonNegative: NON_NEG_GAINS.has(dk) });
    if (parsedDk !== null) existing[dk] = maxMetric(existing[dk], parsedDk);
  }

  if (mergedDeleted) {
    existing.save_count = existing.repin_count = existing.daily_save_velocity = existing.daily_repin_velocity = null;
    for (const dk of GAIN_COLS) existing[dk] = null;
    existing.was_live_scraped = existing.is_cached_carryover = false;
  } else {
    existing.is_hydrated = Boolean(existing.is_hydrated || sig.saveCount !== null || p.is_hydrated === true);
    existing.was_live_scraped = Boolean(existing.was_live_scraped || sig.wasLiveScraped) && existing.save_count !== null;
    existing.is_cached_carryover = Boolean(existing.is_cached_carryover && sig.isCachedCarryover && !existing.was_live_scraped);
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
  const incHandle = cleanHandle(p.creator_username || p.account_username || cleanAccount);
  const mergedOrigin = existing.origin_creator_username || canon.origin_creator_username || null;
  if (mergedIsRepin) {
    existing.pinner_username = existing.pinner_username || canon.pinner_username || incHandle || existing.creator_username || null;
    existing.creator_username = mergedOrigin;
  } else if (!existing.creator_username && incHandle) {
    existing.creator_username = incHandle;
  }
  const incColor = toSafePrimitiveString(p.dominant_color || p.dominantColor).trim();
  if ((!existing.dominant_color || existing.dominant_color === '#888888') && incColor) existing.dominant_color = incColor;
  const incAnns = extractVisualAnnotations(p);
  if (incAnns.length > 0) {
    existing.visual_annotations = sanitizeVisualAnnotations(
      [...(Array.isArray(existing.visual_annotations) ? existing.visual_annotations : []), ...incAnns],
      { maxItems: MAX_VISUAL_ANNOTATION_TAGS }
    );
  }
  if (!existing.created_at_pinterest && (p.created_at_pinterest || p.created_at)) {
    existing.created_at_pinterest = safeParseIsoTimestamp(p.created_at_pinterest || p.created_at);
  }
  const incSig = extractImageSignature(p, incImage) || extractImageSignature(richMeta);
  if (!existing.image_signature && incSig) existing.image_signature = incSig;

  existing.is_repin = mergedIsRepin;
  if (existing.is_repin && existing.root_pin_id === pid) existing.root_pin_id = canon.root_pin_id && canon.root_pin_id !== pid ? canon.root_pin_id : null;
  existing.root_age_verified = existing.is_repin
    ? Boolean((existing.root_age_verified && existing.root_pin_id && existing.root_pin_id !== pid) || canon.root_age_verified)
    : Boolean(existing.root_age_verified || canon.root_age_verified);
  for (const boolCol of ['is_carousel', 'has_ai_disclosure']) existing[boolCol] = Boolean(existing[boolCol] || canon[boolCol]);
  existing.is_linkless = deriveIsLinkless({ domain: existing.clean_domain || existing.domain, destination_url: existing.destination_url });
  if ((!existing.upload_provenance || existing.upload_provenance === 'UNKNOWN') && canon.upload_provenance && canon.upload_provenance !== 'UNKNOWN') {
    existing.upload_provenance = canon.upload_provenance;
  }
  for (const textCol of UMP_TEXT_COLS) if (!existing[textCol] && canon[textCol]) existing[textCol] = canon[textCol];
  const rawIncomingMethod = toSafePrimitiveString(p.creation_method || p.method).trim();
  const incIsIdea = isTrueIdeaPin({ ...p, destination_url: destUrl || existing.destination_url, domain: cleanDomain || existing.clean_domain, is_linkless: existing.is_linkless });
  const incomingMethod = rawIncomingMethod.toLowerCase() === 'idea_pin' && !incIsIdea ? 'pinterest_platform' : rawIncomingMethod;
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
      deleted_at: safeParseIsoTimestamp(p.deleted_at || p.metadata?.deleted_at || richMeta.deleted_at || existing.metadata?.deleted_at) || new Date().toISOString()
    } : {}),
    ...(Number(existing.title_tier || 0) > 0 ? { title_tier: Number(existing.title_tier) } : {})
  };
}

function mergeSerpPositionRow(serpPositionDedupMap, p, { pid, kwId, wid }) {
  const workspaceId = parsePosInt(wid);
  if (!workspaceId) return;
  const posRank = (v) => { const n = primNum(v); return n !== null && n >= 1 ? Math.round(n) : null; };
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

function mergeCompetitorBoardRow(competitorBoardDedupMap, p, { pid, competitorId, boardId }) {
  if (!(competitorId && competitorId > 0)) return;
  const cKey = `${competitorId}:${boardId || ''}:${pid}`;
  if (!competitorBoardDedupMap.has(cKey)) {
    competitorBoardDedupMap.set(cKey, { pin_id: pid, competitor_id: competitorId, board_id: boardId, rank_position: primNum(p.rank_position) });
  }
}

function buildInitialMasterRow(p, { pid, destUrl, cleanDomain, cleanAccount, boardId, boardName, boardSlug, pillar }) {
  const richMeta = buildRichPinMetadataPayload(p);
  const createdAtIso = safeParseIsoTimestamp(p.created_at_pinterest || p.created_at);
  const canon = extractCanonicalUmpFields(p, richMeta, { pinId: pid, createdAtIso, destUrl, cleanDomain });
  const sig = extractIncomingMetricSignals(p, richMeta);
  const isHydrated = sig.isDeleted ? false : Boolean(p.is_hydrated === true || (sig.saveCount !== null && Number.isFinite(sig.saveCount)));
  const velNum = parseStrictFiniteMetric(p.velocity);
  const rawCreatorHandle = cleanHandle(p.creator_username || p.account_username || cleanAccount);
  const creatorUsername = canon.is_repin ? (canon.origin_creator_username || null) : rawCreatorHandle;
  const resolvedPinnerUsername = canon.pinner_username || (canon.is_repin ? rawCreatorHandle : null);
  const rawColor = toSafePrimitiveString(p.dominant_color || p.dominantColor).trim();
  const titleInfo = extractAuthenticPinTitle({ ...p, pin_id: pid, destination_url: destUrl || p.destination_url || p.link, metadata: richMeta });
  const formatProbe = { ...p, destination_url: destUrl, domain: cleanDomain, clean_domain: cleanDomain, is_linkless: canon.is_linkless, is_carousel: canon.is_carousel, metadata: richMeta };
  const isVideo = hasValidVideoSignal(formatProbe);
  const isIdea = isTrueIdeaPin(formatProbe);
  const rawCanonMethod = normalizeCanonicalCreationMethod(p.creation_method || richMeta.creation_method, { isHydrated: true }) || 'pinterest_platform';
  const resolvedCreationMethod = resolveCreationMethodForPin(rawCanonMethod, isIdea, isVideo);
  const scrubbedMetaFmt = (!isIdea && toSafePrimitiveString(richMeta.format).trim().toUpperCase() === 'IDEA PIN')
    ? resolveCanonicalPinFormat({ ...formatProbe, is_video: isVideo, is_idea_pin: false })
    : null;
  const normalizedOfficialUser = extractNormalizedDomainOfficialUser(p, richMeta);
  const enrichedMeta = {
    ...richMeta,
    ...(normalizedOfficialUser ? { domain_official_user: normalizedOfficialUser } : {}),
    ...(p.deep_dna_checked_at && !richMeta.deep_dna_checked_at ? { deep_dna_checked_at: p.deep_dna_checked_at } : {}),
    ...(p.empty_annotation_retried_at && !richMeta.empty_annotation_retried_at ? { empty_annotation_retried_at: p.empty_annotation_retried_at } : {}),
    ...(sig.isDeleted
      ? buildCanonicalTombstoneMetadata({}, safeParseIsoTimestamp(p.deleted_at || p.metadata?.deleted_at || richMeta.deleted_at) || new Date().toISOString())
      : {}),
    ...(titleInfo.title_tier > 0 ? { title_tier: titleInfo.title_tier } : {}),
    ...(titleInfo.auto_alt_text && !richMeta.auto_alt_text ? { auto_alt_text: titleInfo.auto_alt_text } : {}),
    ...(resolvedCreationMethod !== rawCanonMethod ? { creation_method: resolvedCreationMethod, method: resolvedCreationMethod } : {}),
    ...(scrubbedMetaFmt ? { format: scrubbedMetaFmt } : {}),
    ...(isIdea ? { is_idea_pin: true } : {})
  };
  if (!isIdea) delete enrichedMeta.is_idea_pin;
  if (!normalizedOfficialUser) delete enrichedMeta.domain_official_user;

  const imageUrl = toSafePrimitiveString(p.image_url || p.imageUrl).trim();
  const explicitSaveVel = parseStrictFiniteMetric(p.daily_save_velocity);
  const nullGains = { delta_saves_24h: null, delta_repins_24h: null, gains_5d: null, gains_7d: null, gains_10d: null, gains_15d: null };
  const parsedGains = sig.isDeleted
    ? nullGains
    : Object.fromEntries(GAIN_COLS.map((k) => [k, parseStrictBigIntMetric(p[k], { nonNegative: NON_NEG_GAINS.has(k) })]));
  return {
    pin_id: pid,
    creator_username: creatorUsername,
    board_id: boardId,
    board_name: boardName,
    board_slug: boardSlug,
    title: titleInfo.title || '',
    title_tier: titleInfo.title_tier,
    domain: cleanDomain || null,
    clean_domain: cleanDomain || null,
    destination_url: destUrl || null,
    image_url: imageUrl,
    description: decodeHtmlEntities(toSafePrimitiveString(p.description)).trim(),
    alt_text: decodeHtmlEntities(toSafePrimitiveString(p.alt_text)).trim(),
    dominant_color: (!rawColor || rawColor.toLowerCase() === '#888888') ? null : rawColor,
    visual_annotations: extractVisualAnnotations(p),
    created_at_pinterest: createdAtIso,
    save_count: sig.saveCount,
    repin_count: sig.repinCount,
    has_explicit_repins: sig.hasExplicitRepins,
    comment_count: parseStrictNonNegMetric(p.comment_count ?? p.comments),
    share_count: parseStrictNonNegMetric(p.share_count ?? p.shares),
    reaction_count: resolveReactionCount(p, richMeta),
    is_hydrated: isHydrated,
    daily_save_velocity: sig.isDeleted
      ? null
      : ((sig.saveCount !== null && explicitSaveVel !== null)
        ? explicitSaveVel
        : ((sig.saveCount !== null && velNum !== null && velNum > 0) ? velNum : null)),
    daily_repin_velocity: sig.isDeleted ? null : (sig.repinCount !== null ? parseStrictFiniteMetric(p.daily_repin_velocity) : null),
    ...parsedGains,
    is_product: Boolean(p.is_product || richMeta.is_product),
    is_video: isVideo,
    creation_method: resolvedCreationMethod,
    image_signature: extractImageSignature(p, imageUrl) || extractImageSignature(richMeta) || null,
    ...canon,
    pinner_username: resolvedPinnerUsername,
    first_discovered_pillar: pillar,
    was_live_scraped: sig.wasLiveScraped,
    is_cached_carryover: sig.isCachedCarryover,
    metadata: enrichedMeta
  };
}

/**
 * Prepares deduplicated, deterministically sorted ingestion payloads for
 * `universal_master_pins`, `keyword_serp_positions`, and `competitor_board_pins`.
 */
export function prepareBatchIngestionPayload(pins = [], accountUsernameOrOptions = {}, maybeOptions = {}) {
  const isSecondObj = maybeOptions && typeof maybeOptions === 'object' && Object.keys(maybeOptions).length > 0;
  const options = typeof accountUsernameOrOptions === 'string'
    ? (maybeOptions || {})
    : (isSecondObj ? maybeOptions : ((accountUsernameOrOptions && typeof accountUsernameOrOptions === 'object') ? accountUsernameOrOptions : {}));
  const accountUsername = typeof accountUsernameOrOptions === 'string'
    ? accountUsernameOrOptions
    : (isSecondObj
      ? (typeof options.accountUsername === 'string' ? options.accountUsername : (typeof options.creator_username === 'string' ? options.creator_username : null))
      : (options.accountUsername || options.creator_username || null));

  const cleanAccount = cleanHandle(accountUsername);
  const pillar = toSafePrimitiveString(options.pillar || (options.competitor_id ? 'creator' : 'keyword')).trim() || 'keyword';

  let filteredCount = 0;
  const masterPinDedupMap = new Map();
  const serpPositionDedupMap = new Map();
  const competitorBoardDedupMap = new Map();

  for (const p of pins) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    // [INVARIANT: STRICT-NUMERIC-SNOWFLAKE-PIN-ID] Reject obfuscated e1_* or non-numeric pin IDs at the DB gateway
    const pid = extractCanonicalNumericPinId(p);
    if (!pid) continue;

    if (options.filterQualified === true) {
      const qRes = qualifyPin(p, options.rules);
      if (!(typeof qRes === 'boolean' ? qRes : Boolean(qRes?.qualified))) {
        filteredCount++;
        continue;
      }
    }

    const rawDestUrl = toSafePrimitiveString(p.destination_url || p.link).trim();
    const destUrl = rawDestUrl ? (sanitizeDestinationUrl(rawDestUrl) || null) : null;
    const cleanDomain = resolveExternalCleanDomain([p.domain, p.link_domain, p.clean_domain], destUrl);
    const domainRaw = cleanDomain || null;

    const boardId = toSafePrimitiveString(p.board_id || options.board_id).trim() || null;
    const boardName = decodeHtmlEntities(toSafePrimitiveString(p.board_name || p.boardName)).trim() || null;
    const boardSlug = toSafePrimitiveString(p.board_slug).trim()
      || (boardName ? boardName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : null);
    const competitorId = parsePosInt(p.competitor_id) ?? parsePosInt(options.competitor_id);
    const kwId = parsePosInt(p.keyword_id);

    if (!masterPinDedupMap.has(pid)) {
      masterPinDedupMap.set(pid, buildInitialMasterRow(p, {
        pid, destUrl, cleanDomain, cleanAccount, boardId, boardName, boardSlug, pillar
      }));
    } else {
      const existingRow = masterPinDedupMap.get(pid);
      const prevOfficial = extractNormalizedDomainOfficialUser(existingRow, existingRow?.metadata);
      mergeDuplicateMasterRow(existingRow, p, {
        pid, destUrl, cleanDomain, domainRaw, cleanAccount, boardId, boardName, boardSlug
      });
      if (existingRow?.metadata && typeof existingRow.metadata === 'object') {
        const mergedOfficial = extractNormalizedDomainOfficialUser(p, existingRow.metadata) || prevOfficial;
        if (mergedOfficial) existingRow.metadata.domain_official_user = mergedOfficial;
        else delete existingRow.metadata.domain_official_user;
      }
    }

    const serpWorkspaceId = parsePosInt(p.workspace_id) ?? parsePosInt(options.workspaceId ?? options.workspace_id);
    if (serpWorkspaceId) {
      const serpPin = isConfirmedDeletedPin(p, p?.metadata) ? { ...p, is_displaced: true } : p;
      mergeSerpPositionRow(serpPositionDedupMap, serpPin, { pid, kwId, wid: serpWorkspaceId });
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
