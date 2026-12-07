/**
 * src/modules/pins/dossier-builder.mjs
 *
 * Canonical Unified 4-Pillar Pin Dossier builder combining creative metadata,
 * L0 HTML entity decoding + post-decode destination URL sanitization,
 * algorithmic intelligence, campaign provenance, newborn overlay context,
 * creator-tracked pin state, and sanitized daily trajectories (`< 300 LOC`).
 */

import { sanitizeDossierTrajectory } from '../../lib/math.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  decodeSafeDestinationUrl, decodeSafeImageUrl, decodeOptionalText, normalizeMetadata,
  sanitizeDossierSnapMeta, normalizeVisualAnnotations, resolveBestCanonicalMethod,
  synthesizeCanonicalMasterRecord
} from './dossier-normalizers.mjs';
import { buildDossierSnapshotsAndTrajectory } from './dossier-trajectory.mjs';
import { buildCreatorContextPayload } from './dossier-creator-context.mjs';
import {
  extractCanonicalAndSeoMetadata,
  buildAlgorithmicIntelligencePayload,
  buildDetailedAnnotations,
  normalizeCampaignRows,
  buildNewbornContextPayload
} from './dossier-assembly-helpers.mjs';
import { buildEmptyRelatedPinsContext } from './dossier-related.mjs';

