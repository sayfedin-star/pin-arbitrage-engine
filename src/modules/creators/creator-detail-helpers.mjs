/**
 * src/modules/creators/creator-detail-helpers.mjs
 *
 * Pure formatting, monotonic snapshot healing, age & velocity helpers for `creator-detail-service.mjs`.
 */

import { PINTEREST_CEILING_VALUE, sanitizeCeilingDelta, sanitizeDestinationUrl } from '../../core/pinterest/index.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { assertSafeSqlColumn } from '../../lib/sql-guards.mjs';

const safeDateMs = (raw) => {
  if (!raw) return NaN;
  if (raw instanceof Date) return raw.getTime();
  const s = toSafePrimitiveString(raw).trim();
  return s ? Date.parse(s) : NaN;
};

export function decodeOptionalUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  return sanitizeDestinationUrl(raw) || null;
}

export function computeBoardAgeDays(boardCreatedAt) {
  const ms = safeDateMs(boardCreatedAt);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((Date.now() - ms) / 86_400_000));
}

export function healMonotonicSnapshots(snapshots, profile) {
  const profReach = Number(profile.monthly_reach || 0);
  const profViews = Number(profile.profile_views || 0);
  let runningMaxReach = profReach > PINTEREST_CEILING_VALUE ? profReach : 0;
  let runningMaxViews = profViews > PINTEREST_CEILING_VALUE ? profViews : 0;
  let lastValidReach = profReach > 0 ? profReach : 0;
  let lastValidViews = profViews > 0 ? profViews : 0;
  let lastValidPins = Number(profile.total_pins || 0) > 0 ? Number(profile.total_pins) : 0;
  let lastValidBoards = Number(profile.total_boards || 0) > 0 ? Number(profile.total_boards) : 0;

  for (const snap of (snapshots || [])) {
    const r = Number(snap.monthly_reach || 0);
    const v = Number(snap.profile_views || 0);
    const p = Number(snap.total_pins || 0);
    const b = Number(snap.total_boards || 0);
    if (r <= 0 && lastValidReach > 0) snap.monthly_reach = lastValidReach;
    else if (r === PINTEREST_CEILING_VALUE && runningMaxReach > PINTEREST_CEILING_VALUE) snap.monthly_reach = runningMaxReach;
    else if (r > 0) { lastValidReach = r; if (r > runningMaxReach) runningMaxReach = r; }

    if (v <= 0 && lastValidViews > 0) snap.profile_views = lastValidViews;
    else if (v === PINTEREST_CEILING_VALUE && runningMaxViews > PINTEREST_CEILING_VALUE) snap.profile_views = runningMaxViews;
    else if (v > 0) { lastValidViews = v; if (v > runningMaxViews) runningMaxViews = v; }

    if (p <= 0 && lastValidPins > 0) snap.total_pins = lastValidPins;
    else if (p > 0) lastValidPins = p;

    if (b <= 0 && lastValidBoards > 0) snap.total_boards = lastValidBoards;
    else if (b > 0) lastValidBoards = b;
  }

  return { runningMaxReach, runningMaxViews };
}

