/**
 * src/modules/creators/creator-detail-helpers.mjs
 *
 * Pure formatting, monotonic snapshot healing, age & velocity calculations,
 * board/profile wire sanitization, response assembly, and folder-scoping SQL
 * helpers for Creator Detail & Catalog services.
 */

import { toNullableInt } from '../../lib/validators.mjs';
import {
  PINTEREST_CLAMP_VALUE,
  PINTEREST_CEILING_VALUE,
  isPinterestClampSentinel,
  sanitizeCeilingDelta,
  sanitizeStoredCeilingDelta,
  sanitizeDestinationUrl
} from '../../core/pinterest/pin-metrics.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata, decodeWireBoardVase } from '../../domain/wire-sanitizer.mjs';
import { assertSafeSqlColumn } from '../../lib/sql-guards.mjs';

const MS_PER_DAY = 86_400_000;
const sanitizeCreatorUrl = (raw, { allowRelative = false } = {}) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative }) || null;
const toNullableBoardNum = (val) => (val === null || val === undefined || val === '' ? null : (Number.isFinite(Number(val)) ? Number(val) : null));
const daysSinceMs = (ms, minDays = 0) => Math.max(minDays, Math.floor((Date.now() - ms) / MS_PER_DAY));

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

export function sanitizeCreatorWebsiteUrl(raw) {
  const trimmed = toSafePrimitiveString(raw).trim();
  if (!trimmed || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) return null;
  return decodeOptionalUrl(trimmed);
}

function sanitizeCreatorMetaObj(raw) {
  const sanitized = sanitizeWireMetadata(raw ?? {}, { fallback: {} });
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {};
}

export function normalizeWatchlistMode(rawMode, effectiveFullSweep, isWatchlisted = undefined) {
  const clean = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
  if (clean === 'full_sweep' || clean === 'metrics_only' || clean === 'not_watched') return clean;
  if (isWatchlisted === false) return 'not_watched';
  return effectiveFullSweep ? 'full_sweep' : 'not_watched';
}

export function computeBoardAgeDays(boardCreatedAt) {
  const ms = safeDateMs(boardCreatedAt);
  return Number.isFinite(ms) ? daysSinceMs(ms) : null;
}

