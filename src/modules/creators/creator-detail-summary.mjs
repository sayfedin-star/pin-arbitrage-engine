/**
 * src/modules/creators/creator-detail-summary.mjs
 *
 * Monotonic snapshot healing, account/strategy age calculations, board formatting,
 * and summary metrics assembly for Creator Detail services.
 */

import { toNullableInt } from '../../lib/validators.mjs';
import {
  PINTEREST_CLAMP_VALUE,
  PINTEREST_CEILING_VALUE,
  isPinterestClampSentinel,
  sanitizeCeilingDelta
} from '../../core/pinterest/pin-metrics.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata, decodeWireBoardVase } from '../../domain/wire-sanitizer.mjs';

const MS_PER_DAY = 86_400_000;
const toNullableBoardNum = (val) => (val === null || val === undefined || val === '' ? null : (Number.isFinite(Number(val)) ? Number(val) : null));
const daysSinceMs = (ms, minDays = 0) => Math.max(minDays, Math.floor((Date.now() - ms) / MS_PER_DAY));

export const sanitizeCreatorUrl = (raw, { allowRelative = false } = {}) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative }) || null;

const safeDateMs = (raw) => {
  if (!raw) return NaN;
  if (raw instanceof Date) return raw.getTime();
  const s = toSafePrimitiveString(raw).trim();
  return s ? Date.parse(s) : NaN;
};

export function sanitizeCreatorMetaObj(raw) {
  const sanitized = sanitizeWireMetadata(raw ?? {}, { fallback: {} });
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {};
}

export function computeBoardAgeDays(boardCreatedAt) {
  const ms = safeDateMs(boardCreatedAt);
  return Number.isFinite(ms) ? daysSinceMs(ms) : null;
}

