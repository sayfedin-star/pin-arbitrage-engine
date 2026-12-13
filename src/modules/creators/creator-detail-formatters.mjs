/**
 * src/modules/creators/creator-detail-formatters.mjs
 *
 * Wire sanitization, board normalization, ceiling delta healing, and response
 * formatting helpers extracted from `creator-detail-service.mjs`.
 */

import { toNullableInt } from '../../lib/validators.mjs';
import { PINTEREST_CEILING_VALUE, sanitizeStoredCeilingDelta } from '../../core/pinterest/index.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata, decodeWireBoardVase } from '../../domain/wire-sanitizer.mjs';
import {
  decodeOptionalUrl,
  computeBoardAgeDays,
  healMonotonicSnapshots,
  computeCreatorDetailSummary
} from './creator-detail-helpers.mjs';

const sanitizeCreatorUrl = (raw, { allowRelative = false } = {}) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative }) || null;
const toNullableBoardNum = (val) => (val === null || val === undefined || val === '' ? null : (Number.isFinite(Number(val)) ? Number(val) : null));

export function sanitizeCreatorWebsiteUrl(raw) {
  const trimmed = toSafePrimitiveString(raw).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return null;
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
      const safeVase = decodeWireBoardVase(rawVase);
      const rawSaves = toNullableBoardNum(b.total_saves);
      const rawRepins = toNullableBoardNum(b.total_repins);
      const hasBoardSweepData = effectiveFullSweep && Boolean(b.last_swept_at || (rawSaves !== null && rawSaves > 0) || (rawRepins !== null && rawRepins > 0));
      return {
        ...b,
        name: b.name || '',
        url: sanitizeCreatorUrl(b.url, { allowRelative: true }),
        board_created_at: boardCreatedAt,
        board_age_days: computeBoardAgeDays(boardCreatedAt),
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
        image_cover_url: sanitizeCreatorUrl(b.image_cover_url) || sanitizeCreatorUrl(meta.image_cover_url) || sanitizeCreatorUrl(meta.cover_url),
        board_vase: safeVase,
        description: decodeHtmlEntities(toSafePrimitiveString(b.description) || toSafePrimitiveString(meta.description))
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
  if (Number(profile.monthly_reach || 0) === PINTEREST_CEILING_VALUE && runningMaxReach > PINTEREST_CEILING_VALUE) profile.monthly_reach = runningMaxReach;
  if (Number(profile.profile_views || 0) === PINTEREST_CEILING_VALUE && runningMaxViews > PINTEREST_CEILING_VALUE) profile.profile_views = runningMaxViews;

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
  const isBioDomainVerified = Boolean(verifiedInfo?.isBioDomainVerified);
  const isBioSharedHost = Boolean(verifiedInfo?.isBioSharedHost);
  const isVerifiedMerchant = Boolean(verifiedInfo?.isVerifiedMerchant ?? safeProfileMeta?.is_verified_merchant);
  const isVerifiedDomain = verifiedDomains.length > 0;
  const isRemoved404 = Boolean(
    profile.activity_status === 'removed_404' ||
    ['removed_404', 'not_found', 'gone'].includes(String(safeProfileMeta?.profile_status || '').toLowerCase())
  );
  const removedAt = isRemoved404 ? (safeProfileMeta?.removed_at || safeProfileMeta?.unavailable_since || null) : null;
  const atReachCap = Number(summary.resolvedMonthlyReach || 0) >= PINTEREST_CEILING_VALUE;
  const atViewsCap = Number(summary.resolvedProfileViews || 0) >= PINTEREST_CEILING_VALUE;
  const indexedPublicPinsCount = Number(summary.totalCatalog || 0);
  const curatorDomainPinsCount = Number(domainEcosystem?.curator_pins || 0);
  const activeCampaigns = Array.isArray(campaigns) ? campaigns : [];

  return {
    has_full_sweep: effectiveFullSweep,
    campaign_full_sweep: Boolean(effectiveCampaignFullSweep || (effectiveFullSweep && !resolvedIsWatchlisted)),
    is_watchlisted: resolvedIsWatchlisted,
    is_paused: effectiveIsPaused,
    watchlist_mode: effectiveWatchlistMode,
    include_curators: Boolean(includeCurators),
    campaigns: activeCampaigns,
    verified_domain: isVerifiedDomain,
    verified_domains: verifiedDomains,
    primary_verified_domain: primaryVerifiedDomain,
    bio_domain: bioDomain,
    is_bio_domain_verified: isBioDomainVerified,
    is_bio_shared_host: isBioSharedHost,
    is_verified_merchant: isVerifiedMerchant,
    has_domain_dossier: Boolean(hasOfficialDomainDossier),
    is_removed_404: isRemoved404,
    removed_at: removedAt,
    at_reach_cap: atReachCap,
    at_views_cap: atViewsCap,
    total_pins: Number(profile.total_pins || (effectiveFullSweep ? summary.totalCatalog : 0) || 0),
    indexed_public_pins_count: indexedPublicPinsCount,
    curator_domain_pins_count: curatorDomainPinsCount,
    last_pin_at: summary.lastPinAt,
    oldest_board_at: summary.oldestBoardAt,
    oldest_indexed_pin_at: summary.oldestIndexedPinAt,
    profile: {
      ...profile,
      id: toNullableInt(profile.id),
      is_watchlisted: resolvedIsWatchlisted,
      has_full_sweep: effectiveFullSweep,
      campaigns: activeCampaigns,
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
      at_reach_cap: atReachCap,
      at_views_cap: atViewsCap,
      follower_count: Number(profile.follower_count || 0),
      following_count: Number(profile.following_count || 0),
      total_pins: Number(profile.total_pins || (effectiveFullSweep ? summary.totalCatalog : 0) || 0),
      indexed_public_pins_count: indexedPublicPinsCount,
      total_boards: Math.max(Number(profile.total_boards || 0), boards.length),
      boards_baseline_indexed_at: profile.boards_baseline_indexed_at || null,
      boards_last_synced_at: profile.boards_last_synced_at || null,
      website_domain: primaryVerifiedDomain || bioDomain || resolvedPrimaryDomain || '',
      verified_domain: isVerifiedDomain,
      verified_domains: verifiedDomains,
      primary_verified_domain: primaryVerifiedDomain,
      bio_domain: bioDomain,
      is_bio_domain_verified: isBioDomainVerified,
      is_bio_shared_host: isBioSharedHost,
      is_verified_merchant: isVerifiedMerchant,
      is_official_domain_watchlisted: isOfficialDomainWatchlisted,
      has_official_domain_dossier: hasOfficialDomainDossier,
      has_domain_dossier: Boolean(hasOfficialDomainDossier),
      is_removed_404: isRemoved404,
      removed_at: removedAt,
      curator_domain_pins_count: curatorDomainPinsCount,
      notes: profile.bio ? decodeHtmlEntities(profile.bio) : (safeProfileMeta?.notes || 'No internal notes set for this competitor.'),
      last_pin_at: summary.lastPinAt,
      last_pin_date: summary.latestPinDateStr,
      oldest_board_at: summary.oldestBoardAt,
      oldest_indexed_pin_at: summary.oldestIndexedPinAt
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
    boards: boards.map((b) => ({
      id: toNullableInt(b.id), board_id: b.board_id, name: b.name, url: b.url,
      image_cover_url: b.image_cover_url, board_vase: b.board_vase,
      pin_count: Number(b.pin_count || 0), follower_count: Number(b.follower_count || 0), section_count: Number(b.section_count || 0),
      prev_pin_count: b.prev_pin_count, pin_count_delta: b.pin_count_delta,
      follower_count_delta: b.follower_count_delta, section_count_delta: b.section_count_delta,
      prev_last_pinned_at: b.prev_last_pinned_at, first_indexed_at: b.first_indexed_at,
      is_new_board: Boolean(b.is_new_board), last_metadata_synced_at: b.last_metadata_synced_at,
      total_saves: b.total_saves, total_repins: b.total_repins,
      saves_gain_last_sweep: b.saves_gain_last_sweep, repins_gain_last_sweep: b.repins_gain_last_sweep,
      pins_gain_last_sweep: b.pins_gain_last_sweep, last_swept_at: b.last_swept_at,
      last_pinned_at: b.last_pinned_at, board_created_at: b.board_created_at,
      board_age_days: b.board_age_days, created_at: b.board_created_at || b.created_at || null
    }))
  };
}
