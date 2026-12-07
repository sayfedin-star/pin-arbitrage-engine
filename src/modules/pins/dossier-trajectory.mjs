/**
 * src/modules/pins/dossier-trajectory.mjs
 *
 * Snapshot deduplication, intraday checkpoint merging, `daily_repin_velocity` preservation,
 * canonical `#19 §6` `trajectory.daily_rows[]` (`order: 'desc'`) projection, and Dual-SERP
 * (`Auth` + `Guest`) ranking keyword extraction (`< 390 LOC`).
 */

import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';
import {
  repoSafeIsoDate, formatUtcDate, sanitizeDossierSnapMeta
} from './dossier-normalizers.mjs';
import { pickFirstPositiveRank, buildRankingKeywordsFromSerp } from './dossier-creator-context.mjs';

function toNullNum(v) {
  return (v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
}

function parseOptionalBool(v) {
  return typeof v === 'boolean' ? v : undefined;
}

function mergeHydratedFlag(curr, next) {
  if (curr === true || next === true) return true;
  if (curr === false || next === false) return false;
  return undefined;
}

export function projectCanonicalDailyRow(row) {
  const isBaseline = Boolean(row.is_baseline);
  return {
    snapshot_date: row.snapshot_date,
    recorded_at: row.recorded_at || row.updated_at || row.crawled_at || null,
    snapshot_id: toSafePrimitiveString(row.snapshot_id || row.row_key) || row.snapshot_date,
    is_intraday_checkpoint: Boolean(row.is_intraday_checkpoint),
    is_baseline: isBaseline,
    is_hydration_jump: Boolean(row.is_hydration_jump),
    save_count: toNullNum(row.save_count),
    repin_count: toNullNum(row.repin_count),
    comment_count: Number(row.comment_count || 0),
    share_count: Number(row.share_count || 0),
    reaction_count: Number(row.reaction_count || 0),
    daily_save_velocity: isBaseline ? null : toNullNum(row.daily_save_velocity),
    daily_repin_velocity: isBaseline ? null : toNullNum(row.daily_repin_velocity),
    window_24h_delta: isBaseline ? null : toNullNum(row.window_24h_delta),
    window_24h_velocity: isBaseline ? null : toNullNum(row.window_24h_velocity),
    ranking_keywords: Array.isArray(row.ranking_keywords) ? row.ranking_keywords : []
  };
}

export function buildDossierSnapshotsAndTrajectory({
  cleanPinId,
  masterRecord,
  trajectoryRows = [],
  hubSerpRows = [],
  wsAnchorDate = null,
  focusedKeywordId = null
}) {
  const anchorIso = wsAnchorDate ? formatUtcDate(wsAnchorDate) : null;
  const snapshotMap = new Map();
  const existingSnapshotDates = new Set();

  for (const s of trajectoryRows) {
    const sDate = formatUtcDate(s.snapshot_date);
    if (!sDate || (anchorIso && sDate < anchorIso)) continue;
    existingSnapshotDates.add(sDate);
    const dedupKey = `${sDate}_${s.keyword_id || 'global'}`;
    snapshotMap.set(dedupKey, {
      ...s,
      ...(anchorIso && sDate <= anchorIso ? { daily_save_velocity: null, daily_repin_velocity: null } : {}),
      ...(s.keyword_name ? { keyword_name: decodeWireTextOnce(s.keyword_name, isWireDecoded(s)) } : {}),
      ...(s.image_url != null ? { image_url: sanitizeHttpUrl(s.image_url, { allowRelative: false }) } : {}),
      ...(s.destination_url != null ? { destination_url: sanitizeDestinationUrl(s.destination_url) } : {}),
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

  // Attach SERP rank metadata from hubSerpRows to matching dates without overwriting historical snapshots
  for (const sc of hubSerpRows) {
    const crawlDate = sc.crawled_at || sc.updated_at;
    const crawlIso = formatUtcDate(crawlDate);
    const canUseCrawlDate = crawlIso && (!anchorIso || crawlIso >= anchorIso) && !deletedSnapshotDates.has(crawlIso) && (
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
        rank_position: sc.rank_position ?? null,
        guest_rank_position: sc.guest_rank_position ?? null,
        last_known_rank: sc.last_known_rank ?? sc.last_known_guest_rank ?? null,
        last_known_guest_rank: sc.last_known_guest_rank ?? null,
        serp_presence: sc.serp_presence || null,
        is_displaced: Boolean(sc.is_displaced),
        is_hydrated: parseOptionalBool(sc.is_hydrated) ?? (isLatestDate ? parseOptionalBool(masterRecord?.is_hydrated) : undefined),
        save_count: sc.save_count != null ? Number(sc.save_count) : fallbackSaveCount,
        repin_count: sc.repin_count != null ? Number(sc.repin_count) : fallbackRepinCount,
        comment_count: sc.comment_count != null ? Number(sc.comment_count) : (isLatestDate ? Number(masterRecord?.comment_count || 0) : 0),
        share_count: sc.share_count != null ? Number(sc.share_count) : (isLatestDate ? Number(masterRecord?.share_count || 0) : 0),
        reaction_count: sc.reaction_count != null ? Number(sc.reaction_count) : (isLatestDate ? Number(masterRecord?.reaction_count || 0) : 0),
        daily_save_velocity: (anchorIso && crawlIso <= anchorIso)
          ? null
          : ((sc.daily_save_velocity !== undefined && sc.daily_save_velocity !== null)
            ? Number(sc.daily_save_velocity)
            : (isLatestDate && masterRecord?.daily_save_velocity != null ? Number(masterRecord.daily_save_velocity) : null)),
        daily_repin_velocity: (anchorIso && crawlIso <= anchorIso)
          ? null
          : ((sc.daily_repin_velocity !== undefined && sc.daily_repin_velocity !== null)
            ? Number(sc.daily_repin_velocity)
            : (isLatestDate && masterRecord?.daily_repin_velocity != null ? Number(masterRecord.daily_repin_velocity) : null)),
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
        if (livePoint.guest_rank_position != null) existing.guest_rank_position = livePoint.guest_rank_position;
        if (livePoint.last_known_rank != null) existing.last_known_rank = livePoint.last_known_rank;
        if (livePoint.last_known_guest_rank != null) existing.last_known_guest_rank = livePoint.last_known_guest_rank;
        if (livePoint.serp_presence != null) existing.serp_presence = livePoint.serp_presence;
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
    const targetStr = masterCrawlIso || formatUtcDate(new Date());
    const isAllowedByAnchor = Boolean(targetStr) && (!anchorIso || targetStr >= anchorIso);
    const hasDateInMap = Boolean(masterCrawlIso) && Array.from(snapshotMap.values()).some((s) => formatUtcDate(s.snapshot_date) === masterCrawlIso);
    const shouldAppendMasterLive = isAllowedByAnchor && (
      (snapshotMap.size === 0 && !deletedSnapshotDates.has(targetStr)) || (
        Boolean(masterCrawlIso) &&
        !deletedSnapshotDates.has(masterCrawlIso) &&
        !hasDateInMap &&
        Number(masterRecord.save_count || 0) > 0 &&
        Boolean(maxSnapshotDateInMap) &&
        masterCrawlIso > maxSnapshotDateInMap
      )
    );
    if (shouldAppendMasterLive) {
      const masterTs = repoSafeIsoDate(masterRecord.last_scraped_at) || repoSafeIsoDate(masterRecord.updated_at) || new Date().toISOString();
      snapshotMap.set(`${targetStr}_global`, {
        pin_id: cleanPinId,
        keyword_id: null,
        keyword_name: null,
        snapshot_date: targetStr,
        rank_position: null,
        guest_rank_position: null,
        last_known_rank: null,
        last_known_guest_rank: null,
        is_displaced: false,
        is_hydrated: parseOptionalBool(masterRecord.is_hydrated),
        save_count: masterRecord.save_count != null ? Number(masterRecord.save_count) : null,
        repin_count: masterRecord.repin_count != null ? Number(masterRecord.repin_count) : null,
        comment_count: Number(masterRecord.comment_count || 0),
        share_count: Number(masterRecord.share_count || 0),
        reaction_count: Number(masterRecord.reaction_count || 0),
        daily_save_velocity: (anchorIso && targetStr <= anchorIso)
          ? null
          : (masterRecord.daily_save_velocity != null ? Number(masterRecord.daily_save_velocity) : null),
        daily_repin_velocity: (anchorIso && targetStr <= anchorIso)
          ? null
          : (masterRecord.daily_repin_velocity != null ? Number(masterRecord.daily_repin_velocity) : null),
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
    const kwSerpRow = kid ? serpByKeyword.get(kid) : null;

    const activeSlotRank = pickFirstPositiveRank(s.rank_position, s.guest_rank_position);
    const hasValidPositiveRank = activeSlotRank !== null;
    const hasSerpContext = Boolean(kid || s.keyword_name || serpMatch);

    let isDisplaced = false;
    let rankPosition = null;
    let lastKnownRank = null;

    if (hasSerpContext) {
      if (isToday) {
        if (s.is_displaced || serpMatch?.is_displaced || !hasValidPositiveRank) {
          isDisplaced = true;
          rankPosition = null;
          lastKnownRank = pickFirstPositiveRank(
            s.last_known_rank, s.last_known_guest_rank,
            serpMatch?.last_known_rank, serpMatch?.last_known_guest_rank,
            serpMatch?.prev_rank_position, serpMatch?.prev_guest_rank_position,
            serpMatch?.rank_position, serpMatch?.guest_rank_position
          );
        } else {
          isDisplaced = false;
          rankPosition = activeSlotRank;
          lastKnownRank = pickFirstPositiveRank(s.last_known_rank, s.last_known_guest_rank) ?? activeSlotRank;
        }
      } else if (s.is_displaced || !hasValidPositiveRank) {
        isDisplaced = Boolean(s.is_displaced);
        rankPosition = null;
        lastKnownRank = pickFirstPositiveRank(
          s.last_known_rank, s.last_known_guest_rank,
          kwSerpRow?.last_known_rank, kwSerpRow?.last_known_guest_rank,
          kwSerpRow?.prev_rank_position, kwSerpRow?.prev_guest_rank_position,
          kwSerpRow?.rank_position, kwSerpRow?.guest_rank_position,
          s.catalog_rank
        );
      } else {
        isDisplaced = false;
        rankPosition = activeSlotRank;
        lastKnownRank = pickFirstPositiveRank(s.last_known_rank, s.last_known_guest_rank) ?? activeSlotRank;
      }
    }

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
      guest_rank_position: isDisplaced ? null : pickFirstPositiveRank(s.guest_rank_position),
      last_known_rank: lastKnownRank,
      last_known_guest_rank: pickFirstPositiveRank(s.last_known_guest_rank, kwSerpRow?.last_known_guest_rank)
    };
  });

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
        is_hydrated: parseOptionalBool(s.is_hydrated),
        is_intraday_checkpoint: false,
        save_count: toNullNum(s.save_count),
        repin_count: toNullNum(s.repin_count),
        comment_count: Number(s.comment_count) || 0,
        share_count: Number(s.share_count) || 0,
        reaction_count: Number(s.reaction_count) || 0,
        daily_save_velocity: toNullNum(s.daily_save_velocity),
        daily_repin_velocity: toNullNum(s.daily_repin_velocity),
        ranking_keywords: [],
        crawled_at: crawlTs,
        updated_at: updatedTs
      });
    }
    const day = dailyMap.get(dateKey);
    day.is_hydrated = mergeHydratedFlag(day.is_hydrated, parseOptionalBool(s.is_hydrated));
    const isDayNewer = Boolean(crawlTs && (!day.crawled_at || new Date(crawlTs).getTime() >= new Date(day.crawled_at).getTime()));
    if (isDayNewer) {
      day.crawled_at = crawlTs;
      day.updated_at = updatedTs;
      day.recorded_at = updatedTs || crawlTs;
    }
    day.save_count = mergeMetric(day.save_count, toNullNum(s.save_count), isDayNewer);
    day.repin_count = mergeMetric(day.repin_count, toNullNum(s.repin_count), isDayNewer);
    day.daily_save_velocity = mergeMetric(day.daily_save_velocity, toNullNum(s.daily_save_velocity), isDayNewer);
    day.daily_repin_velocity = mergeMetric(day.daily_repin_velocity, toNullNum(s.daily_repin_velocity), isDayNewer);
    day.comment_count = Math.max(day.comment_count, Number(s.comment_count) || 0);
    day.share_count = Math.max(day.share_count, Number(s.share_count) || 0);
    day.reaction_count = Math.max(day.reaction_count, Number(s.reaction_count) || 0);
    if (s.keyword_name) {
      const kwSerp = s.keyword_id ? serpByKeyword.get(Number(s.keyword_id)) : null;
      const activePos = pickFirstPositiveRank(s.rank_position, s.guest_rank_position);
      const effDisplaced = Boolean(s.is_displaced) || activePos === null;
      const liveRank = effDisplaced ? null : activePos;
      const vaultRank = effDisplaced
        ? (pickFirstPositiveRank(
            s.last_known_rank, s.last_known_guest_rank,
            kwSerp?.last_known_rank, kwSerp?.last_known_guest_rank,
            kwSerp?.rank_position, kwSerp?.guest_rank_position
          ) ?? 100)
        : null;
      const kwObj = {
        keyword_id: s.keyword_id,
        keyword: s.keyword_name,
        rank: effDisplaced ? vaultRank : liveRank,
        rank_position: effDisplaced ? null : pickFirstPositiveRank(s.rank_position),
        guest_rank_position: effDisplaced ? null : pickFirstPositiveRank(s.guest_rank_position),
        last_known_rank: vaultRank,
        last_known_guest_rank: pickFirstPositiveRank(s.last_known_guest_rank, kwSerp?.last_known_guest_rank),
        is_displaced: effDisplaced,
        live_serp_rank: liveRank,
        vault_rank: vaultRank
      };
      const existingKwIdx = day.ranking_keywords.findIndex((k) => (
        (k.keyword_id && s.keyword_id && k.keyword_id === s.keyword_id) ||
        (String(k.keyword || '').toLowerCase() === String(s.keyword_name || '').toLowerCase())
      ));
      if (existingKwIdx >= 0) day.ranking_keywords[existingKwIdx] = kwObj;
      else day.ranking_keywords.push(kwObj);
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
    if (!cpDate || (anchorIso && cpDate < anchorIso) || deletedSnapshotDates.has(cpDate) || (cpId && deletedSnapshotDates.has(cpId))) continue;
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
      is_hydrated: parseOptionalBool(cp.is_hydrated) ?? parentDay?.is_hydrated,
      is_intraday_checkpoint: true,
      save_count: cpSaves,
      repin_count: cpRepins,
      comment_count: Number(cp.comment_count || parentDay?.comment_count || 0),
      share_count: Number(cp.share_count || parentDay?.share_count || 0),
      reaction_count: Number(cp.reaction_count || parentDay?.reaction_count || 0),
      daily_save_velocity: null,
      daily_repin_velocity: null,
      ranking_keywords: parentDay?.ranking_keywords ? [...parentDay.ranking_keywords] : []
    });
  }

  const rawDailyTrajectory = trajectoryEntries.sort((a, b) => {
    const dCmp = String(b.snapshot_date || '').localeCompare(String(a.snapshot_date || ''));
    if (dCmp !== 0) return dCmp;
    return String(b.recorded_at || b.updated_at || '').localeCompare(String(a.recorded_at || a.updated_at || ''));
  });

  const rankingKeywords = buildRankingKeywordsFromSerp(hubSerpRows, kwMap, focusedKeywordId);

  return { dailyRows: rawDailyTrajectory, rankingKeywords };
}