export function buildUnifiedDossier({
  pin,
  trajectoryRows,
  serpRows,
  creatorProfile,
  trackedCampaignRows = [],
  newbornContextRow = null,
  watchlistRow = null,
  creatorTrackedRows = [],
  relatedPinsContext = null,
  wsAnchorDate = null,
  workspaceId = 1,
  dbError,
  cleanPinId
}) {
  let masterRecord = synthesizeCanonicalMasterRecord({ pin, newbornContextRow, cleanPinId });
  const decodedCreatorDisplayName = creatorProfile?.display_name
    ? decodeOptionalText(creatorProfile.display_name)
    : null;

  // Do NOT copy current universal_master_pins totals onto SERP position rows
  const masterDecoded = isWireDecoded(masterRecord);
  const hubSerpRows = serpRows.map((k) => markWireDecoded({
    ...k,
    pin_id: cleanPinId,
    ...(k.keyword_name ? { keyword_name: decodeOptionalText(k.keyword_name) } : {}),
    title: masterRecord?.title ? decodeWireTextOnce(masterRecord.title, masterDecoded) : decodeOptionalText(pin?.title || ''),
    domain: toSafePrimitiveString(masterRecord?.domain || pin?.domain || ''),
    destination_url: decodeSafeDestinationUrl(masterRecord?.destination_url || '') || decodeSafeDestinationUrl(pin?.destination_url || ''),
    image_url: decodeSafeImageUrl(masterRecord?.image_url || '') || decodeSafeImageUrl(pin?.image_url || ''),
    ...(k.metadata ? { metadata: sanitizeDossierSnapMeta(k.metadata) } : {}),
    creator_username: normalizePinterestUsername(masterRecord?.creator_username || pin?.creator_username || ''),
    board_name: masterRecord?.board_name ? decodeWireTextOnce(masterRecord.board_name, masterDecoded) : decodeOptionalText(pin?.board_name || ''),
    dominant_color: masterRecord?.dominant_color || pin?.dominant_color || null,
    visual_annotations: Array.isArray(masterRecord?.visual_annotations) ? masterRecord.visual_annotations : [],
    creation_method: masterRecord?.creation_method || pin?.creation_method || null,
    created_at_pinterest: masterRecord?.created_at_pinterest || pin?.created_at_pinterest || null,
    competitor_id: creatorProfile?.id ?? null,
    competitor_username: creatorProfile?.username ?? null,
    competitor_display_name: decodedCreatorDisplayName,
    competitor_active: creatorProfile?.is_active ?? null
  }));

  const masterMetaObj = normalizeMetadata(masterRecord?.metadata);
  const masterTags = normalizeVisualAnnotations(masterRecord?.visual_annotations);
  const unionSet = new Set();
  for (const tag of masterTags) {
    if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
  }
  if (unionSet.size === 0) {
    for (const tag of normalizeVisualAnnotations(newbornContextRow?.visual_annotations)) {
      if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
    }
    for (const tag of normalizeVisualAnnotations(masterMetaObj?.visual_annotations)) {
      if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
    }
    for (const rowItem of hubSerpRows) {
      for (const tag of normalizeVisualAnnotations(rowItem.visual_annotations)) {
        if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
      }
    }
  }

  if (!masterRecord) {
    if (hubSerpRows.length > 0 && (hubSerpRows[0].title || hubSerpRows[0].image_url || Number(hubSerpRows[0].save_count) > 0)) {
      const topRow = hubSerpRows[0];
      const resolvedHubMethod = resolveBestCanonicalMethod([topRow.creation_method], { isHydrated: true });
      masterRecord = markWireDecoded({
        pin_id: topRow.pin_id,
        title: topRow.title || '',
        domain: topRow.domain || '',
        destination_url: decodeSafeDestinationUrl(topRow.destination_url || ''),
        image_url: topRow.image_url,
        creator_username: topRow.creator_username || '',
        board_name: topRow.board_name || '',
        save_count: topRow.save_count ?? null,
        repin_count: topRow.repin_count ?? null,
        daily_save_velocity: topRow.daily_save_velocity ?? null,
        dominant_color: topRow.dominant_color || '#888888',
        alt_text: '',
        description: '',
        created_at_pinterest: topRow.created_at_pinterest || null,
        creation_method: resolvedHubMethod,
        visual_annotations: Array.from(unionSet),
        metadata: markWireDecoded({ creation_method: resolvedHubMethod, method: resolvedHubMethod })
      });
    }
  }

  if (masterRecord) {
    const metaDecoded = isWireDecoded(masterRecord.metadata);
    if (!masterRecord.board_name) {
      const hubBoard = hubSerpRows.find((r) => r?.board_name && toSafePrimitiveString(r.board_name).trim())?.board_name;
      masterRecord.board_name = hubBoard || decodeWireTextOnce(masterMetaObj.board_name || '', metaDecoded);
    }
    if (!masterRecord.alt_text) {
      masterRecord.alt_text = decodeWireTextOnce(masterMetaObj.alt_text || '', metaDecoded);
    }
    if (!masterRecord.description) {
      masterRecord.description = decodeWireTextOnce(masterMetaObj.description || '', metaDecoded);
    }
    if (!masterRecord.created_at_pinterest) {
      masterRecord.created_at_pinterest = masterMetaObj.created_at_pinterest || hubSerpRows[0]?.created_at_pinterest || null;
    }
    const resolvedBestMethod = resolveBestCanonicalMethod([
      masterRecord?.creation_method,
      masterMetaObj.creation_method,
      masterMetaObj.method,
      newbornContextRow?.raw_creation_method,
      hubSerpRows[0]?.creation_method
    ], { isHydrated: true, isCarousel: Boolean(masterMetaObj.is_carousel || newbornContextRow?.is_carousel) });
    masterRecord.creation_method = resolvedBestMethod;
    masterRecord.metadata = markWireDecoded({ ...sanitizeDossierSnapMeta(masterMetaObj), creation_method: resolvedBestMethod, method: resolvedBestMethod });
  }

  const finalVisualAnnotations = Array.from(unionSet)
    .map((t) => toSafePrimitiveString(t).trim())
    .filter((t) => t.length >= 2 && !/^not[\s-_]?given$/i.test(t))
    .slice(0, 15);

  const {
    snapshots,
    enrichedSnapshots,
    dailyTrajectory,
    rankingKeywordsFromMem
  } = buildDossierSnapshotsAndTrajectory({
    cleanPinId,
    masterRecord,
    trajectoryRows,
    hubSerpRows,
    wsAnchorDate
  });

  if (!masterRecord && snapshots.length === 0 && rankingKeywordsFromMem.length === 0) {
    return { notFound: true, dbError };
  }

  const anchorIso = wsAnchorDate ? String(wsAnchorDate).slice(0, 10) : null;
  const rawSnapMeta = {
    ...sanitizeDossierSnapMeta(hubSerpRows[0]?.metadata),
    ...sanitizeDossierSnapMeta(masterRecord?.metadata)
  };
  if (anchorIso && Array.isArray(rawSnapMeta.intraday_snapshots)) {
    rawSnapMeta.intraday_snapshots = rawSnapMeta.intraday_snapshots.filter((cp) => {
      const cpDate = cp?.snapshot_date ? String(cp.snapshot_date).slice(0, 10) : '';
      return Boolean(cpDate && cpDate >= anchorIso);
    });
  }
  const snapMeta = markWireDecoded(rawSnapMeta);

  const creatorUsername = normalizePinterestUsername(masterRecord?.creator_username) || normalizePinterestUsername(hubSerpRows[0]?.creator_username) || normalizePinterestUsername(snapMeta.pinner?.username) || normalizePinterestUsername(snapMeta.domain_official_user?.username) || '';
  const boardName = toSafePrimitiveString(masterRecord?.board_name || hubSerpRows[0]?.board_name || snapMeta?.board_name || '');
  const boardSlug = toSafePrimitiveString(masterRecord?.board_slug) || (boardName ? boardName.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') : '');

  const { creatorTrackedPins, pillar1CreatorContext } = buildCreatorContextPayload({
    creatorProfile,
    creatorTrackedRows,
    creatorUsername,
    boardName,
    boardNameDecoded: true,
    boardSlug,
    snapMeta
  });

  const {
    canonicalPinId,
    canonicalPinUrl,
    seoCanonicalUrl,
    seoRelatedInterests,
    isCanonicalRoot
  } = extractCanonicalAndSeoMetadata({ cleanPinId, masterRecord, snapshots, hubSerpRows });

  if (masterRecord) {
    if (!masterRecord.description && snapMeta.description) masterRecord.description = toSafePrimitiveString(snapMeta.description);
    if (!masterRecord.alt_text && snapMeta.alt_text) masterRecord.alt_text = toSafePrimitiveString(snapMeta.alt_text);
    if (!masterRecord.created_at_pinterest && (snapMeta.created_at_pinterest || snapMeta.created_at)) {
      masterRecord.created_at_pinterest = snapMeta.created_at_pinterest || snapMeta.created_at;
    }
  }

  const resolvedCreationMethod = resolveBestCanonicalMethod([
    masterRecord?.creation_method,
    masterMetaObj.creation_method,
    masterMetaObj.method,
    newbornContextRow?.raw_creation_method,
    snapMeta.creation_method,
    snapMeta.method,
    hubSerpRows[0]?.creation_method
  ], { isHydrated: true, isCarousel: Boolean(snapMeta.is_carousel || newbornContextRow?.is_carousel) });

  const {
    algorithmicIntelligence,
    safeCreativeDestUrl,
    safeUtmLink,
    reactionsBreakdownObj,
    legacyScalarReactions
  } = buildAlgorithmicIntelligencePayload({
    masterRecord,
    snapMeta,
    hubSerpRows,
    resolvedCreationMethod,
    canonicalPinId,
    canonicalPinUrl,
    isCanonicalRoot,
    seoCanonicalUrl,
    seoRelatedInterests
  });

  const detailedAnnotations = buildDetailedAnnotations({
    finalVisualAnnotations,
    masterTags,
    newbornContextRow,
    snapMeta,
    hubSerpRows,
    pin
  });

  const reactionsSum = Object.entries(reactionsBreakdownObj).reduce((acc, [k, v]) => {
    if (k === 'total') return acc;
    const n = Number(v);
    return acc + (Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
  }, 0);
  const resolvedReactionCount = Math.max(
    0,
    Number(masterRecord?.reaction_count || 0),
    Number(dailyTrajectory[0]?.reaction_count || 0),
    Number(hubSerpRows[0]?.reaction_count || 0),
    reactionsSum,
    legacyScalarReactions
  );

  const pickNullableNum = (...vals) => {
    const nums = vals.filter((v) => v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v))).map(Number);
    return nums.length > 0 ? Math.max(0, ...nums) : null;
  };
  const distinctDays = new Set(dailyTrajectory.map((d) => String(d.snapshot_date || '').slice(0, 10)).filter(Boolean)).size;
  const isDay1Baseline = distinctDays <= 1;
  const masterOrHubVel = Number(masterRecord?.daily_save_velocity || hubSerpRows[0]?.daily_save_velocity || 0);
  const latestSnapDateStr = dailyTrajectory[0]?.snapshot_date ? String(dailyTrajectory[0].snapshot_date).slice(0, 10) : null;
  const latestSnapMs = latestSnapDateStr ? new Date(`${latestSnapDateStr}T00:00:00Z`).getTime() : NaN;
  const refNowRaw = masterRecord?.updated_at || hubSerpRows[0]?.crawled_at || hubSerpRows[0]?.updated_at || null;
  const refNowMs = refNowRaw ? new Date(refNowRaw).getTime() : Date.now();
  const isTrajectoryStale24h = Boolean(
    Number.isFinite(latestSnapMs) && Number.isFinite(refNowMs) && ((refNowMs - latestSnapMs) / 86400000) > 2.5 && masterOrHubVel <= 0
  );
  const rawTrajVel24h = dailyTrajectory[0]?.window_24h_velocity ?? dailyTrajectory[0]?.daily_save_velocity ?? masterRecord?.daily_save_velocity ?? null;
  const trajVel24h = rawTrajVel24h !== null && rawTrajVel24h !== undefined && Number.isFinite(Number(rawTrajVel24h)) ? Number(rawTrajVel24h) : null;
  const anchorMs = anchorIso ? Date.parse(`${anchorIso}T00:00:00Z`) : NaN;
  const earliestSnapDateStr = dailyTrajectory.length > 0
    ? String(dailyTrajectory[dailyTrajectory.length - 1]?.snapshot_date || '').slice(0, 10)
    : null;
  const earliestSnapMs = earliestSnapDateStr ? Date.parse(`${earliestSnapDateStr}T00:00:00Z`) : NaN;
  const effectiveStartMs = (Number.isFinite(anchorMs) && Number.isFinite(earliestSnapMs))
    ? Math.max(anchorMs, earliestSnapMs)
    : (Number.isFinite(earliestSnapMs) ? earliestSnapMs : anchorMs);
  const latestRefMs = Number.isFinite(latestSnapMs) ? latestSnapMs : (Number.isFinite(refNowMs) ? refNowMs : Date.now());
  const wsElapsedDays = (Number.isFinite(effectiveStartMs) && Number.isFinite(latestRefMs))
    ? Math.max(0, Math.floor((latestRefMs - effectiveStartMs) / 86400000))
    : null;
  const gateGainWindow = (rawVal, windowDays) => {
    if (isDay1Baseline || rawVal === null || rawVal === undefined) return null;
    if (wsElapsedDays !== null && wsElapsedDays < windowDays) return null;
    const n = Number(rawVal);
    return Number.isFinite(n) ? n : null;
  };
  const resolvedDailySaveVelocity = isDay1Baseline || rawTrajVel24h === null ? null : (isTrajectoryStale24h ? 0 : (trajVel24h > 0 ? trajVel24h : 0));
  const rawRepinVel = masterRecord?.daily_repin_velocity ?? hubSerpRows[0]?.daily_repin_velocity ?? dailyTrajectory[0]?.daily_repin_velocity ?? null;
  const resolvedDailyRepinVelocity = isDay1Baseline || rawRepinVel === null ? null : Number(rawRepinVel || 0);

  const firstSavedAt = masterRecord?.first_saved_at || masterRecord?.first_discovered_at || null;
  const lastResavedAt = masterRecord?.last_resaved_at || masterRecord?.last_scraped_at || masterRecord?.updated_at || null;
  const isWatchlisted = Boolean(watchlistRow && watchlistRow.id != null);
  const watchlistItemId = isWatchlisted ? Number(watchlistRow.id) : null;
  const normalizedCampaigns = normalizeCampaignRows(trackedCampaignRows);

  const dossierResult = {
    success: true,
    pin_id: cleanPinId,
    is_degraded: Boolean(dbError),
    is_watchlisted: isWatchlisted,
    watchlist_item_id: watchlistItemId,
    is_creator_tracked: creatorTrackedPins.length > 0,
    creator_tracked_pins: creatorTrackedPins,
    watchlist: {
      is_watchlisted: isWatchlisted,
      item_id: watchlistItemId,
      workspace_id: watchlistRow?.workspace_id != null ? Number(watchlistRow.workspace_id) : (Number(workspaceId) || 1)
    },
    first_saved_at: firstSavedAt,
    last_resaved_at: lastResavedAt,
    creative: {
      title: (masterRecord?.title || '') || `Pin ${cleanPinId}`,
      description: masterRecord?.description || '',
      alt_text: masterRecord?.alt_text || '',
      destination_url: safeCreativeDestUrl,
      utm_link: safeUtmLink,
      domain: toSafePrimitiveString(masterRecord?.domain) || 'pinterest.com',
      image_url: decodeSafeImageUrl(masterRecord?.image_url || ''),
      dominant_color: masterRecord?.dominant_color || '#888888',
      visual_annotations: finalVisualAnnotations,
      visual_annotations_detailed: detailedAnnotations,
      created_at_pinterest: masterRecord?.created_at_pinterest || snapMeta.created_at_pinterest || snapMeta.created_at || null,
      creation_method: resolvedCreationMethod,
      image_signature: algorithmicIntelligence.image_signature,
      canonical_pin_id: canonicalPinId,
      canonical_pin_url: canonicalPinUrl,
      is_canonical_root: isCanonicalRoot,
      first_discovered_at: masterRecord?.first_discovered_at || null,
      first_saved_at: firstSavedAt,
      last_scraped_at: masterRecord?.last_scraped_at || null,
      last_resaved_at: lastResavedAt,
      updated_at: masterRecord?.updated_at || null,
      save_count: pickNullableNum(masterRecord?.save_count, hubSerpRows[0]?.save_count, dailyTrajectory[0]?.save_count),
      repin_count: pickNullableNum(masterRecord?.repin_count, hubSerpRows[0]?.repin_count, dailyTrajectory[0]?.repin_count),
      daily_repin_velocity: resolvedDailyRepinVelocity,
      comment_count: Number(masterRecord?.comment_count || dailyTrajectory[0]?.comment_count || hubSerpRows[0]?.comment_count || 0),
      share_count: Number(masterRecord?.share_count || dailyTrajectory[0]?.share_count || hubSerpRows[0]?.share_count || 0),
      reaction_count: resolvedReactionCount,
      distinct_snapshot_days: distinctDays,
      is_day1_baseline: isDay1Baseline,
      daily_save_velocity: resolvedDailySaveVelocity,
      _trajectoryStale24h: isTrajectoryStale24h,
      first_discovered_pillar: masterRecord?.first_discovered_pillar || 'keyword',
      delta_saves_24h: isDay1Baseline || masterRecord?.delta_saves_24h == null ? null : Number(masterRecord.delta_saves_24h),
      delta_repins_24h: isDay1Baseline || masterRecord?.delta_repins_24h == null ? null : Number(masterRecord.delta_repins_24h),
      gains_5d: gateGainWindow(masterRecord?.gains_5d, 5),
      gains_7d: gateGainWindow(masterRecord?.gains_7d, 7),
      gains_10d: gateGainWindow(masterRecord?.gains_10d, 10),
      gains_15d: gateGainWindow(masterRecord?.gains_15d, 15),
      is_deleted: Boolean(masterRecord?.metadata?.is_deleted || (masterRecord?.metadata?.status === 'archived_404')),
      metadata: snapMeta
    },
    algorithmic_intelligence: algorithmicIntelligence,
    tracked_campaigns: normalizedCampaigns,
    campaigns: normalizedCampaigns,
    newborn_context: buildNewbornContextPayload(newbornContextRow, cleanPinId),
    pillar_1_creator_context: pillar1CreatorContext,
    pillar_2_keywords_context: {
      ranking_keywords: rankingKeywordsFromMem,
      serp_impressions: rankingKeywordsFromMem.length,
      highest_rank: rankingKeywordsFromMem.reduce((min, k) => Math.min(min, k.rank || 999), 999)
    },
    pillar_3_related_pins_context: relatedPinsContext || buildEmptyRelatedPinsContext(cleanPinId),
    daily_trajectory: dailyTrajectory,
    snapshots: enrichedSnapshots,
    serp_positions: hubSerpRows
  };

  if (dossierResult.creative.is_day1_baseline && Array.isArray(dossierResult.daily_trajectory)) {
    for (const dayRow of dossierResult.daily_trajectory) {
      dayRow.daily_save_velocity = null;
      dayRow.window_24h_velocity = null;
      dayRow.window_24h_delta = null;
    }
  }

  return sanitizeDossierTrajectory(dossierResult);
}
