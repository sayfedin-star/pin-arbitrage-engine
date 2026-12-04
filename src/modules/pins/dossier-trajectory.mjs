/**
 * src/modules/pins/dossier-trajectory.mjs
 *
 * Snapshot deduplication, intraday checkpoint merging, trajectory sanitization,
 * SERP ranking keyword extraction, and creator/tracked-pin context builders.
 */

import { sanitizeDossierTrajectory } from '../../lib/math.mjs';
import { decodeHtmlEntities, normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  repoSafeIsoDate, formatUtcDate, decodeSafeDestinationUrl,
  decodeSafeImageUrl, decodeSafeOptionalImageUrl, sanitizeWireUrlOrRelativePath, sanitizeDossierSnapMeta
} from './dossier-normalizers.mjs';

export function buildDossierSnapshotsAndTrajectory({
  cleanPinId,
  masterRecord,
  trajectoryRows = [],
  hubSerpRows = []
}) {
  const snapshotMap = new Map();
  const existingSnapshotDates = new Set();
  for (const s of trajectoryRows) {
    const sDate = formatUtcDate(s.snapshot_date);
    if (!sDate) continue;
    existingSnapshotDates.add(sDate);
    const dedupKey = `${sDate}_${s.keyword_id || 'global'}`;
    snapshotMap.set(dedupKey, {
      ...s,
      ...(s.keyword_name ? { keyword_name: decodeWireTextOnce(s.keyword_name, isWireDecoded(s)) } : {}),
      ...(s.image_url != null ? { image_url: decodeSafeImageUrl(s.image_url) } : {}),
      ...(s.destination_url != null ? { destination_url: decodeSafeDestinationUrl(s.destination_url) } : {}),
      ...(s.metadata ? { metadata: sanitizeDossierSnapMeta(s.metadata) } : {})
    });
  }

  const deletedSnapshotDates = new Set(
    Array.isArray(masterRecord?.metadata?.deleted_snapshot_dates) ? masterRecord.metadata.deleted_snapshot_dates : []
  );

  let maxExistingSnapshotDate = '';
  for (const dStr of existingSnapshotDates) {
    if (!maxExistingSnapshotDate || dStr > maxExistingSnapshotDate) maxExistingSnapshotDate = dStr;
  }

  // Attach SERP rank metadata from hubSerpRows to matching dates without overwriting authentic historical snapshots
  for (const sc of hubSerpRows) {
    const crawlDate = sc.crawled_at || sc.updated_at;
    const crawlIso = formatUtcDate(crawlDate);
    const canUseCrawlDate = crawlIso && !deletedSnapshotDates.has(crawlIso) && (
      existingSnapshotDates.size === 0 ||
      existingSnapshotDates.has(crawlIso) ||
      (maxExistingSnapshotDate && crawlIso > maxExistingSnapshotDate)
    );
    if (canUseCrawlDate) {
      const dedupKey = `${crawlIso}_${sc.keyword_id || 'global'}`;
      const crawlIsoStr = repoSafeIsoDate(sc.crawled_at) || repoSafeIsoDate(sc.updated_at) || `${crawlIso}T00:00:00.000Z`;
      const updatedIsoStr = repoSafeIsoDate(sc.updated_at) || crawlIsoStr;
      const isLatestDate = !maxExistingSnapshotDate || crawlIso >= maxExistingSnapshotDate;
      const fallbackSaveCount = isLatestDate && masterRecord?.save_count != null ? Number(masterRecord.save_count) : null;
      const fallbackRepinCount = isLatestDate && masterRecord?.repin_count != null ? Number(masterRecord.repin_count) : null;
      const livePoint = {
        pin_id: cleanPinId,
        keyword_id: sc.keyword_id,
        keyword_name: sc.keyword_name,
        snapshot_date: crawlIso,
        rank_position: sc.rank_position ?? sc.last_known_rank ?? null,
        last_known_rank: sc.last_known_rank ?? null,
        is_displaced: Boolean(sc.is_displaced),
        save_count: sc.save_count != null ? Number(sc.save_count) : fallbackSaveCount,
        repin_count: sc.repin_count != null ? Number(sc.repin_count) : fallbackRepinCount,
        comment_count: sc.comment_count != null ? Number(sc.comment_count) : (isLatestDate ? Number(masterRecord?.comment_count || 0) : 0),
        share_count: sc.share_count != null ? Number(sc.share_count) : (isLatestDate ? Number(masterRecord?.share_count || 0) : 0),
        reaction_count: sc.reaction_count != null ? Number(sc.reaction_count) : (isLatestDate ? Number(masterRecord?.reaction_count || 0) : 0),
        daily_save_velocity: (sc.daily_save_velocity !== undefined && sc.daily_save_velocity !== null)
          ? Number(sc.daily_save_velocity)
          : (isLatestDate && masterRecord?.daily_save_velocity != null ? Number(masterRecord.daily_save_velocity) : null),
        created_at: updatedIsoStr,
        crawled_at: crawlIsoStr,
        updated_at: updatedIsoStr,
        metadata: sanitizeDossierSnapMeta(sc.metadata)
      };

      if (!snapshotMap.has(dedupKey)) {
        snapshotMap.set(dedupKey, livePoint);
      } else {
        const existing = snapshotMap.get(dedupKey);
        if (livePoint.rank_position != null) existing.rank_position = livePoint.rank_position;
        if (livePoint.last_known_rank != null) existing.last_known_rank = livePoint.last_known_rank;
        if (livePoint.is_displaced != null) existing.is_displaced = livePoint.is_displaced;
      }
    }
  }

  let maxSnapshotDateInMap = '';
  for (const s of snapshotMap.values()) {
    const dStr = formatUtcDate(s.snapshot_date);
    if (dStr && (!maxSnapshotDateInMap || dStr > maxSnapshotDateInMap)) maxSnapshotDateInMap = dStr;
  }

  if (masterRecord) {
    const masterCrawlIso = formatUtcDate(masterRecord.last_scraped_at || masterRecord.updated_at);
    const hasDateInMap = masterCrawlIso && Array.from(snapshotMap.values()).some((s) => formatUtcDate(s.snapshot_date) === masterCrawlIso);
    const shouldAppendMasterLive = snapshotMap.size === 0 || (
      masterCrawlIso &&
      !deletedSnapshotDates.has(masterCrawlIso) &&
      !hasDateInMap &&
      Number(masterRecord.save_count || 0) > 0 &&
      maxSnapshotDateInMap &&
      masterCrawlIso > maxSnapshotDateInMap
    );
    if (shouldAppendMasterLive) {
      const targetStr = masterCrawlIso || formatUtcDate(new Date());
      const masterTs = repoSafeIsoDate(masterRecord.last_scraped_at) || repoSafeIsoDate(masterRecord.updated_at) || new Date().toISOString();
      snapshotMap.set(`${targetStr}_global`, {
        pin_id: cleanPinId,
        keyword_id: null,
        keyword_name: null,
        snapshot_date: targetStr,
        rank_position: null,
        last_known_rank: null,
        is_displaced: false,
        save_count: masterRecord.save_count != null ? Number(masterRecord.save_count) : null,
        repin_count: masterRecord.repin_count != null ? Number(masterRecord.repin_count) : null,
        comment_count: Number(masterRecord.comment_count || 0),
        share_count: Number(masterRecord.share_count || 0),
        reaction_count: Number(masterRecord.reaction_count || 0),
        daily_save_velocity: masterRecord.daily_save_velocity != null ? Number(masterRecord.daily_save_velocity) : null,
        created_at: masterTs,
        crawled_at: masterTs,
        updated_at: masterTs,
        metadata: sanitizeDossierSnapMeta(masterRecord.metadata)
      });
    }
  }

  const snapshots = Array.from(snapshotMap.values()).sort(
    (a, b) => new Date(b.snapshot_date) - new Date(a.snapshot_date)
  );

  const kwMap = new Map();
  const serpByKeyword = new Map();
  for (const rowItem of hubSerpRows) {
    if (rowItem?.keyword_id) {
      const kid = Number(rowItem.keyword_id);
      if (rowItem.keyword_name) kwMap.set(kid, decodeWireTextOnce(rowItem.keyword_name, isWireDecoded(rowItem)));
      serpByKeyword.set(kid, rowItem);
    }
  }

  const todayUtcStr = formatUtcDate(new Date());
  const enrichedSnapshots = snapshots.map((s) => {
    const sDate = formatUtcDate(s.snapshot_date);
    const kid = s.keyword_id != null ? Number(s.keyword_id) : null;
    const isToday = Boolean(sDate && sDate === todayUtcStr);
    const serpMatch = isToday ? ((kid ? serpByKeyword.get(kid) : null) || hubSerpRows[0] || null) : null;

    const rawRankPos = Number(s.rank_position);
    const hasValidPositiveRank = Number.isFinite(rawRankPos) && rawRankPos >= 1;

    const hasSerpContext = Boolean(kid || s.keyword_name || serpMatch);
    let isDisplaced = false;
    let rankPosition = null;
    let lastKnownRank = null;

    if (hasSerpContext) {
      if (isToday) {
        if (s.is_displaced || serpMatch?.is_displaced || !hasValidPositiveRank) {
          isDisplaced = true;
          rankPosition = null;
          lastKnownRank = Number(s.last_known_rank) > 0
            ? Number(s.last_known_rank)
            : (Number(serpMatch?.last_known_rank) > 0
                ? Number(serpMatch.last_known_rank)
                : (Number(serpMatch?.prev_rank_position) > 0
                    ? Number(serpMatch.prev_rank_position)
                    : (Number(serpMatch?.rank_position) > 0 ? Number(serpMatch.rank_position) : null)));
        } else {
          isDisplaced = false;
          rankPosition = rawRankPos;
          lastKnownRank = Number(s.last_known_rank) > 0 ? Number(s.last_known_rank) : rawRankPos;
        }
      } else if (s.is_displaced || !hasValidPositiveRank) {
        isDisplaced = Boolean(s.is_displaced);
        rankPosition = null;
        lastKnownRank = Number(s.last_known_rank) > 0
          ? Number(s.last_known_rank)
          : (kid && Number(serpByKeyword.get(kid)?.last_known_rank) > 0
              ? Number(serpByKeyword.get(kid).last_known_rank)
              : (kid && Number(serpByKeyword.get(kid)?.prev_rank_position) > 0
                  ? Number(serpByKeyword.get(kid).prev_rank_position)
                  : (kid && Number(serpByKeyword.get(kid)?.rank_position) > 0
                      ? Number(serpByKeyword.get(kid).rank_position)
                      : (Number(s.catalog_rank) > 0 ? Number(s.catalog_rank) : null))));
      } else {
        isDisplaced = false;
        rankPosition = rawRankPos;
        lastKnownRank = Number(s.last_known_rank) > 0 ? Number(s.last_known_rank) : rawRankPos;
      }
    }

    const catalogRank = s.catalog_rank || (isDisplaced && lastKnownRank ? (Number(lastKnownRank) + 250) : rankPosition);
    const crawlTimestamp = repoSafeIsoDate(s.crawled_at || s.updated_at || s.created_at) || (sDate ? `${sDate}T00:00:00.000Z` : null);
    const updatedTimestamp = repoSafeIsoDate(s.updated_at) || crawlTimestamp;
    return {
      ...s,
      snapshot_date: sDate,
      crawled_at: crawlTimestamp,
      updated_at: updatedTimestamp,
      keyword_name: kid ? (kwMap.get(kid) || s.keyword_name || `Keyword #${kid}`) : (s.keyword_name || null),
      is_displaced: isDisplaced,
      rank_position: rankPosition,
      last_known_rank: lastKnownRank,
      catalog_rank: catalogRank
    };
  });

  const toNullNum = (v) => (v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const mergeMetric = (curr, next, newer) => (next !== null && (curr === null || (newer ? next > 0 : (!curr && next > 0))) ? next : curr);
  const dailyMap = new Map();
  for (const s of enrichedSnapshots) {
    const dateKey = s.snapshot_date;
    if (!dateKey) continue;
    const crawlTs = repoSafeIsoDate(s.crawled_at || s.updated_at || s.created_at) || `${dateKey}T00:00:00.000Z`;
    const updatedTs = repoSafeIsoDate(s.updated_at) || crawlTs;
    if (!dailyMap.has(dateKey)) {
      dailyMap.set(dateKey, {
        row_key: dateKey,
        snapshot_id: toSafePrimitiveString(s.id) || dateKey,
        snapshot_date: dateKey,
        recorded_at: updatedTs || crawlTs,
        is_hydrated: Boolean(s.is_hydrated),
        save_count: toNullNum(s.save_count),
        repin_count: toNullNum(s.repin_count),
        comment_count: Number(s.comment_count) || 0,
        share_count: Number(s.share_count) || 0,
        reaction_count: Number(s.reaction_count) || 0,
        daily_save_velocity: toNullNum(s.daily_save_velocity),
        best_rank: (s.rank_position && s.rank_position > 0) ? s.rank_position : 999,
        ranking_keywords: [],
        crawled_at: crawlTs,
        updated_at: updatedTs
      });
    }
    const day = dailyMap.get(dateKey);
    day.is_hydrated = Boolean(day.is_hydrated || s.is_hydrated);
    const isDayNewer = Boolean(crawlTs && (!day.crawled_at || new Date(crawlTs).getTime() >= new Date(day.crawled_at).getTime()));
    if (isDayNewer) {
      day.crawled_at = crawlTs;
      day.updated_at = updatedTs;
      day.recorded_at = updatedTs || crawlTs;
    }
    day.save_count = mergeMetric(day.save_count, toNullNum(s.save_count), isDayNewer);
    day.repin_count = mergeMetric(day.repin_count, toNullNum(s.repin_count), isDayNewer);
    day.daily_save_velocity = mergeMetric(day.daily_save_velocity, toNullNum(s.daily_save_velocity), isDayNewer);
    day.comment_count = Math.max(day.comment_count, Number(s.comment_count) || 0);
    day.share_count = Math.max(day.share_count, Number(s.share_count) || 0);
    day.reaction_count = Math.max(day.reaction_count, Number(s.reaction_count) || 0);
    const effRank = s.rank_position || s.last_known_rank || null;
    if (effRank && effRank > 0) {
      day.best_rank = Math.min(day.best_rank, effRank);
    }
    if (s.keyword_name) {
      const isDisplaced = Boolean(s.is_displaced);
      const rawPos = Number(s.rank_position);
      const hasPos = Number.isFinite(rawPos) && rawPos >= 1;
      const effDisplaced = isDisplaced || !hasPos;
      const liveRank = effDisplaced ? null : rawPos;
      const vaultRank = effDisplaced
        ? (Number(s.last_known_rank) > 0
            ? Number(s.last_known_rank)
            : (s.keyword_id && Number(serpByKeyword.get(Number(s.keyword_id))?.last_known_rank) > 0
                ? Number(serpByKeyword.get(Number(s.keyword_id)).last_known_rank)
                : (s.keyword_id && Number(serpByKeyword.get(Number(s.keyword_id))?.rank_position) > 0
                    ? Number(serpByKeyword.get(Number(s.keyword_id)).rank_position)
                    : 100)))
        : null;
      const effKwRank = effDisplaced ? vaultRank : liveRank;
      const sortRank = effDisplaced ? (vaultRank + 250) : (liveRank || 999);
      const kwObj = {
        keyword_id: s.keyword_id,
        keyword: s.keyword_name,
        rank: effKwRank,
        rank_position: liveRank,
        last_known_rank: vaultRank,
        is_displaced: effDisplaced,
        live_serp_rank: liveRank,
        vault_rank: vaultRank,
        effective_sort_rank: sortRank,
        catalog_rank: sortRank,
        saves: Number(s.save_count) || 0
      };
      const existingKwIdx = day.ranking_keywords.findIndex((k) => (
        (k.keyword_id && s.keyword_id && k.keyword_id === s.keyword_id) ||
        (String(k.keyword || '').toLowerCase() === String(s.keyword_name || '').toLowerCase())
      ));
      if (existingKwIdx >= 0) {
        day.ranking_keywords[existingKwIdx] = kwObj;
      } else {
        day.ranking_keywords.push(kwObj);
      }
    }
  }

  const intradayList = Array.isArray(masterRecord?.metadata?.intraday_snapshots)
    ? masterRecord.metadata.intraday_snapshots
    : [];
  const trajectoryEntries = Array.from(dailyMap.values());
  const seenIntradayKeys = new Set();

  for (const cp of intradayList) {
    if (!cp || !cp.snapshot_date) continue;
    const cpDate = formatUtcDate(cp.snapshot_date);
    const cpId = toSafePrimitiveString(cp.id) || toSafePrimitiveString(cp.recorded_at);
    if (!cpDate || deletedSnapshotDates.has(cpDate) || (cpId && deletedSnapshotDates.has(cpId))) continue;
    const parentDay = dailyMap.get(cpDate);
    const cpSaves = Number(cp.save_count || 0);
    const cpRepins = Number(cp.repin_count || 0);
    if (parentDay && cpSaves === Number(parentDay.save_count || 0) && cpRepins === Number(parentDay.repin_count || 0)) {
      continue;
    }
    const dedupIntra = `${cpDate}_${cpSaves}_${cpRepins}`;
    if (seenIntradayKeys.has(dedupIntra)) continue;
    seenIntradayKeys.add(dedupIntra);

    const recAt = repoSafeIsoDate(cp.recorded_at) || `${cpDate}T00:00:00.000Z`;
    trajectoryEntries.push({
      row_key: cpId || `${cpDate}_${recAt}`,
      snapshot_id: cpId || `${cpDate}_${recAt}`,
      snapshot_date: cpDate,
      recorded_at: recAt,
      crawled_at: recAt,
      updated_at: recAt,
      is_intraday_checkpoint: true,
      save_count: cpSaves,
      repin_count: cpRepins,
      comment_count: Number(cp.comment_count || parentDay?.comment_count || 0),
      share_count: Number(cp.share_count || parentDay?.share_count || 0),
      reaction_count: Number(cp.reaction_count || parentDay?.reaction_count || 0),
      daily_save_velocity: 0,
      best_rank: parentDay?.best_rank || 999,
      ranking_keywords: parentDay?.ranking_keywords ? [...parentDay.ranking_keywords] : []
    });
  }

  const rawDailyTrajectory = trajectoryEntries.sort((a, b) => {
    const dCmp = String(b.snapshot_date || '').localeCompare(String(a.snapshot_date || ''));
    if (dCmp !== 0) return dCmp;
    return String(b.recorded_at || b.updated_at || '').localeCompare(String(a.recorded_at || a.updated_at || ''));
  });

  const sanitizedTrajHolder = sanitizeDossierTrajectory({
    daily_trajectory: rawDailyTrajectory,
    created_at_pinterest: masterRecord?.created_at_pinterest || null
  });
  const dailyTrajectory = Array.isArray(sanitizedTrajHolder?.daily_trajectory) ? sanitizedTrajHolder.daily_trajectory : rawDailyTrajectory;

  const rankingKeywordsFromMem = hubSerpRows
    .filter((sc) => sc.keyword_id && (sc.keyword_name || kwMap.get(Number(sc.keyword_id))))
    .map((sc) => {
      const isDisplaced = Boolean(sc.is_displaced);
      const rawPos = Number(sc.rank_position);
      const hasPos = Number.isFinite(rawPos) && rawPos >= 1;
      const effDisplaced = isDisplaced || !hasPos;
      const liveRank = effDisplaced ? null : rawPos;
      const vaultRank = effDisplaced ? (Number(sc.last_known_rank) || 1) : null;
      const sortRank = effDisplaced ? (vaultRank + 250) : (liveRank || 999);
      return {
        keyword_id: Number(sc.keyword_id),
        keyword: sc.keyword_name ? decodeWireTextOnce(sc.keyword_name, isWireDecoded(sc)) : kwMap.get(Number(sc.keyword_id)),
        rank: effDisplaced ? vaultRank : liveRank,
        prev_rank: sc.prev_rank_position ?? null,
        rank_position: liveRank,
        last_known_rank: vaultRank,
        is_displaced: effDisplaced,
        live_serp_rank: liveRank,
        vault_rank: vaultRank,
        effective_sort_rank: sortRank,
        catalog_rank: sortRank,
        velocity: sc.daily_save_velocity != null ? Number(sc.daily_save_velocity) : null,
        crawled_at: sc.crawled_at || null,
        updated_at: sc.updated_at || null
      };
    });

  return { snapshots, enrichedSnapshots, dailyTrajectory, rankingKeywordsFromMem };
}

export function buildCreatorContextPayload({
  creatorProfile = null,
  creatorTrackedRows = [],
  creatorUsername = '',
  boardName = '',
  boardNameDecoded = false,
  boardSlug = '',
  snapMeta = {}
}) {
  const competitorInfo = creatorProfile
    ? (() => {
        const monthlyReach = creatorProfile.monthly_reach != null ? Number(creatorProfile.monthly_reach) : null;
        const profileViews = creatorProfile.profile_views != null ? Number(creatorProfile.profile_views) : null;
        const totalPins = creatorProfile.total_pins != null ? Number(creatorProfile.total_pins) : null;
        const totalBoards = creatorProfile.total_boards != null ? Number(creatorProfile.total_boards) : null;
        const followerCount = creatorProfile.follower_count != null ? Number(creatorProfile.follower_count) : null;
        const lastSyncedAt = repoSafeIsoDate(creatorProfile.last_synced_at);
        const decodedDisplayName = creatorProfile.display_name ? decodeHtmlEntities(creatorProfile.display_name) : null;
        return {
          id: creatorProfile.id,
          competitor_id: creatorProfile.id,
          username: creatorProfile.username,
          competitor_username: creatorProfile.username,
          display_name: decodedDisplayName,
          avatar_url: decodeSafeOptionalImageUrl(creatorProfile.avatar_url),
          tracking_mode: creatorProfile.tracking_mode || 'pulse_only',
          is_active: creatorProfile.is_active !== false,
          competitor_active: creatorProfile.is_active !== false,
          monthly_reach: monthlyReach,
          total_audience: monthlyReach,
          profile_views: profileViews,
          impressions: profileViews,
          total_pins: totalPins,
          total_boards: totalBoards,
          follower_count: followerCount,
          followers: followerCount,
          delta_reach_24h: creatorProfile.delta_reach_24h != null ? Number(creatorProfile.delta_reach_24h) : 0,
          reach_delta_7d: creatorProfile.reach_delta_7d != null ? Number(creatorProfile.reach_delta_7d) : 0,
          delta_views_24h: creatorProfile.delta_views_24h != null ? Number(creatorProfile.delta_views_24h) : 0,
          views_delta_7d: creatorProfile.views_delta_7d != null ? Number(creatorProfile.views_delta_7d) : 0,
          delta_pins_24h: creatorProfile.delta_pins_24h != null ? Number(creatorProfile.delta_pins_24h) : 0,
          pins_delta_7d: creatorProfile.pins_delta_7d != null ? Number(creatorProfile.pins_delta_7d) : 0,
          delta_boards_24h: creatorProfile.delta_boards_24h != null ? Number(creatorProfile.delta_boards_24h) : 0,
          boards_delta_7d: creatorProfile.boards_delta_7d != null ? Number(creatorProfile.boards_delta_7d) : 0,
          activity_status: creatorProfile.activity_status || null,
          last_synced_at: lastSyncedAt,
          is_synced: Boolean(lastSyncedAt),
          metadata: creatorProfile.metadata ? sanitizeDossierSnapMeta(creatorProfile.metadata) : null
        };
      })()
    : null;

  const creatorTrackedPins = (Array.isArray(creatorTrackedRows) ? creatorTrackedRows : []).map((row) => ({
    workspace_id: Number(row.workspace_id || 1),
    competitor_id: Number(row.competitor_id),
    pin_id: toSafePrimitiveString(row.pin_id),
    enrollment_source: toSafePrimitiveString(row.enrollment_source) || 'manual_filter',
    source_folder_id: row.source_folder_id != null ? Number(row.source_folder_id) : null,
    source_folder_name: row.source_folder_name ? decodeHtmlEntities(row.source_folder_name) : null,
    creator_username: row.creator_username || null,
    creator_display_name: row.creator_display_name ? decodeHtmlEntities(row.creator_display_name) : null,
    is_active: row.is_active !== false,
    enrolled_at: repoSafeIsoDate(row.enrolled_at),
    updated_at: repoSafeIsoDate(row.updated_at)
  }));

  const resolvedDisplayName = competitorInfo?.display_name
    || creatorTrackedPins[0]?.creator_display_name
    || (snapMeta.pinner?.full_name ? decodeWireTextOnce(snapMeta.pinner.full_name, isWireDecoded(snapMeta.pinner)) : null)
    || (snapMeta.origin_pinner?.full_name ? decodeWireTextOnce(snapMeta.origin_pinner.full_name, isWireDecoded(snapMeta.origin_pinner)) : null)
    || null;

  const safeCreatorUser = normalizePinterestUsername(creatorUsername);
  const safeBoardSlug = toSafePrimitiveString(boardSlug).trim();
  const pillar1CreatorContext = {
    creator_username: safeCreatorUser,
    creator_display_name: resolvedDisplayName,
    creator_url: safeCreatorUser ? `https://www.pinterest.com/${safeCreatorUser}/` : null,
    board_name: decodeWireTextOnce(boardName || '', boardNameDecoded),
    board_slug: safeBoardSlug,
    board_url: sanitizeWireUrlOrRelativePath(snapMeta.board_url) || ((safeCreatorUser && safeBoardSlug) ? `https://www.pinterest.com/${safeCreatorUser}/${safeBoardSlug}/` : null),
    is_tracked_competitor: Boolean(competitorInfo),
    competitor_tracked: Boolean(competitorInfo),
    is_creator_tracked_pin: creatorTrackedPins.length > 0,
    creator_tracked_entries: creatorTrackedPins,
    competitor_profile: competitorInfo
  };

  return { competitorInfo, creatorTrackedPins, pillar1CreatorContext };
}
