/**
 * src/modules/pins/ingest-normalizer.mjs
 *
 * Layer L3 Pure Batch Normalization & Deduplication for Universal Master Pins (`< 240 LOC`).
 * Extracts all canonical 13 UMP columns, deduplicates master/SERP/competitor rows
 * monotonically, and enforces strict numeric Snowflake Pin IDs before DB writes.
 */

import { buildCanonicalTombstoneMetadata } from '../../lib/live-pin-sql.mjs';
import { buildRichPinMetadataPayload } from '../../domain/pin-intelligence.mjs';
import {
  qualifyPin,
  decodeHtmlEntities,
  toSafePrimitiveString,
  normalizeCanonicalCreationMethod,
  extractImageSignature
} from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';
import { extractAuthenticPinTitle } from '../../domain/pin-title-engine.mjs';
import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';
import { UNHYDRATED_GRID_REPIN_RESOURCES } from '../../core/pinterest/pin-formatter-helpers.mjs';
import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from '../../domain/pin-format.mjs';
import {
  mergeDuplicateMasterRow,
  mergeSerpPositionRow,
  mergeCompetitorBoardRow
} from './ingest-dedup-helpers.mjs';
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

const DEDUP_HELPERS = {
  safeParseIsoTimestamp,
  extractCanonicalUmpFields,
  parseStrictNonNegMetric,
  parseStrictFiniteMetric,
  parseStrictBigIntMetric,
  resolveReactionCount,
  cleanHandle,
  isConfirmedDeletedPin,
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
      const isDeleted = isConfirmedDeletedPin(p, richMeta);
      const rawSaveCount = parseStrictNonNegMetric(p.save_count ?? p.saves, effExplicitSaves);
      const saveCount = isDeleted ? null : rawSaveCount;
      const isUnhydratedSaves = saveCount === null;
      const rawRepinCount = parseStrictNonNegMetric(p.repin_count ?? p.repins, effExplicitRepins);
      const repinCount = isDeleted ? null : rawRepinCount;
      const hasExplicitRepins = Boolean(
        repinCount !== null && (repinCount > 0 || isPidgetsRepin || (!isUnhydratedRepinSrc && effExplicitRepins !== false))
      );
      const isHydrated = isDeleted ? false : Boolean(p.is_hydrated === true || (saveCount !== null && Number.isFinite(saveCount)));
      const velNum = parseStrictFiniteMetric(p.velocity);
      const rawCreatorHandle = cleanHandle(p.creator_username || p.account_username || cleanAccount);
      const creatorUsername = canon.is_repin
        ? (canon.origin_creator_username || null)
        : rawCreatorHandle;
      const resolvedPinnerUsername = canon.pinner_username || (canon.is_repin ? rawCreatorHandle : null);
      const isCachedCarryover = Boolean(p.from_hydration_cache === true || p.scrape_failed === true || p.fromCache === true);
      const wasLiveScraped = isDeleted
        ? false
        : (p.was_live_scraped !== undefined
          ? Boolean(p.was_live_scraped) && !isUnhydratedSaves
          : Boolean(!isCachedCarryover && !isUnhydratedSaves));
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
      const normalizedOfficialUser = extractNormalizedDomainOfficialUser(p, richMeta);
      const enrichedMeta = {
        ...richMeta,
        ...(normalizedOfficialUser ? { domain_official_user: normalizedOfficialUser } : {}),
        ...(p.deep_dna_checked_at && !richMeta.deep_dna_checked_at ? { deep_dna_checked_at: p.deep_dna_checked_at } : {}),
        ...(p.empty_annotation_retried_at && !richMeta.empty_annotation_retried_at ? { empty_annotation_retried_at: p.empty_annotation_retried_at } : {}),
        ...(isDeleted
          ? buildCanonicalTombstoneMetadata(
            {},
            safeParseIsoTimestamp(p.deleted_at || p.metadata?.deleted_at || richMeta.deleted_at) || new Date().toISOString()
          )
          : {}),
        ...(titleInfo.title_tier > 0 ? { title_tier: titleInfo.title_tier } : {}),
        ...(titleInfo.auto_alt_text && !richMeta.auto_alt_text ? { auto_alt_text: titleInfo.auto_alt_text } : {}),
        ...(resolvedCreationMethod !== rawCanonMethod ? { creation_method: resolvedCreationMethod, method: resolvedCreationMethod } : {}),
        ...(scrubbedMetaFmt ? { format: scrubbedMetaFmt } : {}),
        ...(isIdea ? { is_idea_pin: true } : {})
      };
      if (!isIdea) delete enrichedMeta.is_idea_pin;
      if (!normalizedOfficialUser) delete enrichedMeta.domain_official_user;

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
        daily_save_velocity: isDeleted
          ? null
          : ((saveCount !== null && parseStrictFiniteMetric(p.daily_save_velocity) !== null)
            ? parseStrictFiniteMetric(p.daily_save_velocity)
            : ((saveCount !== null && velNum !== null && velNum > 0) ? velNum : null)),
        daily_repin_velocity: isDeleted ? null : (repinCount !== null ? parseStrictFiniteMetric(p.daily_repin_velocity) : null),
        delta_saves_24h: isDeleted ? null : parseStrictBigIntMetric(p.delta_saves_24h, { nonNegative: true }),
        delta_repins_24h: isDeleted ? null : parseStrictBigIntMetric(p.delta_repins_24h, { nonNegative: true }),
        gains_5d: isDeleted ? null : parseStrictBigIntMetric(p.gains_5d),
        gains_7d: isDeleted ? null : parseStrictBigIntMetric(p.gains_7d),
        gains_10d: isDeleted ? null : parseStrictBigIntMetric(p.gains_10d),
        gains_15d: isDeleted ? null : parseStrictBigIntMetric(p.gains_15d),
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
      const existingRow = masterPinDedupMap.get(pid);
      const prevOfficial = extractNormalizedDomainOfficialUser(existingRow, existingRow?.metadata);
      mergeDuplicateMasterRow(existingRow, p, {
        pid, destUrl, cleanDomain, domainRaw, cleanAccount, boardId, boardName, boardSlug
      }, DEDUP_HELPERS);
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
