/**
 * Global 24-Hour Algorithmic Pulse Cross-Table Pin Merger & Velocity Scorer
 * Extracted from src/modules/pulse/service.mjs.
 *
 * Pure module depending on ../../domain/pin-intelligence.mjs, ../../lib/math.mjs,
 * and ./pulse-normalizers.mjs.
 */

import { isSyntheticGarbageTitle } from '../../domain/pin-intelligence.mjs';
import { computeAnscombeInflectionScore } from '../../lib/math.mjs';
import {
  fastParseIsoDateMs,
  fastNum,
  makeActivePinSortComparator,
  SKELETON_REPIN_MIN_THRESHOLD,
  mergePinIntoMap
} from './pulse-normalizers.mjs';

/**
 * Merges active SERP, campaign tracked, displaced vault, viral creator, and PinArchive winner rows
 * into a deduplicated pool, computes unified 24h/windowed velocity, Anscombe inflection scores,
 * vacuum hijack flags, and returns the sorted `allActivePins` pool + aggregate counters.
 */
export function mergeAndScorePulsePins({
  activeSerpRows,
  campaignTrackedRows,
  vaultPins,
  creatorViralRows,
  paWinners,
  vacuumRows,
  folderIdNum,
  windowParam,
  nowMs
}) {
  // Vacuum Keyword Map for rapid lookup
  const vacuumKwMap = new Map();
  for (let i = 0; i < vacuumRows.length; i++) {
    const v = vacuumRows[i];
    vacuumKwMap.set(Number(v.keyword_id), v);
  }

  // Unified Cross-Table Merge into pinMap (Active SERP + Campaign Tracked + Displaced Vault + Creator Viral)
  const pinMap = new Map();
  const keywordPinStats = new Map();
  const keywordFoldersMap = new Map();

  for (const row of activeSerpRows) {
    const pid = String(row.pin_id);
    const kid = Number(row.keyword_id);

    if (kid > 0 && Array.isArray(row.folders) && row.folders.length > 0 && !keywordFoldersMap.has(kid)) {
      keywordFoldersMap.set(kid, row.folders);
    }

    // Aggregate keyword stats (only for authentic SERP keywords)
    if (kid > 0) {
      let kwStats = keywordPinStats.get(kid);
      if (!kwStats) {
        kwStats = {
          keyword_id: kid,
          keyword_text: row.keyword_text || '',
          active_pins_count: 0,
          total_velocity: 0,
          top_pin: null
        };
        keywordPinStats.set(kid, kwStats);
      }
      kwStats.active_pins_count++;
      const rowVel = (typeof row.daily_save_velocity === 'number') ? row.daily_save_velocity : fastNum(row.daily_save_velocity);
      kwStats.total_velocity += rowVel;
      if (!kwStats.top_pin || rowVel > kwStats.top_pin.daily_save_velocity) {
        kwStats.top_pin = {
          pin_id: pid,
          title: row.title || '',
          image_url: row.image_url || '',
          save_count: (typeof row.save_count === 'number') ? row.save_count : fastNum(row.save_count),
          daily_save_velocity: rowVel
        };
      }
    }

    mergePinIntoMap(pinMap, row, 'active_serp', keywordFoldersMap);
  }

  // Merge Active Campaign Tracked Pins (Newborn / Creator / Related / Manual) into unified surge pool
  for (const tp of (campaignTrackedRows || [])) {
    mergePinIntoMap(pinMap, tp, 'campaign_tracked', keywordFoldersMap);
  }

  // Merge Displaced Vault Surges (top 250) into unified surge pool
  for (const vp of vaultPins) {
    mergePinIntoMap(pinMap, vp, 'vault_surge', keywordFoldersMap);
  }

  // Merge Creator Viral Pins (top 150) into unified surge pool
  for (const cp of (creatorViralRows || [])) {
    const pid = String(cp.pin_id);
    if (!folderIdNum || pinMap.has(pid)) {
      mergePinIntoMap(pinMap, cp, 'creator_feed', keywordFoldersMap);
    }
  }

  // Merge Top 100 Qualified PinArchive Winners into unified surge pool [Round 16 Gate 5.3]
  const scopedPaWinners = folderIdNum
    ? (paWinners || []).filter((pa) => pinMap.has(String(pa.pin_id)))
    : (paWinners || []);
  for (const pa of scopedPaWinners) {
    mergePinIntoMap(pinMap, pa, 'pinarchive_winner', keywordFoldersMap);
  }

  // Process Merged Pins & Compute Unified 24h Velocity
  const allActivePins = [];
  const paPinsList = [];
  let totalSavesVelocity = 0;
  let totalRepinsDelta = 0;
  let pinsGainingCount = 0;
  let freshRocketCount = 0;
  let bridgePinsCount = 0;

  for (const p of pinMap.values()) {
    if (p.is_repin === true) continue;
    if (p.sources.includes('pinarchive_winner')) {
      paPinsList.push(p);
    }
    const overlapCount = p.keywords.length;
    if (overlapCount >= 2) bridgePinsCount++;

    const folders = p.folderList;
    const folderOverlapCount = folders.length;
    const bestRank = p.best_rank;
    const rankClimb24h = (p.best_prev_rank != null && bestRank != null) ? (p.best_prev_rank - bestRank) : 0;

    // Calculate Age
    let pinAgeDays = null;
    if (p.created_at_pinterest) {
      const createdMs = fastParseIsoDateMs(p.created_at_pinterest);
      if (Number.isFinite(createdMs)) {
        pinAgeDays = createdMs <= nowMs ? Math.floor((nowMs - createdMs) / 86400000) : 0;
      }
    }
    const isFresh14d = pinAgeDays !== null ? (pinAgeDays <= 14) : false;
    const isFresh30d = pinAgeDays !== null ? (pinAgeDays <= 30) : false;
    p.pin_age_days = pinAgeDays;
    p.is_fresh_14d = isFresh14d;
    p.is_fresh_30d = isFresh30d;
    p.lifetime_velocity = (pinAgeDays !== null && pinAgeDays > 0 && p.save_count !== null)
      ? Math.round((p.save_count / pinAgeDays) * 10) / 10
      : null;

    // Strictly Save-Only 24h / 3d Gains (NEVER mixes repin deltas into save gains; preserves NULL on Day 1)
    const pVelNum = p.daily_save_velocity ?? 0;
    const pDeltaSavesNum = p.delta_saves_24h ?? 0;
    const pDeltaRepinsNum = p.delta_repins_24h ?? 0;
    const isPostMergeSkeletonRepinJump = p.delta_repins_24h !== null && (
      (p.repin_count >= SKELETON_REPIN_MIN_THRESHOLD && pDeltaRepinsNum >= p.repin_count && pVelNum === 0 && pDeltaSavesNum === 0) ||
      (
        p.repin_count >= 200 &&
        pDeltaRepinsNum >= 150 &&
        (p.repin_count - pDeltaRepinsNum) <= Math.max(60, p.repin_count * 0.05) &&
        pVelNum < pDeltaRepinsNum * 0.15 &&
        pDeltaSavesNum < pDeltaRepinsNum * 0.15
      )
    );
    if (isPostMergeSkeletonRepinJump) {
      p.delta_repins_24h = 0;
    }

    let effectiveSaves24h = null;
    if (p.daily_save_velocity !== null && p.delta_saves_24h !== null) {
      if (p.delta_saves_24h > 0 && p.daily_save_velocity > 0 && p.daily_save_velocity < p.delta_saves_24h * 5) {
        effectiveSaves24h = Math.max(p.daily_save_velocity, p.delta_saves_24h);
      } else {
        effectiveSaves24h = p.daily_save_velocity > 0 ? p.daily_save_velocity : p.delta_saves_24h;
      }
    } else if (p.daily_save_velocity !== null) {
      effectiveSaves24h = p.daily_save_velocity;
    } else if (p.delta_saves_24h !== null) {
      effectiveSaves24h = p.delta_saves_24h;
    }

    const effective24hGain = effectiveSaves24h;
    p.effective_24h_gain = effective24hGain;

    let windowSavesGain = effectiveSaves24h;
    if (windowParam === '3d') {
      if (p.gains_3d !== null) {
        windowSavesGain = effectiveSaves24h !== null ? Math.max(p.gains_3d, effectiveSaves24h) : p.gains_3d;
      } else {
        windowSavesGain = effectiveSaves24h;
      }
    }
    p.window_saves_gain = windowSavesGain;
    p.is_day1 = Boolean(p.is_day1_blocked && effectiveSaves24h === null && windowSavesGain === null);
    const effectiveMomentum = windowSavesGain;

    // Single-pass Anscombe & algorithmic velocity acceleration via SSOT math (uses precomputed p.pin_age_days)
    const anscombeScores = computeAnscombeInflectionScore({
      ...p,
      daily_save_velocity: p.daily_save_velocity ?? 0,
      delta_saves_24h: p.delta_saves_24h ?? 0,
      delta_repins_24h: p.delta_repins_24h ?? 0
    });
    const accelerationRatio = anscombeScores.acceleration_score;
    const isAccelerating = accelerationRatio >= 1.5;

    p.anscombe_z_gain = anscombeScores.anscombe_z_gain;
    p.repin_lead_score = anscombeScores.repin_lead_score;
    const hasCompetitorBoard = Boolean(
      (p.sources && p.sources.includes('creator_feed')) ||
      (p.board_name && p.board_name.trim().length > 0 && p.creator_username)
    );
    p.breakout_score = anscombeScores.breakout_score;

    const urlLeverageRatio = (p.url_global_saves > 0 && (p.save_count || 0) > 0)
      ? Math.round((p.url_global_saves / (p.save_count || 1)) * 100) / 100
      : 1.0;

    p.is_hydrated = typeof p.db_is_hydrated === 'boolean'
      ? p.db_is_hydrated
      : Boolean(p.image_url || (p.title && !isSyntheticGarbageTitle(p.title)));
    p.is_hydrated_int = p.is_hydrated ? 1 : 0;

    // True Domainless Viral Pins: true ONLY when hydrated & linkless with no authentic external domain [Fix 2.5 SSOT]
    const domLower = String(p.clean_domain || p.domain || '').trim().toLowerCase();
    const isPinterestHost = /(^|\.)(pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$/i.test(domLower);
    const isLinklessPlaceholder = (
      !domLower ||
      domLower === 'uploaded by user' ||
      domLower === 'uploaded-by-user' ||
      domLower === 'uploaded by pinner' ||
      domLower === 'organic' ||
      isPinterestHost
    );
    const isDomainless = Boolean(
      p.is_hydrated &&
      (
        (p.clean_domain === null && p.is_linkless === true) ||
        (p.is_linkless !== false && isLinklessPlaceholder && !p.destination_url)
      )
    );
    p.is_domainless_viral = isDomainless;

    // Vacuum Target Check
    let isVacuumHijackTarget = false;
    for (let i = 0; i < p.keywords.length; i++) {
      const vInfo = vacuumKwMap.get(p.keywords[i].keyword_id);
      if (vInfo && vInfo.displaced_top10_24h_count > 0) {
        if (bestRank != null && (bestRank <= 15 || effective24hGain > 0 || rankClimb24h > 0)) {
          isVacuumHijackTarget = true;
          break;
        }
      }
    }

    const hasSaveGain = Boolean(
      (effective24hGain !== null && effective24hGain > 0) ||
      (p.daily_save_velocity !== null && p.daily_save_velocity > 0) ||
      (windowSavesGain !== null && windowSavesGain > 0)
    );
    if (p.is_hydrated && hasSaveGain) {
      const gainForTotals = windowParam === '3d' ? (windowSavesGain ?? 0) : (effectiveSaves24h ?? 0);
      totalSavesVelocity += gainForTotals;
      totalRepinsDelta += Math.max(0, p.delta_repins_24h ?? 0);
      pinsGainingCount++;
      if (isFresh14d) freshRocketCount++;
    }

    const cleanAnnotations = p.cleanAnnotations;
    const trackedSources = Array.isArray(p.tracked_sources) ? p.tracked_sources : [];
    const explicitSurface = typeof p.discovery_surface === 'string' ? p.discovery_surface.trim().toLowerCase() : '';
    let discoverySurface = (explicitSurface === 'newborn' || explicitSurface === 'related' || explicitSurface === 'vault')
      ? explicitSurface
      : null;
    if (!discoverySurface) {
      if (trackedSources.includes('newborn')) discoverySurface = 'newborn';
      else if (trackedSources.includes('related')) discoverySurface = 'related';
      else if (p.sources && p.sources.includes('vault_surge')) discoverySurface = 'vault';
    }
    const cleanMethod = typeof p.creation_method === 'string' ? p.creation_method.trim() : '';

    // Augment p in-place
    p.pin_age_days = pinAgeDays;
    p.is_fresh_14d = isFresh14d;
    p.is_fresh_30d = isFresh30d;
    p.creation_method = (cleanMethod && cleanMethod.toLowerCase() !== 'unhydrated_stub') ? cleanMethod : 'pinterest_platform';
    p.tracked_sources = trackedSources;
    p.discovery_surface = discoverySurface;
    p.effective_24h_momentum = effectiveMomentum !== null ? (Math.round(effectiveMomentum * 100) / 100) : null;
    p.acceleration_ratio = accelerationRatio;
    p.is_accelerating = isAccelerating;
    p.competitor_board_presence = hasCompetitorBoard;
    p.overlap_count = overlapCount;
    p.folder_overlap_count = folderOverlapCount;
    p.best_rank = bestRank;
    p.rank_climb_24h = rankClimb24h;
    p.is_vacuum_hijack_target = isVacuumHijackTarget;
    p.cleanAnnotations = cleanAnnotations;
    p.folders = folders;
    p.url_leverage_ratio = urlLeverageRatio;
    p.keyword_text = p.keywords[0]?.keyword_text || p.seed_keyword_text || '';
    p.keyword_slug = p.keywords[0]?.keyword_slug || '';

    allActivePins.push(p);
  }

  // Sort All Active Pins by Hydration Status and active timeframe window comparator
  allActivePins.sort(makeActivePinSortComparator(windowParam));

  return {
    allActivePins,
    paPinsList,
    scopedPaWinners,
    vacuumKwMap,
    keywordPinStats,
    totalSavesVelocity,
    totalRepinsDelta,
    pinsGainingCount,
    freshRocketCount,
    bridgePinsCount
  };
}
