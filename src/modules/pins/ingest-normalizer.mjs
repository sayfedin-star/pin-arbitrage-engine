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
import { buildRichPinMetadataPayload, stripForbiddenPinMetadataKeys } from '../../domain/pin-intelligence-meta.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { resolveCanonicalDeletedStatus } from './tombstone.mjs';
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
import { clampPgVarchar, stripPgNulAndLoneSurrogates } from '../../domain/pg-payload-guards.mjs';
import { extractAuthenticPinTitle } from '../../domain/pin-title-engine.mjs';
import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';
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
  extractVisualAnnotations,
  resolveCreationMethodForPin,
  extractIncomingMetricSignals,
  mergeSerpPositionRow,
  mergeCompetitorBoardRow
} from './ingest-normalizer-fields.mjs';

export { safeParseIsoTimestamp, extractCanonicalUmpFields };

const maxMetric = (cur, inc) => (cur != null ? Math.max(Number(cur), inc) : inc);
const parsePosInt = (v) => parseStrictPositiveInt(v);

const NON_NEG_GAINS = new Set(['delta_saves_24h', 'delta_repins_24h']);
const GAIN_COLS = ['delta_saves_24h', 'delta_repins_24h', 'gains_5d', 'gains_7d', 'gains_10d', 'gains_15d'];
const UMP_TEXT_COLS = ['seo_noindex_reason', 'board_url', 'board_order_modified_at', 'pinner_username', 'origin_creator_username'];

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
  const authoritativeNotRepin = Boolean(canon.has_explicit_repin_flag && canon.is_repin === false);
  const mergedIsRepin = authoritativeNotRepin
    ? false
    : (existing.has_explicit_repin_flag && existing.is_repin === false && !canon.has_explicit_repin_flag
      ? false
      : Boolean(existing.is_repin || canon.is_repin));
  if (canon.has_explicit_repin_flag) existing.has_explicit_repin_flag = true;
  const incHandle = cleanHandle(p.creator_username || p.account_username || cleanAccount);
  const mergedOrigin = existing.origin_creator_username || canon.origin_creator_username || null;
  if (mergedIsRepin) {
    existing.pinner_username = existing.pinner_username || canon.pinner_username || incHandle || existing.creator_username || null;
    existing.creator_username = mergedOrigin;
  } else {
    const resolvedCreator = incHandle || mergedOrigin || existing.creator_username || existing.pinner_username || null;
    if (resolvedCreator) existing.creator_username = resolvedCreator;
  }
  const incColor = clampPgVarchar(toSafePrimitiveString(p.dominant_color || p.dominantColor), 32, { trim: true });
  if ((!existing.dominant_color || existing.dominant_color === '#888888') && incColor) existing.dominant_color = incColor;
  const incAnns = extractVisualAnnotations(p);
  if ((!Array.isArray(existing.visual_annotations) || existing.visual_annotations.length === 0) && incAnns.length > 0) {
    existing.visual_annotations = sanitizeVisualAnnotations(incAnns, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  }
  if (!existing.created_at_pinterest && (p.created_at_pinterest || p.created_at)) {
    existing.created_at_pinterest = safeParseIsoTimestamp(p.created_at_pinterest || p.created_at);
  }
  const incSig = extractImageSignature(p, incImage) || extractImageSignature(p.metadata);
  if (!existing.image_signature && incSig) existing.image_signature = incSig;

  existing.is_repin = mergedIsRepin;
  existing.root_pin_id = resolveNonSelfRootPinId(existing.root_pin_id, pid) || resolveNonSelfRootPinId(canon.root_pin_id, pid);
  existing.canonical_pin_id = resolveNonSelfRootPinId(existing.canonical_pin_id, pid) || resolveNonSelfRootPinId(canon.canonical_pin_id, pid);
  existing.root_age_verified = existing.is_repin
    ? Boolean((existing.root_age_verified && existing.root_pin_id && existing.root_pin_id !== pid) || canon.root_age_verified)
    : Boolean(existing.root_age_verified || canon.root_age_verified);
  for (const boolCol of ['is_carousel', 'has_ai_disclosure']) existing[boolCol] = Boolean(existing[boolCol] || canon[boolCol]);
  existing.is_linkless = deriveIsLinkless({ domain: existing.clean_domain || existing.domain, destination_url: existing.destination_url });
  if ((!existing.upload_provenance || existing.upload_provenance === 'UNKNOWN') && canon.upload_provenance && canon.upload_provenance !== 'UNKNOWN') {
    existing.upload_provenance = canon.upload_provenance;
  }
  for (const textCol of UMP_TEXT_COLS) if (!existing[textCol] && canon[textCol]) existing[textCol] = canon[textCol];
  const rawIncomingMethod = stripPgNulAndLoneSurrogates(toSafePrimitiveString(p.creation_method || p.method)).trim();
  const incIsIdea = isTrueIdeaPin({ ...p, destination_url: destUrl || existing.destination_url, domain: cleanDomain || existing.clean_domain, is_linkless: existing.is_linkless });
  const incomingMethod = rawIncomingMethod.toLowerCase() === 'idea_pin' && !incIsIdea ? 'pinterest_platform' : rawIncomingMethod;
  if ((!existing.creation_method || existing.creation_method === 'pinterest_platform' || existing.creation_method === 'unhydrated_stub')
    && incomingMethod && incomingMethod.toLowerCase() !== 'unhydrated_stub') {
    existing.creation_method = incomingMethod;
  }
  existing.is_product = Boolean(existing.is_product || p.is_product || p.metadata?.is_product);
  existing.is_video = Boolean(existing.is_video || p.is_video || p.metadata?.is_video || hasValidVideoSignal(p));
  const delStatus = mergedDeleted
    ? resolveCanonicalDeletedStatus(p, { prevStatus: existing.pin_status || existing.metadata?.deleted_status })
    : 'live';
  const delAt = mergedDeleted
    ? (existing.deleted_at || safeParseIsoTimestamp(p.deleted_at || p.metadata?.deleted_at || richMeta.deleted_at || existing.metadata?.deleted_at) || new Date().toISOString())
    : null;
  existing.pin_status = delStatus;
  existing.deleted_at = delAt;
  existing.metadata = stripForbiddenPinMetadataKeys({
    ...richMeta,
    ...(mergedDeleted ? {
      is_deleted: true,
      deleted_status: delStatus,
      deleted_at: delAt
    } : {}),
    ...(Number(existing.title_tier || 0) > 0 ? { title_tier: Number(existing.title_tier) } : {})
  });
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
  const rawColor = clampPgVarchar(toSafePrimitiveString(p.dominant_color || p.dominantColor), 32, { trim: true });
  const titleInfo = extractAuthenticPinTitle({ ...p, pin_id: pid, destination_url: destUrl || p.destination_url || p.link, metadata: richMeta });
  const formatProbe = { ...p, destination_url: destUrl, domain: cleanDomain, clean_domain: cleanDomain, is_linkless: canon.is_linkless, is_carousel: canon.is_carousel, metadata: richMeta };
  const isVideo = hasValidVideoSignal(formatProbe);
  const isIdea = isTrueIdeaPin(formatProbe);
  const rawCanonMethod = normalizeCanonicalCreationMethod(
    p.creation_method || p.method || p.metadata?.creation_method || p.metadata?.method,
    { isHydrated: true }
  ) || 'pinterest_platform';
  const resolvedCreationMethod = stripPgNulAndLoneSurrogates(resolveCreationMethodForPin(rawCanonMethod, isIdea, isVideo)).trim() || 'pinterest_platform';
  const scrubbedMetaFmt = (!isIdea && toSafePrimitiveString(richMeta.format).trim().toUpperCase() === 'IDEA PIN')
    ? resolveCanonicalPinFormat({ ...formatProbe, is_video: isVideo, is_idea_pin: false })
    : null;
  const normalizedOfficialUser = extractNormalizedDomainOfficialUser(p, richMeta);
  const initialDeletedStatus = sig.isDeleted ? resolveCanonicalDeletedStatus(p, { fallback: 'archived_404' }) : 'live';
  const initialDeletedAt = sig.isDeleted
    ? (safeParseIsoTimestamp(p.deleted_at || p.metadata?.deleted_at || richMeta.deleted_at) || new Date().toISOString())
    : null;
  const enrichedMeta = stripForbiddenPinMetadataKeys({
    ...richMeta,
    ...(normalizedOfficialUser ? { domain_official_user: normalizedOfficialUser } : {}),
    ...(p.deep_dna_checked_at && !richMeta.deep_dna_checked_at ? { deep_dna_checked_at: p.deep_dna_checked_at } : {}),
    ...(p.empty_annotation_retried_at && !richMeta.empty_annotation_retried_at ? { empty_annotation_retried_at: p.empty_annotation_retried_at } : {}),
    ...(sig.isDeleted
      ? buildCanonicalTombstoneMetadata({}, initialDeletedAt, { deletedStatus: initialDeletedStatus })
      : {}),
    ...(titleInfo.title_tier > 0 ? { title_tier: titleInfo.title_tier } : {}),
    ...(titleInfo.auto_alt_text && !richMeta.auto_alt_text ? { auto_alt_text: titleInfo.auto_alt_text } : {}),
    ...(scrubbedMetaFmt ? { format: scrubbedMetaFmt } : {}),
    ...(isIdea ? { is_idea_pin: true } : {})
  });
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
    is_product: Boolean(p.is_product ?? p.metadata?.is_product),
    is_video: isVideo,
    creation_method: resolvedCreationMethod,
    image_signature: extractImageSignature(p, imageUrl) || extractImageSignature(p.metadata) || null,
    ...canon,
    pinner_username: resolvedPinnerUsername,
    first_discovered_pillar: pillar,
    was_live_scraped: sig.wasLiveScraped,
    is_cached_carryover: sig.isCachedCarryover,
    pin_status: initialDeletedStatus,
    deleted_at: initialDeletedAt,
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
  const pillar = clampPgVarchar(toSafePrimitiveString(options.pillar || (options.competitor_id ? 'creator' : 'keyword')), 32, { trim: true }) || 'keyword';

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
    const cleanDomain = clampPgVarchar(resolveExternalCleanDomain([p.domain, p.link_domain, p.clean_domain], destUrl), 256, { trim: true });
    const domainRaw = cleanDomain || null;

    const boardId = clampPgVarchar(toSafePrimitiveString(p.board_id || options.board_id), 64, { trim: true }) || null;
    const boardName = stripPgNulAndLoneSurrogates(decodeHtmlEntities(toSafePrimitiveString(p.board_name || p.boardName))).trim() || null;
    const rawBoardSlug = toSafePrimitiveString(p.board_slug).trim()
      || (boardName ? boardName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : '');
    const boardSlug = clampPgVarchar(rawBoardSlug, 256, { trim: true }) || null;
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