export function computeCreatorDetailSummary({ profile, profileMeta, boards, snapshots, aggStats }) {
  const formatDate = (ms) => new Date(ms).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  const toIsoOrNull = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
  let strategyAgeDays = 0;
  let oldestBoardDateStr = 'No boards yet';
  const oldestBoard = boards.reduce((oldest, b) => {
    if (b?.board_id === null || String(b?.board_id || '').startsWith('cb-')) return oldest;
    const dTime = safeDateMs(b.board_created_at);
    if (!Number.isFinite(dTime)) return oldest;
    return !oldest || dTime < oldest.time ? { time: dTime } : oldest;
  }, null);
  const oldestBoardAt = oldestBoard?.time ? toIsoOrNull(oldestBoard.time) : null;
  const earliestDatedPinMs = safeDateMs(aggStats.earliest_dated_pin_at ?? aggStats.earliest_pin_at);
  const oldestIndexedPinAt = Number.isFinite(earliestDatedPinMs) ? toIsoOrNull(earliestDatedPinMs) : null;

  if (oldestBoard?.time) {
    strategyAgeDays = Math.max(0, Math.floor((Date.now() - oldestBoard.time) / 86_400_000));
    oldestBoardDateStr = formatDate(oldestBoard.time);
  } else if (Number.isFinite(earliestDatedPinMs)) {
    strategyAgeDays = Math.max(0, Math.floor((Date.now() - earliestDatedPinMs) / 86_400_000));
  }

  let accountAgeDays = strategyAgeDays;
  let accountCreatedDateStr = oldestBoardAt ? oldestBoardDateStr : (oldestIndexedPinAt ? formatDate(earliestDatedPinMs) : 'No boards yet');
  const metaCreatedMs = safeDateMs(profileMeta?.account_created_at);
  const earliestPinMs = safeDateMs(aggStats.earliest_dated_pin_at ?? aggStats.earliest_pin_at);
  const profileCreatedMs = safeDateMs(profile.created_at);
  if (Number.isFinite(metaCreatedMs)) {
    accountAgeDays = Math.max(0, Math.floor((Date.now() - metaCreatedMs) / 86_400_000));
    accountCreatedDateStr = formatDate(metaCreatedMs);
  } else if (Number.isFinite(earliestPinMs)) {
    const pDays = Math.max(0, Math.floor((Date.now() - earliestPinMs) / 86_400_000));
    if (pDays > accountAgeDays || accountAgeDays === 0) { accountAgeDays = pDays; accountCreatedDateStr = formatDate(earliestPinMs); }
  } else if (Number.isFinite(profileCreatedMs)) {
    accountAgeDays = Math.max(1, Math.floor((Date.now() - profileCreatedMs) / 86_400_000));
    accountCreatedDateStr = formatDate(profileCreatedMs);
  }

  const calcDelta = (c, p) => {
    const cv = Number(c) || 0; const pv = Number(p) || 0;
    const change = cv - pv;
    return { change, percent: pv > 0 ? Number(((change / pv) * 100).toFixed(1)) : 0 };
  };
  const calcCeilingDelta = (c, p) => {
    const cv = Number(c) || 0; const pv = Number(p) || 0;
    if (cv === PINTEREST_CEILING_VALUE || pv === PINTEREST_CEILING_VALUE) return { change: 0, percent: 0 };
    const change = sanitizeCeilingDelta(cv, pv, cv);
    return { change, percent: pv > 0 ? Number(((change / pv) * 100).toFixed(1)) : 0 };
  };
  const deltas = snapshots.length >= 2
    ? {
        reach: calcCeilingDelta(snapshots[snapshots.length - 1].monthly_reach, snapshots[snapshots.length - 2].monthly_reach),
        views: calcCeilingDelta(snapshots[snapshots.length - 1].profile_views, snapshots[snapshots.length - 2].profile_views),
        followers: calcDelta(snapshots[snapshots.length - 1].follower_count, snapshots[snapshots.length - 2].follower_count),
        pins: calcDelta(snapshots[snapshots.length - 1].total_pins, snapshots[snapshots.length - 2].total_pins)
      }
    : { reach: { change: 0, percent: 0 }, views: { change: 0, percent: 0 }, followers: { change: 0, percent: 0 }, pins: { change: 0, percent: 0 } };

  let pinningVelocity = '0.0'; let pinsAdded = 0; let daysSpan = 1; let pacingEstimate = 0;
  if (snapshots.length >= 2) {
    const dEarliest = Date.parse(String(snapshots[0].recorded_date || snapshots[0].created_at));
    const dLatest = Date.parse(String(snapshots[snapshots.length - 1].recorded_date || snapshots[snapshots.length - 1].created_at));
    daysSpan = Math.max(1, (Number.isFinite(dEarliest) && Number.isFinite(dLatest)) ? Math.round((dLatest - dEarliest) / 86_400_000) : 1);
    pinsAdded = Math.max(0, (Number(snapshots[snapshots.length - 1].total_pins) || 0) - (Number(snapshots[0].total_pins) || 0));
    const v = pinsAdded / daysSpan;
    pinningVelocity = Number.isFinite(v) ? v.toFixed(1) : '0.0';
    pacingEstimate = Math.round((Number(pinningVelocity) || 0) * 30);
  } else if (Number(aggStats.total_catalog_pins || 0) > 0) {
    const totalCatalog = Number(aggStats.total_catalog_pins || 0);
    const datedCount = Number(aggStats.dated_pins_count || 0);
    const safeSpan = Math.max(1.0, Number.isFinite(Number(aggStats.span_days)) ? Number(aggStats.span_days) : 1.0);
    daysSpan = Math.max(1, Math.round(safeSpan));
    pinsAdded = totalCatalog;
    const calcVel = datedCount > 0 ? (datedCount / safeSpan) : (totalCatalog / daysSpan);
    pinningVelocity = Number.isFinite(calcVel) ? calcVel.toFixed(1) : '0.0';
    pacingEstimate = Math.round((Number(pinningVelocity) || 0) * 30);
  }

  const winningPinsCount = Number(aggStats.winning_pins_count || 0);
  const totalCatalog = Number(aggStats.total_catalog_pins || 0);
  const winningHitRatePct = totalCatalog > 0 ? Number(((winningPinsCount / totalCatalog) * 100).toFixed(1)) : 0.0;
  const pinsPerWinner = (totalCatalog > 0 && winningPinsCount > 0) ? Number((totalCatalog / winningPinsCount).toFixed(1)) : null;

  let deltaSaves24h = Number(aggStats.pins_with_delta_saves || 0) > 0 && Number.isFinite(Number(aggStats.live_delta_saves_24h))
    ? Math.round(Number(aggStats.live_delta_saves_24h)) : null;
  let deltaRepins24h = Number(aggStats.pins_with_delta_repins || 0) > 0 && Number.isFinite(Number(aggStats.live_delta_repins_24h))
    ? Math.round(Number(aggStats.live_delta_repins_24h)) : null;
  if ((deltaSaves24h === null || deltaRepins24h === null) && snapshots.length >= 2) {
    const curr = snapshots[snapshots.length - 1]; const prev = snapshots[snapshots.length - 2];
    if (deltaSaves24h === null && curr.metadata && prev.metadata && (Number(curr.metadata.total_saves || 0) > 0 || Number(prev.metadata.total_saves || 0) > 0)) {
      deltaSaves24h = Number(curr.metadata.total_saves || 0) - Number(prev.metadata.total_saves || 0);
    }
    if (deltaRepins24h === null && curr.metadata && prev.metadata && (Number(curr.metadata.total_repins || 0) > 0 || Number(prev.metadata.total_repins || 0) > 0)) {
      deltaRepins24h = Number(curr.metadata.total_repins || 0) - Number(prev.metadata.total_repins || 0);
    }
  }

  let resolvedMonthlyReach = Number(profile.monthly_reach || 0);
  let resolvedProfileViews = Number(profile.profile_views || 0);
  if (resolvedMonthlyReach <= 0 && snapshots.length > 0) {
    const latestWithReach = [...snapshots].reverse().find((s) => Number(s.monthly_reach || 0) > 0);
    if (latestWithReach) resolvedMonthlyReach = Number(latestWithReach.monthly_reach);
  }
  if (resolvedProfileViews <= 0 && snapshots.length > 0) {
    const latestWithViews = [...snapshots].reverse().find((s) => Number(s.profile_views || 0) > 0);
    if (latestWithViews) resolvedProfileViews = Number(latestWithViews.profile_views);
  }

  const metaLastPinSaveMs = safeDateMs(profileMeta?.last_pin_save_time);
  const indexedLatestPinMs = safeDateMs(aggStats.latest_pin_at);
  const bestLastPinMs = Number.isFinite(metaLastPinSaveMs) && Number.isFinite(indexedLatestPinMs)
    ? Math.max(metaLastPinSaveMs, indexedLatestPinMs)
    : (Number.isFinite(metaLastPinSaveMs) ? metaLastPinSaveMs : (Number.isFinite(indexedLatestPinMs) ? indexedLatestPinMs : NaN));
  const lastPinAt = Number.isFinite(bestLastPinMs) ? toIsoOrNull(bestLastPinMs) : null;
  const latestPinDateStr = Number.isFinite(bestLastPinMs)
    ? formatDate(bestLastPinMs)
    : (profile.last_synced_at ? formatDate(Date.parse(String(profile.last_synced_at))) : '—');

  return {
    accountAgeDays, accountCreatedDateStr, strategyAgeDays, oldestBoardDateStr,
    oldestBoardAt, oldestIndexedPinAt, lastPinAt,
    deltas, pinningVelocity, pinsAdded, daysSpan, pacingEstimate,
    winningPinsCount, totalCatalog, winningHitRatePct, pinsPerWinner,
    deltaSaves24h, deltaRepins24h, resolvedMonthlyReach, resolvedProfileViews, latestPinDateStr
  };
}