export function healMonotonicSnapshots(snapshots, profile) {
  const list = Array.isArray(snapshots) ? snapshots : [];
  const state = {
    monthly_reach: { last: 0, peak: 0, ceil: true },
    profile_views: { last: 0, peak: 0, ceil: true },
    total_pins: { last: Math.max(0, Number(profile.total_pins || 0)), peak: 0, ceil: false },
    total_boards: { last: Math.max(0, Number(profile.total_boards || 0)), peak: 0, ceil: false }
  };
  for (const snap of list) {
    for (const [k, st] of Object.entries(state)) {
      const v = Number(snap[k] || 0);
      if (v <= 0) {
        if (st.last > 0) snap[k] = st.last;
      } else if (st.ceil && isPinterestClampSentinel(v)) {
        if (st.peak > PINTEREST_CEILING_VALUE) {
          snap[k] = st.peak;
          st.last = st.peak;
        } else {
          snap[k] = PINTEREST_CEILING_VALUE;
          st.last = PINTEREST_CEILING_VALUE;
        }
      } else if (st.ceil && v < PINTEREST_CLAMP_VALUE) {
        st.peak = 0;
        st.last = v;
      } else {
        st.last = v;
        if (st.ceil && v > PINTEREST_CEILING_VALUE) st.peak = v;
      }
    }
  }
  const resolveLatestUncapped = (key) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const v = Number(list[i]?.[key] || 0);
      if (!Number.isFinite(v) || v <= 0 || isPinterestClampSentinel(v)) continue;
      if (v < PINTEREST_CLAMP_VALUE) break;
      if (v > PINTEREST_CEILING_VALUE) return v;
    }
    return 0;
  };
  return {
    runningMaxReach: resolveLatestUncapped('monthly_reach'),
    runningMaxViews: resolveLatestUncapped('profile_views')
  };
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
    strategyAgeDays = daysSinceMs(oldestBoard.time);
    oldestBoardDateStr = formatDate(oldestBoard.time);
  } else if (Number.isFinite(earliestDatedPinMs)) {
    strategyAgeDays = daysSinceMs(earliestDatedPinMs);
  }

  let accountAgeDays = strategyAgeDays;
  let accountCreatedDateStr = oldestBoardAt ? oldestBoardDateStr : (oldestIndexedPinAt ? formatDate(earliestDatedPinMs) : 'No boards yet');
  const metaCreatedMs = safeDateMs(profileMeta?.account_created_at);
  const profileCreatedMs = safeDateMs(profile.created_at);
  if (Number.isFinite(metaCreatedMs)) {
    accountAgeDays = daysSinceMs(metaCreatedMs);
    accountCreatedDateStr = formatDate(metaCreatedMs);
  } else if (Number.isFinite(earliestDatedPinMs)) {
    const pDays = daysSinceMs(earliestDatedPinMs);
    if (pDays > accountAgeDays || accountAgeDays === 0) { accountAgeDays = pDays; accountCreatedDateStr = formatDate(earliestDatedPinMs); }
  } else if (Number.isFinite(profileCreatedMs)) {
    accountAgeDays = daysSinceMs(profileCreatedMs, 1);
    accountCreatedDateStr = formatDate(profileCreatedMs);
  }

  const calcDelta = (c, p, ceilingGuarded = false) => {
    const cv = Number(c) || 0;
    const pv = Number(p) || 0;
    if (ceilingGuarded && (isPinterestClampSentinel(cv) || isPinterestClampSentinel(pv))) return { change: 0, percent: 0 };
    const change = ceilingGuarded ? sanitizeCeilingDelta(cv, pv, cv) : (cv - pv);
    return { change, percent: pv > 0 ? Number(((change / pv) * 100).toFixed(1)) : 0 };
  };
  const zeroDelta = { change: 0, percent: 0 };
  const deltas = snapshots.length >= 2
    ? {
        reach: calcDelta(snapshots[snapshots.length - 1].monthly_reach, snapshots[snapshots.length - 2].monthly_reach, true),
        views: calcDelta(snapshots[snapshots.length - 1].profile_views, snapshots[snapshots.length - 2].profile_views, true),
        followers: calcDelta(snapshots[snapshots.length - 1].follower_count, snapshots[snapshots.length - 2].follower_count),
        pins: calcDelta(snapshots[snapshots.length - 1].total_pins, snapshots[snapshots.length - 2].total_pins)
      }
    : { reach: zeroDelta, views: zeroDelta, followers: zeroDelta, pins: zeroDelta };

  let pinningVelocity = '0.0'; let pinsAdded = 0; let daysSpan = 1; let pacingEstimate = 0;
  if (snapshots.length >= 2) {
    const dEarliest = Date.parse(String(snapshots[0].recorded_date || snapshots[0].created_at));
    const dLatest = Date.parse(String(snapshots[snapshots.length - 1].recorded_date || snapshots[snapshots.length - 1].created_at));
    daysSpan = Math.max(1, (Number.isFinite(dEarliest) && Number.isFinite(dLatest)) ? Math.round((dLatest - dEarliest) / MS_PER_DAY) : 1);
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

  const parseDelta24h = (cnt, val, metaKey) => {
    if (Number(cnt || 0) > 0 && Number.isFinite(Number(val))) return Math.round(Number(val));
    if (snapshots.length >= 2) {
      const curr = snapshots[snapshots.length - 1]; const prev = snapshots[snapshots.length - 2];
      if (curr.metadata && prev.metadata && (Number(curr.metadata[metaKey] || 0) > 0 || Number(prev.metadata[metaKey] || 0) > 0)) {
        return Number(curr.metadata[metaKey] || 0) - Number(prev.metadata[metaKey] || 0);
      }
    }
    return null;
  };
  const deltaSaves24h = parseDelta24h(aggStats.pins_with_delta_saves, aggStats.live_delta_saves_24h, 'total_saves');
  const deltaRepins24h = parseDelta24h(aggStats.pins_with_delta_repins, aggStats.live_delta_repins_24h, 'total_repins');

  const resolvePositiveFromSnapshots = (val, key) => {
    const n = Number(val || 0);
    if (n > 0 || snapshots.length === 0) return n;
    for (let i = snapshots.length - 1; i >= 0; i--) {
      const sv = Number(snapshots[i]?.[key] || 0);
      if (sv > 0) return sv;
    }
    return n;
  };
  const resolvedMonthlyReach = resolvePositiveFromSnapshots(profile.monthly_reach, 'monthly_reach');
  const resolvedProfileViews = resolvePositiveFromSnapshots(profile.profile_views, 'profile_views');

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

export function formatDetailBoards(rawBoards, effectiveFullSweep = true) {
  const uniqueDetailBoardMap = new Map();
  for (const b of (rawBoards || [])) {
    const decodedName = decodeHtmlEntities(toSafePrimitiveString(b.name)).trim();
    const norm = decodedName.toLowerCase();
    if (!norm) continue;
    const existing = uniqueDetailBoardMap.get(norm);
    if (!existing || (!toSafePrimitiveString(b.board_id).startsWith('cb-') && toSafePrimitiveString(existing.board_id).startsWith('cb-'))) {
      uniqueDetailBoardMap.set(norm, { ...b, name: decodedName });
    }
  }
  return Array.from(uniqueDetailBoardMap.values())
    .sort((a, b) => (b.pin_count || 0) - (a.pin_count || 0))
    .map((b) => {
      const meta = (typeof b.metadata === 'object' && b.metadata !== null) ? b.metadata : {};
      const boardCreatedAt = b.board_created_at || null;
      const rawVase = Array.isArray(b.board_vase) && b.board_vase.length > 0
        ? b.board_vase
        : (Array.isArray(meta.board_vase) ? meta.board_vase : []);
      const rawSaves = toNullableBoardNum(b.total_saves);
      const rawRepins = toNullableBoardNum(b.total_repins);
      const hasBoardSweepData = effectiveFullSweep && Boolean(b.last_swept_at || (rawSaves !== null && rawSaves > 0) || (rawRepins !== null && rawRepins > 0));
      return {
        id: toNullableInt(b.id),
        board_id: b.board_id,
        name: b.name || '',
        url: sanitizeCreatorUrl(b.url, { allowRelative: true }),
        image_cover_url: sanitizeCreatorUrl(b.image_cover_url) || sanitizeCreatorUrl(meta.image_cover_url) || sanitizeCreatorUrl(meta.cover_url),
        board_vase: decodeWireBoardVase(rawVase),
        pin_count: Number(b.pin_count || 0),
        follower_count: Number(b.follower_count || 0),
        section_count: Number(b.section_count ?? meta.section_count ?? 0),
        prev_pin_count: toNullableBoardNum(b.prev_pin_count),
        pin_count_delta: toNullableBoardNum(b.pin_count_delta),
        follower_count_delta: toNullableBoardNum(b.follower_count_delta),
        section_count_delta: toNullableBoardNum(b.section_count_delta),
        prev_last_pinned_at: b.prev_last_pinned_at || null,
        first_indexed_at: b.first_indexed_at || null,
        is_new_board: Boolean(b.is_new_board),
        last_metadata_synced_at: b.last_metadata_synced_at || null,
        total_saves: hasBoardSweepData ? rawSaves : null,
        total_repins: hasBoardSweepData ? rawRepins : null,
        saves_gain_last_sweep: hasBoardSweepData ? toNullableBoardNum(b.saves_gain_last_sweep) : null,
        repins_gain_last_sweep: hasBoardSweepData ? toNullableBoardNum(b.repins_gain_last_sweep) : null,
        pins_gain_last_sweep: hasBoardSweepData ? toNullableBoardNum(b.pins_gain_last_sweep) : null,
        last_swept_at: effectiveFullSweep ? (b.last_swept_at || null) : null,
        last_pinned_at: b.last_pinned_at,
        board_created_at: boardCreatedAt,
        board_age_days: computeBoardAgeDays(boardCreatedAt),
        created_at: boardCreatedAt || b.created_at || null
      };
    });
}