function healMonotonicSnapshots(snapshots, profile) {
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

function computeCreatorDetailSummary({ profile, profileMeta, boards, snapshots, aggStats }) {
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

function formatDetailBoards(rawBoards, effectiveFullSweep = true) {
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

export function buildCreatorDetailResponse({
  profile,
  effectiveFullSweep,
  effectiveCampaignFullSweep = false,
  effectiveIsWatchlisted = undefined,
  effectiveIsPaused,
  effectiveWatchlistMode,
  resolvedPrimaryDomain,
  verifiedInfo = null,
  campaigns = [],
  includeCurators = false,
  isOfficialDomainWatchlisted,
  hasOfficialDomainDossier,
  domains,
  linklessSummary,
  domainEcosystem,
  rawBoards,
  snapshots,
  aggStats
}) {
  const { runningMaxReach, runningMaxViews } = healMonotonicSnapshots(snapshots, profile);
  if (isPinterestClampSentinel(profile.monthly_reach)) {
    profile.monthly_reach = runningMaxReach > PINTEREST_CEILING_VALUE ? runningMaxReach : PINTEREST_CEILING_VALUE;
  }
  if (isPinterestClampSentinel(profile.profile_views)) {
    profile.profile_views = runningMaxViews > PINTEREST_CEILING_VALUE ? runningMaxViews : PINTEREST_CEILING_VALUE;
  }

  const boards = formatDetailBoards(rawBoards, effectiveFullSweep);

  let profileMeta = profile.metadata;
  if (typeof profileMeta === 'string') { try { profileMeta = JSON.parse(profileMeta); } catch (_) { profileMeta = {}; } }
  const safeProfileMeta = sanitizeCreatorMetaObj(profileMeta);
  const summary = computeCreatorDetailSummary({ profile, profileMeta: safeProfileMeta, boards, snapshots, aggStats });
  const decodedWebsiteUrl = sanitizeCreatorWebsiteUrl(profile.website_url);

  const resolvedIsWatchlisted = typeof effectiveIsWatchlisted === 'boolean'
    ? effectiveIsWatchlisted
    : (effectiveWatchlistMode !== 'not_watched');
  const verifiedDomains = Array.isArray(verifiedInfo?.verifiedDomains) ? verifiedInfo.verifiedDomains : [];
  const primaryVerifiedDomain = verifiedInfo?.primaryVerifiedDomain || null;
  const bioDomain = verifiedInfo?.bioDomain || (decodedWebsiteUrl ? decodedWebsiteUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase().replace(/^www\./, '') : null);
  const profStatusCol = String(profile.profile_status || '').trim().toLowerCase();
  const isRemoved404 = Boolean(
    profStatusCol === 'removed_404' ||
    profile.activity_status === 'removed_404' ||
    ['removed_404', 'not_found', 'gone'].includes(String(safeProfileMeta?.profile_status || '').toLowerCase())
  );
  const isPersonalAccount = Boolean(
    !isRemoved404 && (
      profStatusCol === 'personal' ||
      safeProfileMeta?.is_personal_account === true ||
      String(safeProfileMeta?.account_classification || '').toLowerCase() === 'personal'
    )
  );
  const resolvedProfileStatus = isRemoved404 ? 'removed_404' : (isPersonalAccount ? 'personal' : 'active');
  const activeCampaigns = Array.isArray(campaigns) ? campaigns : [];
  const totalPinsCount = Number(profile.total_pins || (effectiveFullSweep ? summary.totalCatalog : 0) || 0);
  const sharedMetaFlags = {
    is_watchlisted: resolvedIsWatchlisted,
    has_full_sweep: effectiveFullSweep,
    campaigns: activeCampaigns,
    verified_domain: verifiedDomains.length > 0,
    verified_domains: verifiedDomains,
    primary_verified_domain: primaryVerifiedDomain,
    bio_domain: bioDomain,
    is_bio_domain_verified: Boolean(verifiedInfo?.isBioDomainVerified),
    is_bio_shared_host: Boolean(verifiedInfo?.isBioSharedHost),
    is_verified_merchant: Boolean(verifiedInfo?.isVerifiedMerchant ?? safeProfileMeta?.is_verified_merchant),
    has_domain_dossier: Boolean(hasOfficialDomainDossier),
    profile_status: resolvedProfileStatus,
    is_personal_account: isPersonalAccount,
    is_removed_404: isRemoved404,
    removed_at: isRemoved404 ? (profile.deleted_at || safeProfileMeta?.removed_at || safeProfileMeta?.unavailable_since || null) : null,
    at_reach_cap: isPinterestClampSentinel(summary.resolvedMonthlyReach),
    at_views_cap: isPinterestClampSentinel(summary.resolvedProfileViews),
    total_pins: totalPinsCount,
    indexed_public_pins_count: Number(summary.totalCatalog || 0),
    curator_domain_pins_count: Number(domainEcosystem?.curator_pins || 0),
    last_pin_at: summary.lastPinAt,
    oldest_board_at: summary.oldestBoardAt,
    oldest_indexed_pin_at: summary.oldestIndexedPinAt
  };

  return {
    ...sharedMetaFlags,
    campaign_full_sweep: Boolean(effectiveCampaignFullSweep || (effectiveFullSweep && !resolvedIsWatchlisted)),
    is_paused: effectiveIsPaused,
    watchlist_mode: effectiveWatchlistMode,
    include_curators: Boolean(includeCurators),
    profile: {
      ...profile,
      ...sharedMetaFlags,
      id: toNullableInt(profile.id),
      metadata: safeProfileMeta,
      display_name: profile.display_name ? decodeHtmlEntities(profile.display_name) : profile.username,
      ...(profile.custom_label !== undefined ? { custom_label: profile.custom_label != null ? decodeHtmlEntities(profile.custom_label) : profile.custom_label } : {}),
      avatar_url: sanitizeCreatorUrl(profile.avatar_url),
      bio: profile.bio ? decodeHtmlEntities(profile.bio) : profile.bio,
      website_url: decodedWebsiteUrl || null,
      handle: `@${profile.username}`,
      monthly_reach: summary.resolvedMonthlyReach,
      delta_reach_24h: sanitizeStoredCeilingDelta(summary.resolvedMonthlyReach, profile.delta_reach_24h),
      reach_delta_7d: sanitizeStoredCeilingDelta(summary.resolvedMonthlyReach, profile.reach_delta_7d),
      profile_views: summary.resolvedProfileViews,
      delta_views_24h: sanitizeStoredCeilingDelta(summary.resolvedProfileViews, profile.delta_views_24h),
      views_delta_7d: sanitizeStoredCeilingDelta(summary.resolvedProfileViews, profile.views_delta_7d),
      follower_count: Number(profile.follower_count || 0),
      following_count: Number(profile.following_count || 0),
      total_boards: Math.max(Number(profile.total_boards || 0), boards.length),
      boards_baseline_indexed_at: profile.boards_baseline_indexed_at || null,
      boards_last_synced_at: profile.boards_last_synced_at || null,
      website_domain: primaryVerifiedDomain || bioDomain || resolvedPrimaryDomain || '',
      is_official_domain_watchlisted: isOfficialDomainWatchlisted,
      has_official_domain_dossier: hasOfficialDomainDossier,
      notes: profile.bio ? decodeHtmlEntities(profile.bio) : (safeProfileMeta?.notes || 'No internal notes set for this competitor.'),
      last_pin_date: summary.latestPinDateStr
    },
    domains,
    linkless_summary: linklessSummary,
    domain_ecosystem: domainEcosystem,
    top_urls_count: includeCurators
      ? Math.max(Number(domainEcosystem.ecosystem_unique_urls || 0), Number(domainEcosystem.official_urls || 0))
      : Number(domainEcosystem.official_urls || 0),
    account_age: { days: summary.accountAgeDays, created_at: summary.accountCreatedDateStr },
    strategy_age: {
      days: summary.strategyAgeDays,
      oldest_board_date: summary.oldestBoardDateStr,
      oldest_board_at: summary.oldestBoardAt,
      oldest_indexed_pin_at: summary.oldestIndexedPinAt
    },
    engagement: {
      total_saves: effectiveFullSweep ? Number(aggStats.total_saves || 0) : null,
      total_repins: effectiveFullSweep ? Number(aggStats.total_repins || 0) : null,
      total_catalog_saves: effectiveFullSweep ? Number(aggStats.total_saves || 0) : null,
      total_catalog_repins: effectiveFullSweep ? Number(aggStats.total_repins || 0) : null,
      total_shares: effectiveFullSweep ? Number(aggStats.total_shares || 0) : null,
      delta_saves_24h: effectiveFullSweep ? summary.deltaSaves24h : null,
      delta_repins_24h: effectiveFullSweep ? summary.deltaRepins24h : null
    },
    pinning_velocity: {
      pins_per_day: summary.pinningVelocity,
      pins_added: summary.pinsAdded,
      days_span: summary.daysSpan,
      pacing_estimate: summary.pacingEstimate,
      winning_pins_count: summary.winningPinsCount,
      winning_hit_rate_pct: summary.winningHitRatePct,
      pins_per_winner: summary.pinsPerWinner
    },
    deltas: summary.deltas,
    snapshots: (snapshots || []).map((s) => ({
      id: toNullableInt(s.id),
      competitor_id: toNullableInt(s.competitor_id),
      monthly_reach: Number(s.monthly_reach || 0),
      profile_views: Number(s.profile_views || 0),
      follower_count: Number(s.follower_count || 0),
      total_pins: Number(s.total_pins || 0),
      total_boards: Number(s.total_boards || 0),
      recorded_date: s.recorded_date,
      metadata: sanitizeCreatorMetaObj(s.metadata),
      created_at: s.created_at
    })),
    boards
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