/**
 * Canonical folder-scoping SQL predicate for creator pin catalog & totals queries.
 */
export function buildCreatorFolderScopeFilterSql(sql, {
  folderId = null,
  wid,
  numericId,
  pinIdExpr,
  clause = 'AND',
  includeCreatorTracked = true
} = {}) {
  if (folderId === null || folderId === undefined) return sql``;
  const safePinCol = assertSafeSqlColumn(pinIdExpr);
  const keyword = String(clause || 'AND').trim().toUpperCase() === 'WHERE' ? 'WHERE' : 'AND';
  const creatorTrackedBranchSql = includeCreatorTracked
    ? sql`OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_f WHERE wctp_f.workspace_id = ${wid} AND wctp_f.source_folder_id = ${folderId} AND wctp_f.pin_id = ${sql.unsafe(safePinCol)} AND wctp_f.is_active = TRUE)`
    : sql``;
  return sql`
    ${sql.unsafe(keyword)} (
      EXISTS (SELECT 1 FROM folder_competitor_items fci_f WHERE fci_f.folder_id = ${folderId} AND fci_f.workspace_id = ${wid} AND fci_f.competitor_id = ${numericId} AND fci_f.is_active = TRUE)
      OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_f WHERE ctp_f.workspace_id = ${wid} AND ctp_f.folder_id = ${folderId} AND ctp_f.pin_id = ${sql.unsafe(safePinCol)} AND ctp_f.is_active = TRUE)
      OR EXISTS (
        SELECT 1 FROM keyword_serp_positions ksp_f
        JOIN keyword_folder_items kfi_f ON kfi_f.keyword_id = ksp_f.keyword_id AND kfi_f.workspace_id = ${wid}
        WHERE ksp_f.workspace_id = ${wid} AND kfi_f.folder_id = ${folderId} AND ksp_f.pin_id = ${sql.unsafe(safePinCol)}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_f WHERE kip_f.workspace_id = ${wid} AND kip_f.keyword_id = ksp_f.keyword_id AND kip_f.pin_id = ksp_f.pin_id)
      )
      OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_f WHERE wnp_f.workspace_id = ${wid} AND wnp_f.folder_id = ${folderId} AND wnp_f.pin_id = ${sql.unsafe(safePinCol)})
      ${creatorTrackedBranchSql}
    )
  `;
}
